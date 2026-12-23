/**
 * CLQ-43 (bug 2): `renderPdfFirstPagePng` draws page 1 of a real generated document (a React-PDF referral letter, standard fonts not embedded) as a
 * PNG of the preview width, with ink on it (not a blank page), and refuses anything that is not a readable PDF. Synthetic data only; no network.
 */
import React from "react";
import { describe, expect, it } from "vitest";
import { pdf } from "@react-pdf/renderer";
import {
  ReferralLetterDocument,
  type ReferralPdfPayload,
} from "@/features/referrals/pdf/referral-letter-document";
import { deflateSync } from "node:zlib";
import {
  MAX_CONCURRENT_RENDERS,
  MAX_PREVIEW_PDF_BYTES,
  PREVIEW_BUSY,
  PREVIEW_WIDTH_PX,
  RENDER_TIMEOUT_MS,
  renderPdfFirstPagePng,
} from "@/lib/pdf/rasterize";

async function letterPdf(): Promise<Buffer> {
  const payload: ReferralPdfPayload = {
    referral_id: "5a1e0000-0000-4000-8000-000000000001",
    tenant_id: "5a1e0000-0000-4000-8000-0000000000a1",
    letterhead_mode: "blank_paper",
    urgency: "routine",
    sent_at: "2026-12-23T06:00:00.000Z",
    timezone: "Asia/Kolkata",
    clinic: { name: "Synthetic Preview Clinic" },
    referring_doctor: { name: "Synthetic Asha" },
    recipient: { name: "Synthetic Ravi" },
    patient: {
      full_name: "Synthetic Preview Patient",
      age: "42 y",
      sex: "male",
    },
    clinical: {
      reason_for_referral: "Synthetic reason for the preview",
      medications: [],
      investigations_advised: [],
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- react-pdf's pdf() wants a Document element
  const out = await pdf(
    React.createElement(ReferralLetterDocument, { payload }) as any
  ).toBuffer();
  if (Buffer.isBuffer(out)) return out;
  const chunks: Buffer[] = [];
  for await (const c of out as unknown as AsyncIterable<Uint8Array>)
    chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/** Width and height from the PNG's IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe("renderPdfFirstPagePng (CLQ-43)", () => {
  it("draws page 1 of a referral letter as a PNG of the preview width with dark ink on it", async () => {
    const out = await renderPdfFirstPagePng(await letterPdf());
    if (!Buffer.isBuffer(out))
      throw new Error(`expected a PNG, got ${String(out)}`);
    const png = out;
    const { width, height } = pngSize(png);
    expect(width).toBe(PREVIEW_WIDTH_PX);
    // A4 portrait: height / width = 841.89 / 595.28.
    expect(Math.abs(height / width - 841.89 / 595.28)).toBeLessThan(0.01);

    // Decode the pixels with the same canvas library and count dark pixels: text was drawn (a blank or grey page has none).
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(png);
    const ctx = createCanvas(img.width, img.height).getContext("2d");
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(
      0,
      0,
      img.width,
      Math.round(img.height / 3)
    );
    let dark = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i] < 96 && data[i + 1] < 96 && data[i + 2] < 96) dark++;
    expect(dark).toBeGreaterThan(2000);
  });

  it("gives null for bytes that are not a readable PDF", async () => {
    expect(
      await renderPdfFirstPagePng(Buffer.from("not a pdf at all"))
    ).toBeNull();
    expect(
      await renderPdfFirstPagePng(
        Buffer.from("%PDF-1.7\nthis is not a real document\n%%EOF")
      )
    ).toBeNull();
    expect(await renderPdfFirstPagePng(new Uint8Array(0))).toBeNull();
  });

  it("refuses a PDF over the size cap without reading it", async () => {
    const big = Buffer.alloc(MAX_PREVIEW_PDF_BYTES + 1, 0x20);
    big.write("%PDF-1.7\n", 0, "latin1");
    expect(await renderPdfFirstPagePng(big)).toBeNull();
  });
});

/** A one-page PDF whose page draws one image XObject of `w` x `h` pixels, Flate-compressed from a single zero row repeated: a few KB on disk. */
function hugeImagePdf(w: number, h: number): Buffer {
  const raw = Buffer.alloc(Math.ceil(w / 8) * 64); // 64 rows of a 1-bit mask; /Height says far more, the decoder would allocate w*h
  const img = deflateSync(raw);
  const content = Buffer.from(`q 500 0 0 700 50 50 cm /Im1 Do Q\n`, "latin1");
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let len = 0;
  const push = (b: Buffer) => {
    parts.push(b);
    len += b.length;
  };
  push(Buffer.from("%PDF-1.4\n", "latin1"));
  const objs: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "latin1"),
    Buffer.from(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>",
      "latin1"
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("endstream", "latin1"),
    ]),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ImageMask true /BitsPerComponent 1 /Filter /FlateDecode /Length ${img.length} >>\nstream\n`,
        "latin1"
      ),
      img,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ];
  objs.forEach((body, i) => {
    offsets.push(len);
    push(
      Buffer.concat([
        Buffer.from(`${i + 1} 0 obj\n`, "latin1"),
        body,
        Buffer.from("\nendobj\n", "latin1"),
      ])
    );
  });
  const xref = len;
  push(
    Buffer.from(
      `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
      "latin1"
    )
  );
  return Buffer.concat(parts);
}

describe("renderPdfFirstPagePng under hostile input (CLQ-43 adversarial review)", () => {
  it("skips a 60000 x 60000 image instead of decoding it, and the request thread keeps running meanwhile", async () => {
    let ticks = 0;
    const tick = setInterval(() => (ticks += 1), 10);
    const started = Date.now();
    const out = await renderPdfFirstPagePng(hugeImagePdf(60_000, 60_000));
    clearInterval(tick);
    const elapsed = Date.now() - started;
    // Either a page with the image left blank, or null: never a crash, never gigabytes, never past the timeout.
    expect(out === null || Buffer.isBuffer(out)).toBe(true);
    expect(elapsed).toBeLessThan(RENDER_TIMEOUT_MS + 2_000);
    // The render ran in a worker thread: this thread's timer fired throughout (at least a third of the 10 ms slots).
    expect(ticks).toBeGreaterThan(elapsed / 10 / 3);
  });

  it("gives null when the render takes longer than its timeout (the worker is terminated)", async () => {
    expect(await renderPdfFirstPagePng(await letterPdf(), 1)).toBeNull();
  });

  it("answers busy past the per-instance cap of concurrent renders", async () => {
    const pdf = await letterPdf();
    const inFlight = Array.from({ length: MAX_CONCURRENT_RENDERS }, () =>
      renderPdfFirstPagePng(pdf)
    );
    expect(await renderPdfFirstPagePng(pdf)).toBe(PREVIEW_BUSY);
    const done = await Promise.all(inFlight);
    expect(done.every((r) => Buffer.isBuffer(r))).toBe(true);
    // The slots are free again.
    expect(Buffer.isBuffer(await renderPdfFirstPagePng(pdf))).toBe(true);
  });
});

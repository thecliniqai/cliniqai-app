/**
 * CLQ-43 (bug 2): `renderPdfFirstPagePng` draws page 1 of a real generated document (a React-PDF referral letter, standard fonts not embedded) as a
 * PNG of the preview width, with ink on it (not a blank page), and refuses anything that is not a readable PDF. Synthetic data only; no network.
 */
import React from "react";
import { describe, expect, it } from "vitest";
import { pdf } from "@react-pdf/renderer";
import { ReferralLetterDocument, type ReferralPdfPayload } from "@/features/referrals/pdf/referral-letter-document";
import { MAX_PREVIEW_PDF_BYTES, PREVIEW_WIDTH_PX, renderPdfFirstPagePng } from "@/lib/pdf/rasterize";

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
    patient: { full_name: "Synthetic Preview Patient", age: "42 y", sex: "male" },
    clinical: { reason_for_referral: "Synthetic reason for the preview", medications: [], investigations_advised: [] },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- react-pdf's pdf() wants a Document element
  const out = await pdf(React.createElement(ReferralLetterDocument, { payload }) as any).toBuffer();
  if (Buffer.isBuffer(out)) return out;
  const chunks: Buffer[] = [];
  for await (const c of out as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/** Width and height from the PNG's IHDR chunk. */
function pngSize(png: Buffer): { width: number; height: number } {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe("renderPdfFirstPagePng (CLQ-43)", () => {
  it("draws page 1 of a referral letter as a PNG of the preview width with dark ink on it", async () => {
    const png = await renderPdfFirstPagePng(await letterPdf());
    expect(png).not.toBeNull();
    const { width, height } = pngSize(png!);
    expect(width).toBe(PREVIEW_WIDTH_PX);
    // A4 portrait: height / width = 841.89 / 595.28.
    expect(Math.abs(height / width - 841.89 / 595.28)).toBeLessThan(0.01);

    // Decode the pixels with the same canvas library and count dark pixels: text was drawn (a blank or grey page has none).
    const { loadImage, createCanvas } = await import("@napi-rs/canvas");
    const img = await loadImage(png!);
    const ctx = createCanvas(img.width, img.height).getContext("2d");
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, img.width, Math.round(img.height / 3));
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 96 && data[i + 1] < 96 && data[i + 2] < 96) dark++;
    expect(dark).toBeGreaterThan(2000);
  });

  it("gives null for bytes that are not a readable PDF", async () => {
    expect(await renderPdfFirstPagePng(Buffer.from("not a pdf at all"))).toBeNull();
    expect(await renderPdfFirstPagePng(Buffer.from("%PDF-1.7\nthis is not a real document\n%%EOF"))).toBeNull();
    expect(await renderPdfFirstPagePng(new Uint8Array(0))).toBeNull();
  });

  it("refuses a PDF over the size cap without reading it", async () => {
    const big = Buffer.alloc(MAX_PREVIEW_PDF_BYTES + 1, 0x20);
    big.write("%PDF-1.7\n", 0, "latin1");
    expect(await renderPdfFirstPagePng(big)).toBeNull();
  });
});

/**
 * CLQ-33 (PO 2026-12-20): the redesigned prescription. A4 is Design C (two columns, compact), A5 is Design A (one column, clinical). Pure renders of fixed
 * synthetic payloads; each case asserts what the printed page shows:
 *   - a short (3-medicine) Rx fits on ONE page, on A5 too (Fix 2: the compact A5 header), with or without a logo and an image signature;
 *   - the stress Rx (15 medicines, long sections) keeps all 15 medicines; on A4 blank paper it is two pages (page 1 keeps the side column next to the
 *     medicines, the rest continues full width);
 *   - the signature block never stands alone on a page (Fix 1: it carries the last lines with it), on blank and pre-printed paper (110/60 pt margins);
 *   - the footer says "Generated with The CliniQ AI" on every page of blank paper; the stamp reads "Electronically signed by Dr. … · Reg. No. … · … IST";
 *   - the logo is drawn inside its box (A4 120 × 40 pt, A5 99 × 32.4 pt), aspect ratio kept, never stretched, and never taller than the header's text;
 *   - image mode: a checked signature image is drawn; tampered bytes (SHA-256 mismatch) fall back to the stamp; the print view keeps a pen box unless
 *     the doctor turned on "Print my signature too".
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { renderPrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { buildRxContent } from "@/features/prescriptions/pdf/content";
import { signatureDataUriIfValid } from "@/features/prescriptions/pdf/signature-image";
import type { PrescriptionPdfPayload } from "@/features/prescriptions/pdf/types";
import { pdfImagePlacements, pdfPageSizes, pdfText, pdfTextPositions, type PdfTextPosition } from "../helpers/pdf-text";
import { basePayload, pngDataUri, STRESS_MEDICATIONS, stressPayload, syntheticPng } from "../helpers/rx-pdf-fixtures";

const WIDE_LOGO = syntheticPng(600, 200);
const TALL_LOGO = syntheticPng(100, 200);
const SIGNATURE = syntheticPng(300, 100);
const PREPRINTED = { letterhead_mode: "preprinted_letterhead" as const, letterhead_margins: { top: 110, bottom: 60 } };

const withLogo = (p: PrescriptionPdfPayload, png: Buffer): PrescriptionPdfPayload => ({ ...p, clinic: { ...p.clinic, logo_data_uri: pngDataUri(png) } });
const withSignature = (p: PrescriptionPdfPayload, uri: string | null): PrescriptionPdfPayload => ({
  ...p,
  signature_mode: "image",
  doctor: { ...p.doctor, signature_image: uri },
});
const flat = (t: string) => t.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ");
const pages = (pdf: Buffer) => pdfPageSizes(pdf).length;

/** Text on the signature's page that is prescription content: not the footer, the page line, the continuation line, the follow-up or the signature block. */
function contentBesideSignature(pdf: Buffer): { page: number; lines: PdfTextPosition[] } {
  const pos = pdfTextPositions(pdf);
  const label = pos.find((p) => /ELECTRONICALLY SIGNED BY|DRAFT, not signed/i.test(p.text));
  if (!label) throw new Error("no signature block");
  const sigTop = Math.min(...pos.filter((p) => p.page === label.page && p.text.trim() === "FOLLOW-UP").map((p) => p.yFromTop), label.yFromTop);
  const lines = pos.filter(
    (p) =>
      p.page === label.page &&
      p.yFromTop < sigTop - 1 &&
      !/Generated with The CliniQ AI|· Page \d+ of \d+|Rx continued|^Page \d+ of \d+$/.test(p.text) &&
      p.text.trim() !== "",
  );
  return { page: label.page, lines };
}

describe("page counts", () => {
  it.each([
    ["A4 short", basePayload()],
    ["A4 short with a wide logo and an image signature", withSignature(withLogo(basePayload(), WIDE_LOGO), pngDataUri(SIGNATURE))],
    ["A5 short (Fix 2)", basePayload({ paper_size: "A5" })],
    ["A5 short with a wide logo", withLogo(basePayload({ paper_size: "A5" }), WIDE_LOGO)],
    ["A5 short with a tall logo and an image signature", withSignature(withLogo(basePayload({ paper_size: "A5" }), TALL_LOGO), pngDataUri(SIGNATURE))],
  ])("%s is one page", async (_name, payload) => {
    expect(pages(await renderPrescriptionPdf(payload))).toBe(1);
  });

  it("the A4 stress Rx on blank paper is two pages: the side column stays next to the medicines on page 1", async () => {
    const pdf = await renderPrescriptionPdf(withLogo(stressPayload(), WIDE_LOGO));
    expect(pages(pdf)).toBe(2);
    const pos = pdfTextPositions(pdf);
    // Page 1 holds both columns: a side heading (complaints) and the first medicine share the page, side by side.
    const complaints = pos.find((p) => p.page === 1 && /^COMPLAINTS$/i.test(p.text.trim()));
    const firstMed = pos.find((p) => p.page === 1 && p.text.includes("Augmentin 625 Duo"));
    expect(complaints).toBeDefined();
    expect(firstMed).toBeDefined();
    expect(Math.abs((complaints as PdfTextPosition).x - (firstMed as PdfTextPosition).x)).toBeGreaterThan(100);
    // The last medicine and the follow-up are on page 2.
    expect(pos.some((p) => p.page === 2 && p.text.includes("Nasivion Saline Nasal Drops"))).toBe(true);
    expect(pos.some((p) => p.page === 2 && /FOLLOW-UP/i.test(p.text))).toBe(true);
  });
});

describe("the stress prescription keeps everything", () => {
  it.each([
    ["A4 blank", stressPayload()],
    ["A4 pre-printed 110/60", stressPayload(PREPRINTED)],
    ["A5 blank", stressPayload({ paper_size: "A5" })],
    ["A5 pre-printed 110/60", stressPayload({ paper_size: "A5", ...PREPRINTED })],
  ])("%s: all 15 medicines, the free-text doses as written, every advice line and the follow-up with its weekday", async (_name, payload) => {
    const text = flat(pdfText(await renderPrescriptionPdf(payload)));
    expect(STRESS_MEDICATIONS).toHaveLength(15);
    for (const m of STRESS_MEDICATIONS) expect(text, m.medicine_name).toContain(m.medicine_name);
    expect(text).toContain("Gargle 3 times a day");
    expect(text).toContain("2 drops each nostril 4 times a day");
    for (const a of payload.advice ?? []) expect(text, a).toContain(a);
    expect(text).toContain("Fri, 27 Nov 2026");
  });
});

describe("the signature block never stands alone (Fix 1)", () => {
  it.each([
    ["A4 stress, blank", stressPayload()],
    ["A4 stress, pre-printed 110/60", stressPayload(PREPRINTED)],
    ["A5 stress, blank", stressPayload({ paper_size: "A5" })],
    ["A5 stress, pre-printed 110/60", stressPayload({ paper_size: "A5", ...PREPRINTED })],
    ["A5 short, pre-printed 110/60", basePayload({ paper_size: "A5", ...PREPRINTED })],
    ["A4 stress, unsigned (draft)", stressPayload({ signed_at: null })],
  ])("%s: the signature's page also carries the last lines of the prescription", async (_name, payload) => {
    const pdf = await renderPrescriptionPdf(payload);
    const { lines } = contentBesideSignature(pdf);
    expect(lines.length, lines.map((l) => l.text).join(" | ")).toBeGreaterThanOrEqual(2);
  });
});

describe("footer and stamp", () => {
  it("blank paper prints the product line on every page; pre-printed paper never", async () => {
    const blank = await renderPrescriptionPdf(stressPayload());
    const pos = pdfTextPositions(blank);
    expect(pos.filter((p) => p.text.includes("Generated with The CliniQ AI")).map((p) => p.page)).toEqual([...Array(pages(blank)).keys()].map((i) => i + 1));
    expect(pdfText(await renderPrescriptionPdf(stressPayload(PREPRINTED)))).not.toContain("Generated with The CliniQ AI");
  });

  it("a signed PDF carries the electronic-signature stamp with the doctor, the registration number and the signing time in IST", async () => {
    const payload = basePayload();
    expect(buildRxContent(payload).signature.line).toBe("Electronically signed by Dr. Asha Example · Reg. No. SMC-0001 · 20 Nov 2026, 4:00 pm IST");
    const text = flat(pdfText(await renderPrescriptionPdf(payload)));
    expect(text).toMatch(/ELECTRONICALLY SIGNED BY Dr\. Asha Example Reg\. No\. SMC-0001 20 Nov 2026, 4:00 pm IST/i);
    expect(text).not.toContain("DRAFT");
  });

  it("an unsigned version is a draft: no stamp", async () => {
    const text = pdfText(await renderPrescriptionPdf(basePayload({ signed_at: null })));
    expect(text).toContain("DRAFT, not signed");
    expect(text).not.toMatch(/ELECTRONICALLY SIGNED BY/i);
  });

  it("the dose pattern prints as morning, afternoon and night; a free-text dose as written", async () => {
    const text = flat(pdfText(await renderPrescriptionPdf(basePayload())));
    expect(text).toContain("1 Morn · 0 Aft · 1 Night");
    expect(text).toContain("SOS");
  });
});

describe("the logo is bound to its box", () => {
  const BOX = { A4: { w: 120, h: 40 }, A5: { w: 99, h: 32.4 } } as const;

  it.each([
    ["A4", "wide", WIDE_LOGO, 3],
    ["A4", "tall", TALL_LOGO, 0.5],
    ["A5", "wide", WIDE_LOGO, 3],
    ["A5", "tall", TALL_LOGO, 0.5],
  ] as const)("%s, %s logo: inside the box, aspect kept, header unchanged", async (paper, _shape, png, ratio) => {
    const plain = await renderPrescriptionPdf(basePayload({ paper_size: paper }));
    const pdf = await renderPrescriptionPdf(withLogo(basePayload({ paper_size: paper }), png));
    const images = pdfImagePlacements(pdf);
    expect(images).toHaveLength(1);
    const [logo] = images;
    expect(logo.page).toBe(1);
    expect(logo.width).toBeLessThanOrEqual(BOX[paper].w + 0.01);
    expect(logo.height).toBeLessThanOrEqual(BOX[paper].h + 0.01);
    expect(logo.width / logo.height).toBeCloseTo(ratio, 1);
    // It fills the box on its limiting side (fitted, not shrunk to nothing).
    expect(Math.max(logo.width / BOX[paper].w, logo.height / BOX[paper].h)).toBeGreaterThan(0.99);
    // The logo never makes the header taller: its bottom edge is above the last line of the header's text. On A4 the patient's name prints at the
    // same place with and without it; on A5 the narrower text column may wrap the address one line more (the text, not the logo, sets the height).
    const pos = pdfTextPositions(pdf);
    const nameY = pos.find((p) => p.text === "Ravi Synthetic")?.yFromTop as number;
    const headerBottom = Math.max(...pos.filter((p) => p.page === 1 && p.yFromTop < nameY - 5).map((p) => p.yFromTop));
    expect(logo.yFromTop + logo.height).toBeLessThanOrEqual(headerBottom + 2);
    if (paper === "A4") {
      const nameAt = (bytes: Buffer) => pdfTextPositions(bytes).find((p) => p.text === "Ravi Synthetic")?.yFromTop;
      expect(nameAt(pdf)).toBe(nameAt(plain));
    }
  });

  it("no logo, a logo that is not a checked PNG or JPEG data URI, or an http URL: nothing is drawn", async () => {
    for (const logo of [null, "https://example.test/logo.png", "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "data:image/png;base64,AAAA"]) {
      const p = basePayload();
      const pdf = await renderPrescriptionPdf({ ...p, clinic: { ...p.clinic, logo_data_uri: logo, logo_url: "https://example.test/logo.png" } });
      expect(pdfImagePlacements(pdf), String(logo)).toHaveLength(0);
    }
  });

  it("pre-printed stationery carries its own letterhead: no logo", async () => {
    expect(pdfImagePlacements(await renderPrescriptionPdf(withLogo(basePayload(PREPRINTED), WIDE_LOGO)))).toHaveLength(0);
  });
});

describe("the signature image (image mode)", () => {
  const sha = createHash("sha256").update(SIGNATURE).digest("hex");

  it("a checked image is drawn above the stamp text", async () => {
    const uri = signatureDataUriIfValid(new Uint8Array(SIGNATURE), sha);
    expect(uri).toBe(pngDataUri(SIGNATURE));
    const pdf = await renderPrescriptionPdf(withSignature(basePayload(), uri));
    const images = pdfImagePlacements(pdf);
    expect(images).toHaveLength(1);
    const label = pdfTextPositions(pdf).find((p) => /ELECTRONICALLY SIGNED BY/i.test(p.text));
    expect(label).toBeDefined();
    expect(images[0].page).toBe((label as PdfTextPosition).page);
    expect(flat(pdfText(pdf))).toContain("Electronically signed by Dr. Asha Example · Reg. No. SMC-0001 · 20 Nov 2026, 4:00 pm IST");
  });

  it("tampered bytes (SHA-256 mismatch) fall back to the stamp", async () => {
    const tampered = Buffer.from(SIGNATURE);
    tampered[tampered.length - 20] ^= 0xff;
    const uri = signatureDataUriIfValid(new Uint8Array(tampered), sha);
    expect(uri).toBeNull();
    const pdf = await renderPrescriptionPdf(withSignature(basePayload(), uri));
    expect(pdfImagePlacements(pdf)).toHaveLength(0);
    expect(pdfText(pdf)).toMatch(/ELECTRONICALLY SIGNED BY/i);
  });

  it("bytes that match the hash but are not a valid PNG are refused too", () => {
    const junk = new Uint8Array(Buffer.from("not a png at all, just synthetic bytes"));
    expect(signatureDataUriIfValid(junk, createHash("sha256").update(junk).digest("hex"))).toBeNull();
  });

  it("a stamp-mode version never draws an image, even if one is present", async () => {
    const p = basePayload();
    const pdf = await renderPrescriptionPdf({ ...p, signature_mode: "stamp", doctor: { ...p.doctor, signature_image: pngDataUri(SIGNATURE) } });
    expect(pdfImagePlacements(pdf)).toHaveLength(0);
  });

  it("the print view keeps a pen box, unless the doctor turned on 'Print my signature too' and the version was signed with the image", () => {
    const signed = withSignature(basePayload(), pngDataUri(SIGNATURE));
    expect(buildRxContent(signed, { output: "print" }).signature.kind).toBe("blank");
    expect(buildRxContent({ ...signed, print_signature: true }, { output: "print" }).signature.kind).toBe("pen-image");
    expect(buildRxContent({ ...signed, print_signature: true, signature_mode: "stamp" }, { output: "print" }).signature.kind).toBe("blank");
    expect(buildRxContent({ ...signed, signed_at: null, print_signature: true }, { output: "print" }).signature.kind).toBe("draft");
  });
});

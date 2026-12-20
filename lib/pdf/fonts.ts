import path from "node:path";
import { Font } from "@react-pdf/renderer";

/**
 * The embedded PDF font (V2-10 10-05, F-1): IBM Plex Sans Regular and SemiBold, unmodified WOFF files under `lib/pdf/fonts/` (SIL Open Font License 1.1,
 * `IBMPlexSans-OFL.txt`; provenance in `lib/pdf/fonts/PROVENANCE.md`). The standard PDF fonts (Helvetica, WinAnsi) have no ₹ (U+20B9) and no U+2212 minus,
 * so the receipt drew "¹" for ₹ until it printed "Rs."; this font has both. Registered once per process; the renderer embeds only the glyphs a document
 * uses. The files are read from the working directory (`next.config.ts` traces them into every server bundle).
 *
 * CLQ-26: the files are WOFF (1.0), never WOFF2. fontkit (the renderer's font engine) subsets a WOFF2 font by copying the TRANSFORMED `glyf`/`loca`
 * tables of the WOFF2 stream as if they were plain TrueType tables, so the embedded subset had no usable outlines and every character of the receipt was
 * invisible (the text layer was still there, which is why text extraction passed). WOFF 1.0 tables are the original TrueType tables, only zlib-compressed.
 * tests/billing/receipt-content.spec.ts checks the embedded glyphs have outlines.
 */
export const PDF_SANS = "IBMPlexSans";

let registered = false;

export function registerPdfFonts(): void {
  if (registered) return;
  const dir = path.join(process.cwd(), "lib", "pdf", "fonts");
  Font.register({
    family: PDF_SANS,
    fonts: [
      { src: path.join(dir, "IBMPlexSans-Regular.woff"), fontWeight: 400 },
      { src: path.join(dir, "IBMPlexSans-SemiBold.woff"), fontWeight: 600 },
      { src: path.join(dir, "IBMPlexSans-SemiBold.woff"), fontWeight: 700 },
    ],
  });
  registered = true;
}

/**
 * The prescription's font (CLQ-33, PO decision D8): Noto Sans Regular and Bold, unmodified TrueType files under `lib/pdf/fonts/` (SIL Open Font License
 * 1.1, `NotoSans-OFL.txt`; provenance in `lib/pdf/fonts/PROVENANCE.md`). It has ℞ (U+211E), ₹ and the dose pattern's characters, and a Devanagari partner
 * for later Hindi printing. TrueType, never WOFF2 (CLQ-26 above). Registered once per process; the renderer embeds only the glyphs a document uses.
 */
export const PDF_RX_SANS = "NotoSans";

let rxRegistered = false;

export function registerRxPdfFonts(): void {
  if (rxRegistered) return;
  const dir = path.join(process.cwd(), "lib", "pdf", "fonts");
  Font.register({
    family: PDF_RX_SANS,
    fonts: [
      { src: path.join(dir, "NotoSans-Regular.ttf"), fontWeight: 400 },
      { src: path.join(dir, "NotoSans-Bold.ttf"), fontWeight: 700 },
    ],
  });
  rxRegistered = true;
}

import path from "node:path";
import { Font } from "@react-pdf/renderer";

/**
 * The embedded PDF font (V2-10 10-05, F-1): IBM Plex Sans Regular and SemiBold, unmodified woff2 files under `lib/pdf/fonts/` (SIL Open Font License 1.1,
 * `IBMPlexSans-OFL.txt`; provenance in `lib/pdf/fonts/PROVENANCE.md`). The standard PDF fonts (Helvetica, WinAnsi) have no ₹ (U+20B9) and no U+2212 minus,
 * so the receipt drew "¹" for ₹ until it printed "Rs."; this font has both. Registered once per process; the renderer embeds only the glyphs a document
 * uses. The files are read from the working directory (`next.config.ts` traces them into every server bundle).
 */
export const PDF_SANS = "IBMPlexSans";

let registered = false;

export function registerPdfFonts(): void {
  if (registered) return;
  const dir = path.join(process.cwd(), "lib", "pdf", "fonts");
  Font.register({
    family: PDF_SANS,
    fonts: [
      { src: path.join(dir, "IBMPlexSans-Regular.woff2"), fontWeight: 400 },
      { src: path.join(dir, "IBMPlexSans-SemiBold.woff2"), fontWeight: 600 },
      { src: path.join(dir, "IBMPlexSans-SemiBold.woff2"), fontWeight: 700 },
    ],
  });
  registered = true;
}

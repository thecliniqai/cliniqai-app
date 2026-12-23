import "server-only";

import path from "node:path";

/**
 * Page 1 of a PDF as a PNG (CLQ-43, the public link page's preview). Phones (Android Chrome, iOS WebKit) and headless Chromium do not draw a PDF inside an
 * `<iframe>`, so the patient opening a WhatsApp link saw an empty grey box. The page shows this image instead, with the PDF one tap away.
 *
 * pdf.js (`pdfjs-dist`, Apache-2.0; Mozilla's renderer) draws the page onto `@napi-rs/canvas` (MIT; prebuilt Skia binaries, no system libraries). Both stay
 * outside the server bundle (`serverExternalPackages`); their runtime files (the worker, the standard fonts React-PDF does not embed, the CMaps and the
 * image-decoder wasm of scanned reports) are traced in by `next.config.ts`. Loaded on first use only: nothing else imports them.
 *
 * The bytes may be an uploaded document (a lab report), so they are untrusted input:
 * - pdf.js 6 never evaluates code from a PDF (font programs are interpreted; the `eval` path of CVE-2024-4367 is gone), and there is no scripting, no
 *   XFA and no network (`data` only, `useWorkerFetch: false`: the font, CMap and wasm files are read from this package on disk);
 * - only PDFs up to {@link MAX_PREVIEW_PDF_BYTES} are read, only page 1 is drawn, at a fixed width with the height capped, so a hostile page size cannot
 *   allocate a huge canvas;
 * - any failure (not a PDF, encrypted, malformed, too slow) gives `null`; the caller answers 404 and the page keeps its "Open PDF" link.
 */

/** The uploads are capped at 4 MB (features/labs/utils.ts); generated documents are far smaller. */
export const MAX_PREVIEW_PDF_BYTES = 8 * 1024 * 1024;
/** Image width in pixels: sharp on a 3x phone at the page's ~360 px card width. */
export const PREVIEW_WIDTH_PX = 1000;
/** A page taller than 2x its width (a receipt roll, a hostile MediaBox) is drawn at a smaller scale. */
const MAX_HEIGHT_PX = PREVIEW_WIDTH_PX * 2;
const RENDER_TIMEOUT_MS = 10_000;

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjsPromise: Promise<PdfJs> | null = null;

function pdfjsRoot(): string {
  return path.join(process.cwd(), "node_modules", "pdfjs-dist");
}

function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs").then((mod) => {
    // In Node pdf.js runs its worker code on this thread (a "fake worker"), imported from this file.
    mod.GlobalWorkerOptions.workerSrc = path.join(pdfjsRoot(), "legacy", "build", "pdf.worker.mjs");
    return mod;
  });
  return pdfjsPromise;
}

function isPdf(bytes: Uint8Array): boolean {
  return bytes.length > 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d; // %PDF-
}

/** The PNG of page 1, {@link PREVIEW_WIDTH_PX} wide; `null` for anything that is not a readable PDF. Never throws. */
export async function renderPdfFirstPagePng(bytes: Uint8Array): Promise<Buffer | null> {
  if (bytes.length > MAX_PREVIEW_PDF_BYTES || !isPdf(bytes)) return null;
  let task: ReturnType<PdfJs["getDocument"]> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const pdfjs = await loadPdfJs();
    const root = pdfjsRoot();
    task = pdfjs.getDocument({
      // A copy: pdf.js transfers (detaches) the buffer it is given.
      data: new Uint8Array(bytes),
      enableXfa: false,
      useSystemFonts: false,
      useWorkerFetch: false,
      isOffscreenCanvasSupported: false,
      standardFontDataUrl: `${path.join(root, "standard_fonts")}/`,
      cMapUrl: `${path.join(root, "cmaps")}/`,
      cMapPacked: true,
      wasmUrl: `${path.join(root, "wasm")}/`,
      iccUrl: `${path.join(root, "iccs")}/`,
      verbosity: 0,
    });
    const loading = task;
    const render = (async () => {
      const doc = await loading.promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      if (!(base.width > 0 && base.height > 0)) return null;
      const scale = Math.min(PREVIEW_WIDTH_PX / base.width, MAX_HEIGHT_PX / base.height);
      const viewport = page.getViewport({ scale });
      // In Node the factory makes an @napi-rs/canvas canvas (its `toBuffer` encodes the PNG).
      const factory = doc.canvasFactory as { create(width: number, height: number): { canvas: HTMLCanvasElement & { toBuffer(mime: "image/png"): Buffer } } };
      const { canvas } = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvas, viewport, background: "#ffffff" }).promise;
      return canvas.toBuffer("image/png");
    })().catch(() => null); // after a timeout, `destroy()` below rejects the render: never an unhandled rejection
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), RENDER_TIMEOUT_MS);
    });
    return await Promise.race([render, timeout]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    await task?.destroy().catch(() => undefined);
  }
}

import "server-only";

import path from "node:path";
import { Worker } from "node:worker_threads";

/**
 * Page 1 of a PDF as a PNG (CLQ-43, the public link page's preview). Phones (Android Chrome, iOS WebKit) and headless Chromium do not draw a PDF inside an
 * `<iframe>`, so the patient opening a WhatsApp link saw an empty grey box. The page shows this image instead, with the PDF one tap away.
 *
 * pdf.js (`pdfjs-dist`, Apache-2.0; Mozilla's renderer) draws the page onto `@napi-rs/canvas` (MIT; prebuilt Skia binaries, no system libraries). Both stay
 * outside the server bundle (`serverExternalPackages`); their runtime files and the worker script are traced in by `next.config.ts`.
 *
 * The bytes may be an uploaded document (a lab report), so they are untrusted input (CLQ-43 adversarial review #1):
 * - the render runs in its own worker thread (`rasterize-worker.mjs`), never on the request thread: its V8 heap is capped and it is terminated on timeout,
 *   which stops even synchronous decoding (a flate bomb, a huge image); at most {@link MAX_CONCURRENT_RENDERS} run per instance, a further request is
 *   answered "busy" (the route says 503), so a burst cannot stall the other requests of the instance;
 * - pdf.js caps the pixels of any one image and the area of any canvas, so native (Skia) memory stays bounded too;
 * - pdf.js 6 never evaluates code from a PDF (font programs are interpreted; the `eval` path of CVE-2024-4367 is gone), and there is no scripting, no
 *   XFA and no network (`data` only, `useWorkerFetch: false`: the font, CMap and wasm files are read from this package on disk);
 * - only PDFs up to {@link MAX_PREVIEW_PDF_BYTES} are read, only page 1 is drawn, at a fixed width with the height capped;
 * - any failure (not a PDF, encrypted, malformed, too slow, too big) gives `null`; the caller answers 404 and the page keeps its "Download" link.
 */

/** The uploads are capped at 4 MB (features/labs/utils.ts); generated documents are far smaller. */
export const MAX_PREVIEW_PDF_BYTES = 8 * 1024 * 1024;
/** Image width in pixels: sharp on a 3x phone at the page's ~360 px card width. */
export const PREVIEW_WIDTH_PX = 1000;
/** A page taller than 2x its width (a receipt roll, a hostile MediaBox) is drawn at a smaller scale. */
const MAX_HEIGHT_PX = PREVIEW_WIDTH_PX * 2;
export const RENDER_TIMEOUT_MS = 10_000;
export const MAX_CONCURRENT_RENDERS = 2;
/** One image of at most 16 megapixels is decoded; a larger one is left blank. */
const MAX_IMAGE_PIXELS = 16_000_000;
/** No canvas pdf.js makes (the page, an image's scratch canvas) may exceed 64 MB. */
const MAX_CANVAS_BYTES = 64 * 1024 * 1024;

export const PREVIEW_BUSY = "busy" as const;

let running = 0;

function isPdf(bytes: Uint8Array): boolean {
  return (
    bytes.length > 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ); // %PDF-
}

function renderInWorker(
  bytes: Uint8Array,
  timeoutMs: number
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    // Its own copy: the copy's buffer is moved to the worker, the caller's bytes stay usable.
    const copy = new Uint8Array(bytes);
    let worker: Worker;
    try {
      worker = new Worker(
        path.join(process.cwd(), "lib", "pdf", "rasterize-worker.mjs"),
        {
          workerData: {
            bytes: copy,
            root: path.join(process.cwd(), "node_modules", "pdfjs-dist"),
            width: PREVIEW_WIDTH_PX,
            maxHeight: MAX_HEIGHT_PX,
            maxImagePixels: MAX_IMAGE_PIXELS,
            maxCanvasBytes: MAX_CANVAS_BYTES,
          },
          transferList: [copy.buffer],
          resourceLimits: {
            maxOldGenerationSizeMb: 256,
            maxYoungGenerationSizeMb: 32,
            stackSizeMb: 4,
          },
          stdout: true,
          stderr: true,
        }
      );
    } catch {
      resolve(null);
      return;
    }
    // Decoder chatter (wasm warnings) never reaches the process's console: it is not the structured log.
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const finish = (png: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolve(png);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.once("message", (msg: unknown) =>
      finish(
        msg instanceof Uint8Array
          ? Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength)
          : null
      )
    );
    worker.once("error", () => finish(null));
    worker.once("exit", () => finish(null));
  });
}

/**
 * The PNG of page 1, {@link PREVIEW_WIDTH_PX} wide; `null` for anything that is not a readable PDF (or took longer than `timeoutMs`);
 * {@link PREVIEW_BUSY} when this instance is already drawing {@link MAX_CONCURRENT_RENDERS} previews. Never throws.
 */
export async function renderPdfFirstPagePng(
  bytes: Uint8Array,
  timeoutMs: number = RENDER_TIMEOUT_MS
): Promise<Buffer | null | typeof PREVIEW_BUSY> {
  if (bytes.length > MAX_PREVIEW_PDF_BYTES || !isPdf(bytes)) return null;
  if (running >= MAX_CONCURRENT_RENDERS) return PREVIEW_BUSY;
  running += 1;
  try {
    return await renderInWorker(bytes, timeoutMs);
  } finally {
    running -= 1;
  }
}

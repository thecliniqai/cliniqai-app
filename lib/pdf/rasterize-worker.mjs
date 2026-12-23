// CLQ-43: the page-1 renderer's worker thread (spawned by lib/pdf/rasterize.ts, never imported). Plain ESM on disk so the Worker can load it outside the
// server bundle (next.config.ts traces it in). It renders page 1 of `workerData.bytes` and posts the PNG, or posts null on any failure. The parent caps its
// V8 heap (`resourceLimits`) and terminates it on timeout, which stops even synchronous decoding; pdf.js's own caps below bound image and canvas memory.
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { bytes, root, width, maxHeight, maxImagePixels, maxCanvasBytes } =
  workerData;

async function render() {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = path.join(
    root,
    "legacy",
    "build",
    "pdf.worker.mjs"
  );
  const task = pdfjs.getDocument({
    data: bytes,
    enableXfa: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    // An image larger than this is skipped (drawn blank), never decoded: a tiny compressed 60000 x 60000 mask cannot allocate gigabytes.
    maxImageSize: maxImagePixels,
    canvasMaxAreaInBytes: maxCanvasBytes,
    standardFontDataUrl: `${path.join(root, "standard_fonts")}/`,
    cMapUrl: `${path.join(root, "cmaps")}/`,
    cMapPacked: true,
    wasmUrl: `${path.join(root, "wasm")}/`,
    iccUrl: `${path.join(root, "iccs")}/`,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (!(base.width > 0 && base.height > 0)) return null;
    const scale = Math.min(width / base.width, maxHeight / base.height);
    const viewport = page.getViewport({ scale });
    const { canvas } = doc.canvasFactory.create(
      Math.ceil(viewport.width),
      Math.ceil(viewport.height)
    );
    await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    return canvas.toBuffer("image/png");
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

render().then(
  (png) => parentPort.postMessage(png ?? null),
  () => parentPort.postMessage(null)
);

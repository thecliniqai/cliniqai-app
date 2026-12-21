/**
 * CLQ-33: the clinic logo clean-up that runs in the browser (the CLQ-32 approach: no server dependency). A chosen PNG or JPEG becomes a small
 * image the prescription can print inside its fixed box:
 *   1. the empty edges (transparent, or near-white paper) are trimmed, a small margin kept;
 *   2. the result is fitted within 600 × 200 px (never enlarged);
 *   3. it is exported as PNG (the browser's metadata chunks dropped); when that is above 256 KB (a photo-like logo), as JPEG on white instead.
 * The pixel step is a pure function (unit-tested in tests/clinics/logo.spec.ts); the server re-checks every byte it receives
 * (`features/clinics/logo-server.ts`) and trusts nothing else.
 */
import { bytesToBase64, keepSignatureChunks } from "@/features/signatures/png";
import { fitWithin, type Bounds } from "@/features/signatures/image";
import { inspectLogo, LOGO_MAX_BYTES, LOGO_MAX_HEIGHT, LOGO_MAX_WIDTH } from "./logo";

/** A pixel at or above this brightness on every channel is paper; an alpha below `BACKGROUND_ALPHA` is no pixel at all. */
const PAPER_LEVEL = 245;
const BACKGROUND_ALPHA = 16;
/** Pixels kept around the trimmed logo. */
export const LOGO_TRIM_MARGIN = 4;

/** The box around every pixel that is neither transparent nor near-white, grown by `margin`; null when the image is empty. */
export function logoContentBounds(data: Uint8ClampedArray, width: number, height: number, margin: number = LOGO_TRIM_MARGIN): Bounds | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = data[i + 3]!;
      if (a < BACKGROUND_ALPHA) continue;
      if (data[i]! >= PAPER_LEVEL && data[i + 1]! >= PAPER_LEVEL && data[i + 2]! >= PAPER_LEVEL) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const x = Math.max(0, minX - margin);
  const y = Math.max(0, minY - margin);
  return { x, y, width: Math.min(width, maxX + margin + 1) - x, height: Math.min(height, maxY + margin + 1) - y };
}

export type ProcessedLogo = { ok: true; bytes: Uint8Array; width: number; height: number; dataUrl: string } | { ok: false; reason: "blank" | "unsupported" | "size" };

const WORK_MAX_SIDE = 2400;

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function blobBytes(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Uint8Array | null> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** Runs steps 1-3 on a decoded image. */
export async function processLogoImage(source: CanvasImageSource, sourceWidth: number, sourceHeight: number): Promise<ProcessedLogo> {
  if (sourceWidth < 1 || sourceHeight < 1) return { ok: false, reason: "unsupported" };
  const workScale = Math.min(1, WORK_MAX_SIDE / Math.max(sourceWidth, sourceHeight));
  const workWidth = Math.max(1, Math.round(sourceWidth * workScale));
  const workHeight = Math.max(1, Math.round(sourceHeight * workScale));
  const work = canvasOf(workWidth, workHeight);
  const ctx = work.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { ok: false, reason: "unsupported" };
  ctx.drawImage(source, 0, 0, workWidth, workHeight);
  const bounds = logoContentBounds(ctx.getImageData(0, 0, workWidth, workHeight).data, workWidth, workHeight);
  if (!bounds) return { ok: false, reason: "blank" };

  const size = fitWithin(bounds.width, bounds.height, LOGO_MAX_WIDTH, LOGO_MAX_HEIGHT);
  const out = canvasOf(size.width, size.height);
  const outCtx = out.getContext("2d");
  if (!outCtx) return { ok: false, reason: "unsupported" };
  outCtx.imageSmoothingQuality = "high";
  outCtx.drawImage(work, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, size.width, size.height);

  let bytes: Uint8Array | null = null;
  const png = await blobBytes(out, "image/png");
  const kept = png ? keepSignatureChunks(png) : null;
  if (kept && kept.length <= LOGO_MAX_BYTES) bytes = kept;
  else {
    // A photo-like logo: JPEG on white (JPEG has no transparency), at falling quality until it fits.
    const flat = canvasOf(size.width, size.height);
    const flatCtx = flat.getContext("2d");
    if (!flatCtx) return { ok: false, reason: "unsupported" };
    flatCtx.fillStyle = "#ffffff";
    flatCtx.fillRect(0, 0, size.width, size.height);
    flatCtx.drawImage(out, 0, 0);
    for (const q of [0.9, 0.8, 0.7]) {
      const jpeg = await blobBytes(flat, "image/jpeg", q);
      if (jpeg && jpeg.length <= LOGO_MAX_BYTES) {
        bytes = jpeg;
        break;
      }
    }
  }
  if (!bytes) return { ok: false, reason: "size" };
  const check = inspectLogo(bytes);
  if (!check.ok) return { ok: false, reason: check.reason === "size" ? "size" : "unsupported" };
  return {
    ok: true,
    bytes,
    width: check.width,
    height: check.height,
    dataUrl: `data:image/${check.kind};base64,${bytesToBase64(bytes)}`,
  };
}

/** Decodes a chosen file and processes it. A file the browser cannot decode is `unsupported`. */
export async function processLogoFile(file: Blob): Promise<ProcessedLogo> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unsupported" };
  }
  try {
    return await processLogoImage(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

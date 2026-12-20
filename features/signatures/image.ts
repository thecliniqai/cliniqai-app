/**
 * CLQ-32: the signature clean-up that runs in the browser (plan "Image processing runs in the browser": no server dependency).
 * A photo, a scan or a drawing becomes a small transparent PNG:
 *   1. near-white (paper) pixels become transparent; the paper level is measured per image, so a grey photo of white paper works;
 *   2. the remaining ink is darkened to near-black, keeping its edge softness as alpha;
 *   3. the empty edges are trimmed (a small margin stays);
 *   4. the result is fitted within 600 x 200 px and exported as PNG.
 * The pixel steps are pure functions over RGBA arrays (unit-tested in tests/signatures/image.spec.ts); `processSignatureImage` is
 * the canvas glue. The server re-checks the PNG it receives (features/signatures/png.ts) and trusts nothing else.
 */
import { bytesToBase64, keepSignatureChunks, SIGNATURE_MAX_HEIGHT, SIGNATURE_MAX_WIDTH } from "./png";

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The ink colour every kept pixel gets (near-black, prints well on black-and-white printers). */
export const INK_RGB = [17, 17, 17] as const;
/** An alpha below this is treated as no ink when trimming (stray specks of paper texture). */
const INK_ALPHA_MIN = 40;
/** Pixels kept around the trimmed ink. */
export const TRIM_MARGIN = 6;

/** Perceived brightness 0..255 of a pixel over white (a transparent pixel is white paper). */
export function luminance(r: number, g: number, b: number, a: number): number {
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return 255 - ((255 - lum) * a) / 255;
}

/**
 * The paper level of an image: the 90th percentile of its brightness (most of a signature photo is paper). Never below 96, so
 * an almost black image does not turn its ink into paper.
 */
export function paperLevel(data: Uint8ClampedArray): number {
  const histogram = new Uint32Array(256);
  const pixels = data.length / 4;
  for (let i = 0; i < data.length; i += 4) histogram[Math.round(luminance(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!))]!++;
  const target = pixels * 0.9;
  let seen = 0;
  for (let level = 0; level < 256; level++) {
    seen += histogram[level]!;
    if (seen >= target) return Math.max(96, level);
  }
  return 255;
}

/**
 * Steps 1-2 in place: paper becomes transparent, ink near-black with an alpha that grows with its darkness. A pixel at or above
 * 82% of the paper level is paper; at or below 45% of it, solid ink; in between, a soft edge.
 */
export function inkify(data: Uint8ClampedArray, paper: number = paperLevel(data)): void {
  const light = paper * 0.82;
  const dark = paper * 0.45;
  for (let i = 0; i < data.length; i += 4) {
    const lum = luminance(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!);
    const alpha = lum >= light ? 0 : lum <= dark ? 255 : Math.round((255 * (light - lum)) / (light - dark));
    data[i] = INK_RGB[0];
    data[i + 1] = INK_RGB[1];
    data[i + 2] = INK_RGB[2];
    data[i + 3] = alpha;
  }
}

/** Step 3: the box around every pixel with visible ink, grown by `margin` and kept inside the image; null when there is no ink. */
export function inkBounds(data: Uint8ClampedArray, width: number, height: number, margin: number = TRIM_MARGIN): Bounds | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! < INK_ALPHA_MIN) continue;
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

/** Step 4: the size that fits `width` x `height` inside the box, keeping the aspect ratio; never enlarged, never below 1 px. */
export function fitWithin(width: number, height: number, maxWidth = SIGNATURE_MAX_WIDTH, maxHeight = SIGNATURE_MAX_HEIGHT): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.min(maxWidth, Math.max(1, Math.round(width * scale))),
    height: Math.min(maxHeight, Math.max(1, Math.round(height * scale))),
  };
}

/** A large photo is first drawn at most this wide or tall (memory on phones; the ink is still far above 600 x 200). */
const WORK_MAX_SIDE = 1600;

export type ProcessedSignature = { ok: true; bytes: Uint8Array; width: number; height: number; dataUrl: string } | { ok: false; reason: "blank" | "unsupported" };

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function canvasPng(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  // Only the image chunks the server accepts (a browser's metadata chunks are dropped; the pixels are unchanged).
  return blob ? keepSignatureChunks(new Uint8Array(await blob.arrayBuffer())) : null;
}

/** Runs steps 1-4 on an image (a decoded photo or the signature pad's canvas) and returns the PNG bytes and a preview URL. */
export async function processSignatureImage(source: CanvasImageSource, sourceWidth: number, sourceHeight: number): Promise<ProcessedSignature> {
  if (sourceWidth < 1 || sourceHeight < 1) return { ok: false, reason: "unsupported" };
  const workScale = Math.min(1, WORK_MAX_SIDE / Math.max(sourceWidth, sourceHeight));
  const workWidth = Math.max(1, Math.round(sourceWidth * workScale));
  const workHeight = Math.max(1, Math.round(sourceHeight * workScale));
  const work = canvasOf(workWidth, workHeight);
  const ctx = work.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { ok: false, reason: "unsupported" };
  ctx.drawImage(source, 0, 0, workWidth, workHeight);
  const pixels = ctx.getImageData(0, 0, workWidth, workHeight);
  inkify(pixels.data);
  const bounds = inkBounds(pixels.data, workWidth, workHeight);
  if (!bounds) return { ok: false, reason: "blank" };
  ctx.putImageData(pixels, 0, 0);

  const size = fitWithin(bounds.width, bounds.height);
  const out = canvasOf(size.width, size.height);
  const outCtx = out.getContext("2d");
  if (!outCtx) return { ok: false, reason: "unsupported" };
  outCtx.imageSmoothingQuality = "high";
  outCtx.drawImage(work, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, size.width, size.height);
  const bytes = await canvasPng(out);
  if (!bytes) return { ok: false, reason: "unsupported" };
  return { ok: true, bytes, width: size.width, height: size.height, dataUrl: `data:image/png;base64,${bytesToBase64(bytes)}` };
}

/** Decodes a chosen file (photo or scan) and processes it. A file the browser cannot decode is `unsupported`. */
export async function processSignatureFile(file: Blob): Promise<ProcessedSignature> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unsupported" };
  }
  try {
    return await processSignatureImage(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/** The fixed text for a processing failure. */
export function processingMessage(reason: "blank" | "unsupported"): string {
  return reason === "blank"
    ? "No signature found in the image. Sign in dark ink on white paper, or draw it."
    : "That file could not be read. Choose a photo (JPG or PNG) of your signature.";
}

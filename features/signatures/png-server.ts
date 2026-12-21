import "server-only";

import { inflateSync } from "node:zlib";

import { type PngLimits, SIGNATURE_PNG_LIMITS, type SignaturePngCheck, walkSignaturePng } from "./png";

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * CLQ-32: the server's full check of a signature PNG: the shared structural rule (`walkSignaturePng`), then the image data
 * inflated with a hard output bound (the exact size a non-interlaced image of these dimensions has, so a deflate bomb stops at
 * that bound) and compared with that size, and every scanline filter byte must be 0..4. A PDF renderer that reads the image
 * later (PR 2) gets bytes that decode to exactly what the browser previewed.
 */
export function verifySignaturePng(bytes: Uint8Array, limits: PngLimits = SIGNATURE_PNG_LIMITS): SignaturePngCheck {
  const check = walkSignaturePng(bytes, limits);
  if (!check.ok) return check;
  const rowBytes = Math.ceil((check.width * CHANNELS[check.colorType]! * check.bitDepth) / 8);
  const expected = check.height * (rowBytes + 1);
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(check.idat), { maxOutputLength: expected + 1 });
  } catch {
    return { ok: false, reason: "not_png" };
  }
  if (raw.length !== expected) return { ok: false, reason: "not_png" };
  for (let row = 0; row < check.height; row++) if (raw[row * (rowBytes + 1)]! > 4) return { ok: false, reason: "not_png" };
  return { ok: true, width: check.width, height: check.height };
}

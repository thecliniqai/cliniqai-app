/**
 * CLQ-32: the signature PNG rule, shared by the server (the upload actions and the public phone route) and the browser (a quick
 * check before sending). The database repeats the structural part (`private.signature_png_info`, migration 000212), so a direct
 * API call is held to the same rule. Only the bytes count: a file name or a declared content type is never trusted.
 *
 * A valid signature image is a PNG walked chunk by chunk: the 8-byte signature; IHDR first (13 bytes, 1..600 x 1..200, a valid
 * bit depth / colour type pair, compression and filter 0, not interlaced); then only PLTE and tRNS (before the image data), one
 * contiguous run of IDAT, and IEND last, ending exactly at the end of the bytes; every chunk CRC correct; 67 bytes .. 150 KB.
 * Anything else (animation frames, colour profiles, text, private chunks, trailing bytes) is refused, so what a browser previews
 * is what a PDF renderer prints. The server also inflates the image data within a fixed bound (`png-server.ts`).
 */
export const SIGNATURE_MAX_BYTES = 150 * 1024;
export const SIGNATURE_MIN_BYTES = 67;
export const SIGNATURE_MAX_WIDTH = 600;
export const SIGNATURE_MAX_HEIGHT = 200;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR = 0x49484452;
const PLTE = 0x504c5445;
const TRNS = 0x74524e53;
const IDAT = 0x49444154;
const IEND = 0x49454e44;

export type SignaturePngCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: "size" | "not_png" | "dimensions" | "truncated" };

/** The walk's result with what the server's inflate check needs. */
export type SignaturePngWalk =
  | { ok: true; width: number; height: number; bitDepth: number; colorType: number; idat: Uint8Array[] }
  | Extract<SignaturePngCheck, { ok: false }>;

let crcTable: Uint32Array | null = null;
/** CRC-32 (the PNG / zlib polynomial) of the bytes; no Node dependency, so the browser check can use it too. */
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function validDepth(colorType: number, depth: number): boolean {
  switch (colorType) {
    case 0:
      return [1, 2, 4, 8, 16].includes(depth);
    case 3:
      return [1, 2, 4, 8].includes(depth);
    case 2:
    case 4:
    case 6:
      return depth === 8 || depth === 16;
    default:
      return false;
  }
}

/** Checks the bytes of a candidate signature image (structure, chunk allowlist, CRCs, dimensions). */
export function inspectSignaturePng(bytes: Uint8Array): SignaturePngCheck {
  const walk = walkSignaturePng(bytes);
  return walk.ok ? { ok: true, width: walk.width, height: walk.height } : walk;
}

/** The size limits a PNG is held to: a signature's by default; CLQ-33's clinic logo has its own byte cap. */
export interface PngLimits {
  maxBytes: number;
  maxWidth: number;
  maxHeight: number;
}

export const SIGNATURE_PNG_LIMITS: PngLimits = { maxBytes: SIGNATURE_MAX_BYTES, maxWidth: SIGNATURE_MAX_WIDTH, maxHeight: SIGNATURE_MAX_HEIGHT };

/** The chunk walk behind `inspectSignaturePng` (and, with its own limits, the clinic logo's check). */
export function walkSignaturePng(bytes: Uint8Array, limits: PngLimits = SIGNATURE_PNG_LIMITS): SignaturePngWalk {
  if (bytes.length < SIGNATURE_MIN_BYTES || bytes.length > limits.maxBytes) return { ok: false, reason: "size" };
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return { ok: false, reason: "not_png" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  let plte = false;
  let trns = false;
  let idatDone = false;
  const idat: Uint8Array[] = [];
  for (;;) {
    if (pos + 12 > bytes.length) return { ok: false, reason: "truncated" };
    const length = view.getUint32(pos);
    if (pos + 12 + length > bytes.length) return { ok: false, reason: "truncated" };
    const type = view.getUint32(pos + 4);
    const data = bytes.subarray(pos + 8, pos + 8 + length);
    if (crc32(bytes.subarray(pos + 4, pos + 8 + length)) !== view.getUint32(pos + 8 + length)) return { ok: false, reason: "not_png" };
    if (pos === 8) {
      if (type !== IHDR || length !== 13) return { ok: false, reason: "not_png" };
      width = view.getUint32(16);
      height = view.getUint32(20);
      depth = bytes[24]!;
      colorType = bytes[25]!;
      if (bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0 || !validDepth(colorType, depth)) return { ok: false, reason: "not_png" };
      if (width < 1 || height < 1 || width > limits.maxWidth || height > limits.maxHeight) return { ok: false, reason: "dimensions" };
    } else if (type === IDAT) {
      if (idatDone || (colorType === 3 && !plte)) return { ok: false, reason: "not_png" };
      idat.push(data);
    } else {
      if (idat.length > 0) idatDone = true;
      if (type === PLTE) {
        if (plte || idat.length > 0 || trns || colorType === 0 || colorType === 4 || length < 3 || length > 768 || length % 3 !== 0) {
          return { ok: false, reason: "not_png" };
        }
        plte = true;
      } else if (type === TRNS) {
        if (trns || idat.length > 0 || colorType === 4 || colorType === 6) return { ok: false, reason: "not_png" };
        trns = true;
      } else if (type === IEND) {
        if (length !== 0 || idat.length === 0 || pos + 12 !== bytes.length) return { ok: false, reason: "not_png" };
        return { ok: true, width, height, bitDepth: depth, colorType, idat };
      } else {
        return { ok: false, reason: "not_png" };
      }
    }
    pos += 12 + length;
  }
}

/**
 * The browser's canvas PNG reduced to the chunks the rule allows: browsers add ancillary metadata on export (Safari: iDOT, sRGB,
 * pHYs; others: gAMA, iCCP), which carries no pixels. Ancillary chunks (lower-case first letter) other than tRNS are dropped; an
 * unknown critical chunk, or bytes that are not a chunk sequence, give null. The result is then held to `inspectSignaturePng`.
 */
export function keepSignatureChunks(bytes: Uint8Array): Uint8Array | null {
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = view.getUint32(pos);
    const end = pos + 12 + length;
    if (end > bytes.length) return null;
    const type = view.getUint32(pos + 4);
    const ancillary = (bytes[pos + 4]! & 0x20) !== 0;
    if (type === IHDR || type === PLTE || type === TRNS || type === IDAT || type === IEND) parts.push(bytes.subarray(pos, end));
    else if (!ancillary) return null;
    pos = end;
    if (type === IEND) break;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The user-facing text of a refusal (fixed strings, no detail of the file). */
export function signaturePngMessage(reason: Extract<SignaturePngCheck, { ok: false }>["reason"]): string {
  switch (reason) {
    case "size":
      return "The signature image is too large. Try again with a smaller photo.";
    case "dimensions":
      return "The signature image is too large. Try again.";
    default:
      return "That file is not a usable signature image. Try a photo or scan of your signature.";
  }
}

/** Base64 (standard alphabet) of the bytes, without Buffer (works in the browser and on the server). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

/** The bytes of a base64 string, or null when it is not base64. */
export function base64ToBytes(text: string, maxLength = 204_800): Uint8Array | null {
  if (typeof text !== "string" || text.length === 0 || text.length > maxLength || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * CLQ-32: the signature PNG rule, shared by the server (the upload actions and the public phone route) and the browser (a quick
 * check before sending). The database repeats it (`private.signature_png_info`, migration 000212), so a direct API call is held
 * to the same rule. Only the bytes count: a file name or a declared content type is never trusted.
 *
 * A valid signature image is a PNG (the 8-byte signature), whose first chunk is IHDR (length 13), at most 600 x 200 pixels, that
 * ends with the IEND chunk, between 67 bytes (the smallest well-formed PNG) and 150 KB.
 */
export const SIGNATURE_MAX_BYTES = 150 * 1024;
export const SIGNATURE_MIN_BYTES = 67;
export const SIGNATURE_MAX_WIDTH = 600;
export const SIGNATURE_MAX_HEIGHT = 200;

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52] as const;
const PNG_TAIL = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] as const;

export type SignaturePngCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: "size" | "not_png" | "dimensions" | "truncated" };

/** Checks the bytes of a candidate signature image. */
export function inspectSignaturePng(bytes: Uint8Array): SignaturePngCheck {
  if (bytes.length < SIGNATURE_MIN_BYTES || bytes.length > SIGNATURE_MAX_BYTES) return { ok: false, reason: "size" };
  for (let i = 0; i < PNG_HEAD.length; i++) if (bytes[i] !== PNG_HEAD[i]) return { ok: false, reason: "not_png" };
  const tail = bytes.length - PNG_TAIL.length;
  for (let i = 0; i < PNG_TAIL.length; i++) if (bytes[tail + i] !== PNG_TAIL[i]) return { ok: false, reason: "truncated" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1 || width > SIGNATURE_MAX_WIDTH || height > SIGNATURE_MAX_HEIGHT) return { ok: false, reason: "dimensions" };
  return { ok: true, width, height };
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
export function base64ToBytes(text: string): Uint8Array | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 204_800 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

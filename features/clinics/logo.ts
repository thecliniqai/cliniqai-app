/**
 * CLQ-33: the clinic logo's rules, shared by the browser (the Settings → Clinic card checks before sending), the server action and the
 * prescription loader. Only the bytes count: a file name or a declared content type is never trusted, and the logo is never a URL.
 *
 * A logo is a PNG (held to the same chunk walk as a signature, `walkSignaturePng`, with the logo's byte cap) or a baseline/progressive
 * JPEG (SOI, a marker walk to the frame header, EOI last), at most 600 × 200 px and 256 KB. The database repeats the size cap and the path
 * shape (migration 000213); the renderer re-checks the bytes and the SHA-256 recorded on the clinic before it draws them.
 */
import { type PngLimits, walkSignaturePng } from "@/features/signatures/png";

/** The private bucket of the clinic logos (migration 000213). */
export const CLINIC_LOGO_BUCKET = "clinic-logos";
export const LOGO_MAX_BYTES = 256 * 1024;
export const LOGO_MIN_BYTES = 67;
export const LOGO_MAX_WIDTH = 600;
export const LOGO_MAX_HEIGHT = 200;
export const LOGO_PNG_LIMITS: PngLimits = { maxBytes: LOGO_MAX_BYTES, maxWidth: LOGO_MAX_WIDTH, maxHeight: LOGO_MAX_HEIGHT };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The only object name a clinic's logo may have: `<tenant>/logo-<uuid>.png|jpg` (the storage policy and the column CHECK say the same). */
export function isLogoPathOf(tenantId: string, path: unknown): path is string {
  return typeof path === "string" && new RegExp(`^${tenantId.toLowerCase()}/logo-${UUID}\\.(png|jpg)$`).test(path) && new RegExp(`^${UUID}/`).test(path);
}

export type LogoKind = "png" | "jpeg";

export type LogoCheck =
  | { ok: true; kind: LogoKind; width: number; height: number }
  | { ok: false; reason: "size" | "not_image" | "dimensions" };

/** The JPEG frame size from a marker walk (SOI, segments up to the first SOFn), and an EOI at the very end; null when the bytes are not a JPEG. */
export function jpegFrame(bytes: Uint8Array): { width: number; height: number } | null {
  const n = bytes.length;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[n - 2] !== 0xff || bytes[n - 1] !== 0xd9) return null;
  let i = 2;
  while (i + 4 <= n) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    if (len < 2 || i + 2 + len > n) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 8) return null;
      return { height: (bytes[i + 5]! << 8) | bytes[i + 6]!, width: (bytes[i + 7]! << 8) | bytes[i + 8]! };
    }
    if (marker === 0xda || marker === 0xd9) return null; // image data before any frame header
    i += 2 + len;
  }
  return null;
}

/** The structural check of a logo's bytes (the browser runs it before sending; the server adds the PNG inflate check). */
export function inspectLogo(bytes: Uint8Array): LogoCheck {
  if (bytes.length < LOGO_MIN_BYTES || bytes.length > LOGO_MAX_BYTES) return { ok: false, reason: "size" };
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    const walk = walkSignaturePng(bytes, LOGO_PNG_LIMITS);
    if (!walk.ok) return { ok: false, reason: walk.reason === "dimensions" ? "dimensions" : walk.reason === "size" ? "size" : "not_image" };
    return { ok: true, kind: "png", width: walk.width, height: walk.height };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const frame = jpegFrame(bytes);
    if (!frame) return { ok: false, reason: "not_image" };
    if (frame.width < 1 || frame.height < 1 || frame.width > LOGO_MAX_WIDTH || frame.height > LOGO_MAX_HEIGHT) return { ok: false, reason: "dimensions" };
    return { ok: true, kind: "jpeg", ...frame };
  }
  return { ok: false, reason: "not_image" };
}

/** The user-facing text of a refusal (fixed strings, no detail of the file). */
export function logoMessage(reason: Extract<LogoCheck, { ok: false }>["reason"] | "blank" | "unsupported"): string {
  switch (reason) {
    case "size":
      return "The logo is too large. Try a smaller image.";
    case "dimensions":
      return "The logo is too large. Try again.";
    case "blank":
      return "The image looks empty. Choose your clinic's logo.";
    case "unsupported":
      return "That file could not be read. Choose a PNG or JPG image of your logo.";
    default:
      return "That file is not a usable logo. Choose a PNG or JPG image.";
  }
}

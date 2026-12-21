/**
 * The clinic logo on a printed prescription (CLQ-33, PO 2026-12-20: "yes, but strictly adhere to size"). Pure and isomorphic: it reads the pixel size of an
 * already-checked PNG or JPEG `data:` URI and fits it into a fixed box, keeping its aspect ratio, never stretched and never larger than the box, so the logo
 * can neither push the header taller nor run into the clinic's name. The loader (`payload.ts`, `features/clinics/logo-server.ts`) turns `tenants.logo_path` (the clinic-logos bucket, SHA-256 checked) into a checked URI; `logo_url` is never read.
 */

export interface RxLogo {
  src: string;
  /** Intrinsic pixel size. */
  width: number;
  height: number;
}

/** The largest logo a data URI may carry (bytes, decoded): a letterhead logo, not a photo. */
export const MAX_LOGO_BYTES = 256 * 1024;

function base64Bytes(b64: string, max: number): Uint8Array | null {
  try {
    // atob only (global in browsers and Node 16+): a Buffer reference would pull the Buffer polyfill into the consult bundle.
    const bin = atob(b64);
    if (bin.length === 0 || bin.length > max) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function pngSize(b: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !sig.every((v, i) => b[i] === v)) return null;
  // IHDR is the first chunk: length(4) "IHDR"(4) width(4) height(4).
  if (String.fromCharCode(b[12], b[13], b[14], b[15]) !== "IHDR") return null;
  const width = ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0;
  const height = ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0;
  return { width, height };
}

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: (b[i + 5] << 8) | b[i + 6],
        width: (b[i + 7] << 8) | b[i + 8],
      };
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

/**
 * The logo of a `data:image/png;base64,…` or `data:image/jpeg;base64,…` URI whose bytes really are a PNG or a JPEG of a sane size, else null (no logo).
 */
export function readRxLogo(dataUri: string | null | undefined): RxLogo | null {
  if (typeof dataUri !== "string") return null;
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(dataUri);
  if (!m) return null;
  const bytes = base64Bytes(m[2], MAX_LOGO_BYTES);
  if (!bytes) return null;
  const size = m[1] === "png" ? pngSize(bytes) : jpegSize(bytes);
  if (!size || size.width < 1 || size.height < 1 || size.width > 8000 || size.height > 8000) return null;
  return { src: dataUri, ...size };
}

/** The drawn size of a logo inside a `maxWidth` × `maxHeight` box: the aspect ratio kept, as large as fits, never wider or taller than the box. */
export function fitLogo(logo: Pick<RxLogo, "width" | "height">, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(maxWidth / logo.width, maxHeight / logo.height);
  return {
    width: Math.round(logo.width * scale * 100) / 100,
    height: Math.round(logo.height * scale * 100) / 100,
  };
}

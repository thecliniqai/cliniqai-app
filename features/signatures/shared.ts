/** CLQ-32: the private bucket of the doctors' signature images (migration 000212). */
export const SIGNATURE_BUCKET = "doctor-signatures";

/** The bytes of a `bytea` value as PostgREST returns it (`\x` + hex), or null for anything else. */
export function byteaToBytes(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !value.startsWith("\\x")) return null;
  const hex = value.slice(2);
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

import { createHmac } from "node:crypto";

/**
 * V2-11 11-04 (D-12): RFC 6238 TOTP codes for tests (SHA-1, 6 digits, 30 s steps: what Supabase Auth's TOTP factors use),
 * on `node:crypto` only (no `otplib`: no new dependency). The secret is the base32 string Supabase returns at enrolment
 * (`data.totp.secret`). Synthetic accounts only.
 */

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(secret: string): Buffer {
  const clean = secret.replace(/=+$/u, "").replace(/\s+/gu, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error("invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code for `secret` at `nowMs` (default: now); `stepOffset` -1/+1 gives the previous/next window. */
export function totpCode(secret: string, nowMs: number = Date.now(), stepOffset = 0, digits = 6, stepSeconds = 30): string {
  const counter = Math.floor(nowMs / 1000 / stepSeconds) + stepOffset;
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) | ((hmac[offset + 1]! & 0xff) << 16) | ((hmac[offset + 2]! & 0xff) << 8) | (hmac[offset + 3]! & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/**
 * A code that stays valid for at least `marginSeconds` (waits for the next window when the current one is about to end, so a code
 * typed into a page is not refused at the window edge). Returns the code for the window it waited into.
 */
export async function freshTotpCode(secret: string, marginSeconds = 5): Promise<string> {
  const left = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (left <= marginSeconds) await new Promise((resolve) => setTimeout(resolve, (left + 1) * 1000));
  return totpCode(secret);
}

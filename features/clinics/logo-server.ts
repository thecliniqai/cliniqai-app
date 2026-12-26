import "server-only";

import { createHash } from "node:crypto";
import { verifySignaturePng } from "@/features/signatures/png-server";
import { bytesToBase64 } from "@/features/signatures/png";
import { errorTag, log } from "@/lib/log";
import { isMissingStorageObject } from "@/lib/storage/missing-object";
import { CLINIC_LOGO_BUCKET, inspectLogo, isLogoPathOf, LOGO_PNG_LIMITS, type LogoCheck } from "./logo";

/**
 * CLQ-33: the server's checks of a clinic logo. `verifyLogoBytes` is the full check before an upload (the structural walk, and for a PNG
 * the image data inflated within its exact bound, `verifySignaturePng` with the logo's limits). `loadClinicLogoDataUri` is the only way
 * a logo reaches a prescription: the object at the clinic's recorded path, downloaded from the private bucket with the reader's own
 * session (the storage policy admits members of the clinic only), its SHA-256 compared with the recorded one and its bytes checked again.
 * Anything else (no logo, another clinic's path, a changed object, an unreadable one) is null: the prescription prints without a logo.
 * No URL is ever fetched.
 */
export function verifyLogoBytes(bytes: Uint8Array): LogoCheck {
  const check = inspectLogo(bytes);
  if (!check.ok || check.kind !== "png") return check;
  const full = verifySignaturePng(bytes, LOGO_PNG_LIMITS);
  return full.ok ? check : { ok: false, reason: full.reason === "dimensions" ? "dimensions" : full.reason === "size" ? "size" : "not_image" };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function md5Hex(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

interface StorageReader {
  storage: { from(bucket: string): { download(path: string): Promise<{ data: Blob | null; error: unknown }> } };
}

/** The checked logo as a `data:` URI, or null. */
export async function loadClinicLogoDataUri(db: StorageReader, tenantId: string, path: unknown, sha256: unknown): Promise<string | null> {
  return (await readClinicLogo(db, tenantId, path, sha256)).dataUri;
}

/**
 * The same, with `unavailable`: there may be a logo and it could not be downloaded now, so what is drawn without it must not be archived. An object that is
 * not there, a wrong hash and an invalid image are "no logo", not `unavailable`: asking again would not change them.
 */
export async function readClinicLogo(
  db: StorageReader,
  tenantId: string,
  path: unknown,
  sha256: unknown
): Promise<{ dataUri: string | null; unavailable: boolean }> {
  const none = { dataUri: null, unavailable: false };
  if (!isLogoPathOf(tenantId, path) || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return none;
  try {
    const { data, error } = await db.storage.from(CLINIC_LOGO_BUCKET).download(path);
    if (!data) {
      log.warn({ event: "clinics.logo_read_failed", code: errorTag(error) });
      return { dataUri: null, unavailable: !isMissingStorageObject(error) };
    }
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (sha256Hex(bytes) !== sha256) {
      log.warn({ event: "clinics.logo_hash_mismatch", reason: "hash_mismatch" });
      return none;
    }
    const check = verifyLogoBytes(bytes);
    if (!check.ok) {
      log.warn({ event: "clinics.logo_invalid", reason: check.reason });
      return none;
    }
    return { dataUri: `data:image/${check.kind};base64,${bytesToBase64(bytes)}`, unavailable: false };
  } catch (err) {
    log.warn({ event: "clinics.logo_read_failed", code: errorTag(err) });
    return { dataUri: null, unavailable: true };
  }
}

import "server-only";

import { createHash } from "node:crypto";
import { bytesToBase64 } from "@/features/signatures/png";
import { verifySignaturePng } from "@/features/signatures/png-server";
import { SIGNATURE_BUCKET } from "@/features/signatures/shared";
import { errorTag, log } from "@/lib/log";
import { isMissingStorageObject } from "@/lib/storage/missing-object";

/**
 * CLQ-33 (CLQ-32 render): the doctor's signature image for a signed prescription whose frozen `signature_mode` is `image`. The row is the
 * version named by the prescription's frozen `signature_id` (never the doctor's current signature: a later new or removed signature does
 * not change an Rx already signed). It is read with the caller's own session, so the database decides who may: only the doctor
 * themself (plan: "the PDF renderer reads it server-side for the signer only"); for anyone else the read finds nothing and the stamp is
 * printed. The bytes are downloaded from the private bucket and used only when their SHA-256 equals `doctor_signatures.sha256` AND
 * `verifySignaturePng` passes; otherwise null (the stamp). No URL is ever fetched.
 * `unavailable` says that there may be an image and it could not be read now (a failed read or download): what is drawn without it must not be archived. A
 * row or an object that is not there, a wrong hash and an invalid image will not change by asking again: "no image", not `unavailable`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export async function readSignatureImage(
  db: Db,
  tenantId: string,
  doctorId: string,
  signatureId: string
): Promise<{ dataUri: string | null; unavailable: boolean }> {
  try {
    const { data: row, error } = await db
      .from("doctor_signatures")
      .select("storage_path, sha256")
      .eq("id", signatureId)
      .eq("tenant_id", tenantId)
      .eq("user_id", doctorId)
      .maybeSingle();
    if (error) {
      log.warn({ event: "prescriptions.signature_read_failed", code: errorTag(error) });
      return { dataUri: null, unavailable: true };
    }
    if (!row || typeof row.storage_path !== "string" || typeof row.sha256 !== "string") return { dataUri: null, unavailable: false };
    const { data, error: dlError } = await db.storage.from(SIGNATURE_BUCKET).download(row.storage_path);
    if (!data) {
      log.warn({ event: "prescriptions.signature_download_failed", code: errorTag(dlError) });
      return { dataUri: null, unavailable: !isMissingStorageObject(dlError) };
    }
    const bytes = new Uint8Array(await (data as Blob).arrayBuffer());
    return { dataUri: signatureDataUriIfValid(bytes, row.sha256), unavailable: false };
  } catch (err) {
    log.warn({ event: "prescriptions.signature_read_failed", code: errorTag(err) });
    return { dataUri: null, unavailable: true };
  }
}

/** The image as a PNG `data:` URI when its SHA-256 is the recorded one and it passes the full PNG check; else null (the stamp). */
export function signatureDataUriIfValid(bytes: Uint8Array, sha256: string): string | null {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    log.warn({ event: "prescriptions.signature_hash_mismatch", reason: "hash_mismatch" });
    return null;
  }
  if (!verifySignaturePng(bytes).ok) {
    log.warn({ event: "prescriptions.signature_invalid", reason: "png_invalid" });
    return null;
  }
  return `data:image/png;base64,${bytesToBase64(bytes)}`;
}

import "server-only";

import { createHash } from "node:crypto";
import { bytesToBase64 } from "@/features/signatures/png";
import { verifySignaturePng } from "@/features/signatures/png-server";
import { SIGNATURE_BUCKET } from "@/features/signatures/shared";
import { errorTag, log } from "@/lib/log";

/**
 * CLQ-33 (CLQ-32 render): the doctor's signature image for a signed prescription whose frozen `signature_mode` is `image`. The row is the
 * version named by the prescription's frozen `signature_id` (never the doctor's current signature: a later new or removed signature does
 * not change an Rx already signed). It is read with the caller's own session, so the database decides who may: only the doctor
 * themself (plan: "the PDF renderer reads it server-side for the signer only"); for anyone else the read finds nothing and the stamp is
 * printed. The bytes are downloaded from the private bucket and used only when their SHA-256 equals `doctor_signatures.sha256` AND
 * `verifySignaturePng` passes; otherwise null (the stamp). No URL is ever fetched.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export async function loadSignatureDataUri(db: Db, tenantId: string, doctorId: string, signatureId: string): Promise<string | null> {
  try {
    const { data: row, error } = await db
      .from("doctor_signatures")
      .select("storage_path, sha256")
      .eq("id", signatureId)
      .eq("tenant_id", tenantId)
      .eq("user_id", doctorId)
      .maybeSingle();
    if (error) log.warn({ event: "prescriptions.signature_read_failed", code: errorTag(error) });
    if (!row || typeof row.storage_path !== "string" || typeof row.sha256 !== "string") return null;
    const { data, error: dlError } = await db.storage.from(SIGNATURE_BUCKET).download(row.storage_path);
    if (!data) {
      log.warn({ event: "prescriptions.signature_download_failed", code: errorTag(dlError) });
      return null;
    }
    const bytes = new Uint8Array(await (data as Blob).arrayBuffer());
    return signatureDataUriIfValid(bytes, row.sha256);
  } catch (err) {
    log.warn({ event: "prescriptions.signature_read_failed", code: errorTag(err) });
    return null;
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

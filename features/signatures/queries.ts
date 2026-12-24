import "server-only";

import { resolveServiceContext } from "@/lib/auth/context";
import { isSignatureDoctor } from "./eligibility";
import { errorTag, log } from "@/lib/log";
import { bytesToBase64 } from "./png";
import { byteaToBytes, SIGNATURE_BUCKET } from "./shared";

/**
 * CLQ-32: what the profile's "My signature" card shows the signed-in doctor: their active signature (the image itself, read through
 * their own storage policy), a pending image waiting for "Use this signature", and "Print my signature too". Everything is read
 * with the doctor's own session under RLS (only their own rows and objects). `null` for anyone who is not a doctor of the active
 * clinic (CLQ-37: the doctor role, or the owner while the clinic says the owner practises; `isSignatureDoctor`): the card is not shown.
 */
export interface MySignatureState {
  active: { version: number; createdAt: string; source: string; dataUrl: string | null } | null;
  pending: { sha256: string; source: string; dataUrl: string } | null;
  printSignature: boolean;
}

export async function getMySignatureState(): Promise<MySignatureState | null> {
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return null;
  const { ctx } = resolved;
  if (!(await isSignatureDoctor(ctx))) return null;
  const [active, pending, settings] = await Promise.all([
    ctx.db
      .from("doctor_signatures")
      .select("version, storage_path, created_at, source")
      .eq("tenant_id", ctx.tenantId)
      .eq("user_id", ctx.userId)
      .is("retired_at", null)
      .maybeSingle(),
    ctx.db.from("doctor_signature_pending").select("png, sha256, source").eq("tenant_id", ctx.tenantId).eq("user_id", ctx.userId).maybeSingle(),
    ctx.db.from("doctor_signature_settings").select("print_signature").eq("tenant_id", ctx.tenantId).eq("user_id", ctx.userId).maybeSingle(),
  ]);
  for (const r of [active, pending, settings]) {
    if (r.error) log.warn({ event: "signature.state_read_failed", code: errorTag(r.error) });
  }

  let activeImage: string | null = null;
  if (active.data) {
    const { data, error } = await ctx.db.storage.from(SIGNATURE_BUCKET).download(active.data.storage_path);
    if (data) activeImage = `data:image/png;base64,${bytesToBase64(new Uint8Array(await data.arrayBuffer()))}`;
    else log.warn({ event: "signature.image_read_failed", code: errorTag(error) });
  }
  const pendingBytes = pending.data ? byteaToBytes(pending.data.png) : null;

  return {
    active: active.data
      ? { version: active.data.version, createdAt: active.data.created_at, source: active.data.source, dataUrl: activeImage }
      : null,
    pending:
      pending.data && pendingBytes
        ? { sha256: pending.data.sha256, source: pending.data.source, dataUrl: `data:image/png;base64,${bytesToBase64(pendingBytes)}` }
        : null,
    printSignature: settings.data?.print_signature === true,
  };
}

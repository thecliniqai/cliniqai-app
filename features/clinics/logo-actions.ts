"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { resolveServiceContext } from "@/lib/auth/context";
import { errorTag, log } from "@/lib/log";
import { markAction } from "@/lib/observability/db-timing";
import { base64ToBytes } from "@/features/signatures/png";
import { CLINIC_LOGO_BUCKET, LOGO_MAX_BYTES, logoMessage } from "./logo";
import { md5Hex, sha256Hex, verifyLogoBytes } from "./logo-server";

/**
 * CLQ-33 (PO 2026-12-20): Settings → Clinic → Logo. Owner and admin only: both actions resolve the membership from the session with
 * `clinic:manage` in the active, full clinic (the sensitive-action checks: live session, fresh membership and access level) and act on that
 * clinic alone; no action takes a clinic. The image was processed in the browser (trimmed, fitted within 600 × 200, PNG or JPEG); here only
 * the bytes count: the magic bytes, the structure, the size and (PNG) the inflated image data are checked again, the object is uploaded
 * write-once by the caller's own session to `<clinic>/logo-<uuid>.png|jpg` in the private bucket, and `set_clinic_logo` records it after
 * checking the object's size and MD5 against these bytes. Replaced and removed objects are queued for deletion. Both changes are audited
 * by the database (clinic.logo_set, clinic.logo_removed).
 */

const FAILED = "Could not save the logo. Try again.";
const MANAGE_ONLY = "Only the clinic's owner or an admin can change the logo.";

const uploadSchema = z.object({ data: z.string().min(1).max(Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 4) }).strict();

export type LogoActionResult = { ok: true } | { ok: false; message: string };

export async function uploadClinicLogoAction(input: unknown): Promise<LogoActionResult> {
  await markAction("clinic_logo.upload");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "clinic_settings.logo" });
  if (!resolved.ok) return { ok: false, message: resolved.reason === "forbidden" ? MANAGE_ONLY : resolved.error };
  const { ctx } = resolved;
  const parsed = uploadSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: logoMessage("not_image") };
  const bytes = base64ToBytes(parsed.data.data, Math.ceil((LOGO_MAX_BYTES * 4) / 3) + 4);
  const check = bytes ? verifyLogoBytes(bytes) : ({ ok: false, reason: "not_image" } as const);
  if (!bytes || !check.ok) return { ok: false, message: logoMessage(check.ok ? "not_image" : check.reason) };

  const ext = check.kind === "png" ? "png" : "jpg";
  const path = `${ctx.tenantId}/logo-${randomUUID()}.${ext}`;
  const upload = await ctx.db.storage
    .from(CLINIC_LOGO_BUCKET)
    .upload(path, bytes, { contentType: check.kind === "png" ? "image/png" : "image/jpeg", upsert: false });
  if (upload.error) {
    log.warn({ event: "clinics.logo_upload_failed", code: errorTag(upload.error) });
    return { ok: false, message: FAILED };
  }
  const { error } = await ctx.db.rpc("set_clinic_logo", { p_path: path, p_sha256: sha256Hex(bytes), p_md5: md5Hex(bytes) });
  if (error) {
    if (error.message === "CLINIC_MANAGE_ONLY") return { ok: false, message: MANAGE_ONLY };
    log.error({ event: "clinics.logo_set_failed", code: errorTag(error) });
    return { ok: false, message: FAILED };
  }
  revalidatePath("/settings/clinic");
  return { ok: true };
}

export async function removeClinicLogoAction(): Promise<LogoActionResult> {
  await markAction("clinic_logo.remove");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "clinic_settings.logo" });
  if (!resolved.ok) return { ok: false, message: resolved.reason === "forbidden" ? MANAGE_ONLY : resolved.error };
  const { error } = await resolved.ctx.db.rpc("clear_clinic_logo");
  if (error) {
    if (error.message === "CLINIC_MANAGE_ONLY") return { ok: false, message: MANAGE_ONLY };
    log.error({ event: "clinics.logo_clear_failed", code: errorTag(error) });
    return { ok: false, message: "Could not remove the logo. Try again." };
  }
  revalidatePath("/settings/clinic");
  return { ok: true };
}

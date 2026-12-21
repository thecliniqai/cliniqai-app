"use server";

import { revalidatePath } from "next/cache";
import { resolveServiceContext } from "@/lib/auth/context";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import { markAction } from "@/lib/observability/db-timing";
import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-13c 13C-03 (SUB-06, SUB §6.5): the owner's "Download all clinic data" actions on /settings/plan and /billing/locked.
 * Guard: `clinic:manage` in the session's clinic with `billing` access (a locked or archived clinic's owner too); the database
 * then requires the clinic's OWNER (`request_tenant_export`). No id comes from input.
 *
 * - `requestTenantExportAction()`: queues one export (one live export at a time; the size guard of D-8).
 * - `exportDownloadCheckAction()`: the recent-authentication gate of the download route, asked first so the screen can open
 *   the re-auth dialog (`useRecentAuth`) before it navigates; the route checks it again.
 */
export type ExportActionResult =
  | { ok: true }
  | { ok: false; code: "unauthenticated" | "forbidden" | "in_progress" | "too_large" | "not_available" | "recent_auth_required" | "unavailable"; message?: string };

const ACCESS = "billing" as const;

export async function requestTenantExportAction(): Promise<ExportActionResult> {
  await markAction("billing.request_tenant_export_action");
  const resolved = await resolveServiceContext("clinic:manage", ACCESS);
  if (!resolved.ok) return { ok: false, code: resolved.reason === "unauthenticated" ? "unauthenticated" : resolved.reason === "unavailable" ? "unavailable" : "forbidden" };
  const { error } = await (await createClient()).rpc("request_tenant_export");
  if (error) {
    const reason = error.message;
    if (reason === "EXPORT_IN_PROGRESS") return { ok: false, code: "in_progress" };
    if (reason === "EXPORT_TOO_LARGE") return { ok: false, code: "too_large" };
    if (reason === "OWNER_REQUIRED") return { ok: false, code: "forbidden" };
    if (reason === "SUBSCRIPTION_STATE_INVALID") return { ok: false, code: "not_available" };
    log.warn({ event: "billing.export_request.failed", code: errorTag(error), requestId: await getRequestId() });
    return { ok: false, code: "unavailable" };
  }
  revalidatePath("/settings/plan");
  revalidatePath("/billing/locked");
  return { ok: true };
}

export async function exportDownloadCheckAction(): Promise<ExportActionResult> {
  await markAction("billing.export_download_check_action");
  const resolved = await resolveServiceContext("clinic:manage", ACCESS, { sensitive: "dpdp.export" });
  if (!resolved.ok) return { ok: false, code: resolved.reason === "unauthenticated" ? "unauthenticated" : resolved.reason === "unavailable" ? "unavailable" : "forbidden" };
  const recent = await requireRecentAuth("dpdp.export", "most-sensitive");
  if (!recent.ok) {
    if (recent.reason === "RECENT_AUTH_REQUIRED") return { ok: false, code: "recent_auth_required", message: recent.error };
    return { ok: false, code: recent.reason === "UNAUTHENTICATED" ? "unauthenticated" : "unavailable" };
  }
  return { ok: true };
}

/**
 * V2-13c 13C-04 (SUB §6.3 T12, D-11): the owner asks to delete the clinic, typing its name. Most-sensitive recent authentication (the
 * database repeats it, `private.assert_recent_auth`); access ends at once, the provider subscription is queued for cancellation,
 * an export stays available, and the purge becomes eligible after a 7-day cooling-off (a platform admin still approves it).
 */
export async function requestClinicDeletionAction(input: { confirm: string }): Promise<ExportActionResult> {
  await markAction("billing.request_clinic_deletion_action");
  const resolved = await resolveServiceContext("clinic:manage", ACCESS, { sensitive: "dpdp.export" });
  if (!resolved.ok) return { ok: false, code: resolved.reason === "unauthenticated" ? "unauthenticated" : resolved.reason === "unavailable" ? "unavailable" : "forbidden" };
  const recent = await requireRecentAuth("dpdp.export", "most-sensitive");
  if (!recent.ok) {
    if (recent.reason === "RECENT_AUTH_REQUIRED") return { ok: false, code: "recent_auth_required", message: recent.error };
    return { ok: false, code: recent.reason === "UNAUTHENTICATED" ? "unauthenticated" : "unavailable" };
  }
  const confirm = typeof input?.confirm === "string" ? input.confirm.slice(0, 200) : "";
  const { error } = await (await createClient()).rpc("request_clinic_deletion", { p_confirm: confirm });
  if (error) {
    if (error.message === "OWNER_REQUIRED") return { ok: false, code: "forbidden" };
    if (error.message === "DELETION_CONFIRMATION_MISMATCH") return { ok: false, code: "not_available", message: "The clinic name does not match." };
    if (error.message === "SUBSCRIPTION_STATE_INVALID") return { ok: false, code: "not_available", message: "Deletion was already requested." };
    log.warn({ event: "billing.clinic_deletion.failed", code: errorTag(error), requestId: await getRequestId() });
    return { ok: false, code: "unavailable" };
  }
  revalidatePath("/settings/plan");
  return { ok: true };
}

/** 13C-06a (iso H-3): the owner withdraws the deletion request during the 7-day cooling-off (never once it is in a purge batch). */
export async function cancelClinicDeletionAction(): Promise<ExportActionResult> {
  await markAction("billing.cancel_clinic_deletion_action");
  const resolved = await resolveServiceContext("clinic:manage", ACCESS);
  if (!resolved.ok) return { ok: false, code: resolved.reason === "unauthenticated" ? "unauthenticated" : resolved.reason === "unavailable" ? "unavailable" : "forbidden" };
  const { error } = await (await createClient()).rpc("cancel_clinic_deletion");
  if (error) {
    if (error.message === "OWNER_REQUIRED") return { ok: false, code: "forbidden" };
    if (error.message === "SUBSCRIPTION_STATE_INVALID") return { ok: false, code: "not_available", message: "The deletion can no longer be withdrawn." };
    log.warn({ event: "billing.clinic_deletion_cancel.failed", code: errorTag(error), requestId: await getRequestId() });
    return { ok: false, code: "unavailable" };
  }
  revalidatePath("/settings/plan");
  revalidatePath("/billing/locked");
  return { ok: true };
}

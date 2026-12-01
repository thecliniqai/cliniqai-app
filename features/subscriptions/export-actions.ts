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

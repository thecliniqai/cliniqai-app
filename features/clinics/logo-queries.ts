import "server-only";

import { resolveServiceContext } from "@/lib/auth/context";
import { errorTag, log } from "@/lib/log";
import { loadClinicLogoDataUri } from "./logo-server";

/**
 * CLQ-33: what Settings → Clinic → Logo shows: the clinic's current logo (read with the caller's own session from the private bucket and
 * checked like a prescription reads it), or none. `null` for anyone who may not change it (not clinic:manage in the active, full clinic):
 * the card is not shown.
 */
export interface ClinicLogoState {
  dataUrl: string | null;
}

export async function getClinicLogoState(): Promise<ClinicLogoState | null> {
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) return null;
  const { ctx } = resolved;
  const { data, error } = await ctx.db.from("tenants").select("logo_path, logo_sha256").eq("id", ctx.tenantId).maybeSingle();
  if (error) log.warn({ event: "clinics.logo_state_failed", code: errorTag(error) });
  const row = data as { logo_path: string | null; logo_sha256: string | null } | null;
  return { dataUrl: row?.logo_path ? await loadClinicLogoDataUri(ctx.db, ctx.tenantId, row.logo_path, row.logo_sha256) : null };
}

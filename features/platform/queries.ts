import "server-only";

import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-13c 13C-01 (SUB §9.3, D-2): the portal's reads. Each calls a caller-bound `public.platform_*` entry (SECURITY INVOKER) under
 * the admin's own session; the `platform.*` definer behind it applies the actor rule (admin row + aal2) and returns a closed
 * column list: clinic metadata, subscription dates, owner contact, counts. Never a clinical column, never an export bundle.
 */

export const TENANT_STATUSES = ["incomplete", "trialing", "active", "past_due", "expired", "archived", "purged"] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

export interface TenantListRow {
  tenantId: string;
  clinicName: string;
  createdAt: string;
  status: TenantStatus | null;
  planCode: string | null;
  trialEnd: string | null;
  currentPeriodEnd: string | null;
  accessEndsAt: string | null;
  graceUntil: string | null;
  cancelAtPeriodEnd: boolean;
  expiredAt: string | null;
  archiveAt: string | null;
  archivedAt: string | null;
  purgeAt: string | null;
  purgedAt: string | null;
  compUntil: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  memberCount: number;
  patientCount: number;
}

export interface TenantListFilter {
  status?: TenantStatus;
  q?: string;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function parseTenantListRow(raw: unknown): TenantListRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.tenant_id !== "string" || typeof r.clinic_name !== "string") return null;
  const status = str(r.status);
  return {
    tenantId: r.tenant_id,
    clinicName: r.clinic_name,
    createdAt: str(r.created_at) ?? "",
    status: status && (TENANT_STATUSES as readonly string[]).includes(status) ? (status as TenantStatus) : null,
    planCode: str(r.plan_code),
    trialEnd: str(r.trial_end),
    currentPeriodEnd: str(r.current_period_end),
    accessEndsAt: str(r.access_ends_at),
    graceUntil: str(r.grace_until),
    cancelAtPeriodEnd: r.cancel_at_period_end === true,
    expiredAt: str(r.expired_at),
    archiveAt: str(r.archive_at),
    archivedAt: str(r.archived_at),
    purgeAt: str(r.purge_at),
    purgedAt: str(r.purged_at),
    compUntil: str(r.comp_until),
    ownerName: str(r.owner_name),
    ownerEmail: str(r.owner_email),
    memberCount: num(r.member_count),
    patientCount: num(r.patient_count),
  };
}

/** The closed filter the RPC accepts: a known status and up to 100 characters of the clinic name. */
export function normaliseTenantFilter(input: { status?: string | string[]; q?: string | string[] }): TenantListFilter {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const status = one(input.status);
  const q = one(input.q)?.trim().slice(0, 100);
  return {
    ...(status && (TENANT_STATUSES as readonly string[]).includes(status) ? { status: status as TenantStatus } : {}),
    ...(q ? { q } : {}),
  };
}

export async function listTenants(filter: TenantListFilter): Promise<TenantListRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_tenant_list", { p_filter: { ...filter } });
  if (error) {
    log.warn({ event: "platform.tenant_list.failed", code: errorTag(error), requestId: await getRequestId() });
    throw new Error("The clinic list could not be loaded.");
  }
  return ((data ?? []) as unknown[]).map(parseTenantListRow).filter((r): r is TenantListRow => r !== null);
}

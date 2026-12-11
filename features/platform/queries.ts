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

// ---------------------------------------------------------------------------------------------------------------------
// V2-13c 13C-02 (SUB §9.3; D-2, D-13): tenant detail, Plans & prices, ops panels. Same rules as the list: a caller-bound
// `public.platform_*` entry under the admin's session, a typed parser over the closed jsonb, a fixed error (logged with its
// event name and error tag only).
// ---------------------------------------------------------------------------------------------------------------------

const bool = (v: unknown): boolean => v === true;
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function failed(event: `${string}.${string}`, error: unknown, message: string): Promise<never> {
  log.warn({ event, code: errorTag(error), requestId: await getRequestId() });
  throw new Error(message);
}

export interface TenantSubscriptionDetail {
  status: TenantStatus | null;
  planCode: string | null;
  chargeAmountPaise: number | null;
  trialStart: string | null;
  trialEnd: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  accessEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
  graceUntil: string | null;
  expiredAt: string | null;
  archiveAt: string | null;
  purgeAt: string | null;
  compUntil: string | null;
  provider: string | null;
  providerStatus: string | null;
  providerSyncedAt: string | null;
  hasProviderSubscription: boolean;
  mandateMethod: string | null;
  mandateDisplay: string | null;
  mandateRevokedAt: string | null;
  accessLevel: string | null;
}

export interface TenantMember {
  userId: string;
  name: string | null;
  role: string;
  status: string;
}

export interface TenantOverride {
  key: string;
  enabled: boolean;
  limitValue: number | null;
  expiresAt: string | null;
  reason: string | null;
}

export interface TenantDetail {
  tenant: { id: string; name: string; createdAt: string };
  subscription: TenantSubscriptionDetail | null;
  owner: { name: string | null; email: string | null } | null;
  members: TenantMember[];
  counts: { members: number; patients: number; visits: number; storageObjects: number; storageBytes: number };
  events: Array<{ type: string; fromStatus: string | null; toStatus: string | null; actorType: string | null; reason: string | null; occurredAt: string }>;
  payments: Array<{ id: string; amountPaise: number; status: string; method: string | null; capturedAt: string | null; refundedPaise: number; createdAt: string }>;
  invoices: Array<{ id: string; number: string | null; docType: string | null; issuedAt: string | null; totalPaise: number }>;
  overrides: TenantOverride[];
  webhookEvents: Array<{ eventType: string; receivedAt: string; processedAt: string | null; failed: boolean }>;
}

function parseSubscription(raw: unknown): TenantSubscriptionDetail | null {
  const r = rec(raw);
  if (!r) return null;
  const status = str(r.status);
  return {
    status: status && (TENANT_STATUSES as readonly string[]).includes(status) ? (status as TenantStatus) : null,
    planCode: str(r.plan_code),
    chargeAmountPaise: numOrNull(r.charge_amount_paise),
    trialStart: str(r.trial_start),
    trialEnd: str(r.trial_end),
    currentPeriodStart: str(r.current_period_start),
    currentPeriodEnd: str(r.current_period_end),
    accessEndsAt: str(r.access_ends_at),
    cancelAtPeriodEnd: bool(r.cancel_at_period_end),
    graceUntil: str(r.grace_until),
    expiredAt: str(r.expired_at),
    archiveAt: str(r.archive_at),
    purgeAt: str(r.purge_at),
    compUntil: str(r.comp_until),
    provider: str(r.provider),
    providerStatus: str(r.provider_status),
    providerSyncedAt: str(r.provider_synced_at),
    hasProviderSubscription: bool(r.has_provider_subscription),
    mandateMethod: str(r.mandate_method),
    mandateDisplay: str(r.mandate_display),
    mandateRevokedAt: str(r.mandate_revoked_at),
    accessLevel: str(r.access_level),
  };
}

export function parseTenantDetail(raw: unknown): TenantDetail | null {
  const r = rec(raw);
  const t = rec(r?.tenant);
  if (!r || !t || typeof t.id !== "string" || typeof t.name !== "string") return null;
  const owner = rec(r.owner);
  const counts = rec(r.counts) ?? {};
  return {
    tenant: { id: t.id, name: t.name, createdAt: str(t.created_at) ?? "" },
    subscription: parseSubscription(r.subscription),
    owner: owner ? { name: str(owner.name), email: str(owner.email) } : null,
    members: arr(r.members).flatMap((m) => {
      const x = rec(m);
      return x && typeof x.user_id === "string" ? [{ userId: x.user_id, name: str(x.name), role: str(x.role) ?? "", status: str(x.status) ?? "" }] : [];
    }),
    counts: {
      members: num(counts.members),
      patients: num(counts.patients),
      visits: num(counts.visits),
      storageObjects: num(counts.storage_objects),
      storageBytes: num(counts.storage_bytes),
    },
    events: arr(r.events).flatMap((e) => {
      const x = rec(e);
      return x && typeof x.type === "string"
        ? [{ type: x.type, fromStatus: str(x.from_status), toStatus: str(x.to_status), actorType: str(x.actor_type), reason: str(x.reason), occurredAt: str(x.occurred_at) ?? "" }]
        : [];
    }),
    payments: arr(r.payments).flatMap((p) => {
      const x = rec(p);
      return x && typeof x.id === "string"
        ? [{ id: x.id, amountPaise: num(x.amount_paise), status: str(x.status) ?? "", method: str(x.method), capturedAt: str(x.captured_at), refundedPaise: num(x.refunded_paise), createdAt: str(x.created_at) ?? "" }]
        : [];
    }),
    invoices: arr(r.invoices).flatMap((i) => {
      const x = rec(i);
      return x && typeof x.id === "string" ? [{ id: x.id, number: str(x.number), docType: str(x.doc_type), issuedAt: str(x.issued_at), totalPaise: num(x.total_paise) }] : [];
    }),
    overrides: arr(r.overrides).flatMap((o) => {
      const x = rec(o);
      return x && typeof x.key === "string"
        ? [{ key: x.key, enabled: bool(x.enabled), limitValue: numOrNull(x.limit_value), expiresAt: str(x.expires_at), reason: str(x.reason) }]
        : [];
    }),
    // The provider's error text is not shown (it may echo payload values): a failed flag only.
    webhookEvents: arr(r.webhook_events).flatMap((w) => {
      const x = rec(w);
      return x && typeof x.event_type === "string"
        ? [{ eventType: x.event_type, receivedAt: str(x.received_at) ?? "", processedAt: str(x.processed_at), failed: str(x.last_error) !== null }]
        : [];
    }),
  };
}

/** One clinic's detail (audited `tenant.detail`), or null when the id is not a clinic. */
export async function tenantDetail(tenantId: string): Promise<TenantDetail | null> {
  if (!UUID.test(tenantId)) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_tenant_detail", { p_tenant: tenantId });
  if (error) {
    if (error.code === "P0002") return null;
    return failed("platform.tenant_detail.failed", error, "The clinic could not be loaded.");
  }
  return parseTenantDetail(data);
}

/** CLQ-16: one clinic's appointment reminders this calendar month (clinic zone): counts only. */
export interface ReminderUsage {
  month: string;
  sent: number;
  monthlyLimit: number;
  credits: number;
  limit: number;
}

const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** The clinic's reminder figures (`platform.reminder_usage`), or null when they cannot be read (the section then says so). */
export async function reminderUsage(tenantId: string): Promise<ReminderUsage | null> {
  if (!UUID.test(tenantId)) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_reminder_usage", { p_tenant: tenantId });
  if (error) {
    log.warn({ event: "platform.reminder_usage.failed", code: errorTag(error), requestId: await getRequestId() });
    return null;
  }
  const d = (data ?? {}) as Record<string, unknown>;
  const sent = int(d.sent);
  const monthlyLimit = int(d.monthly_limit);
  const credits = int(d.credits);
  const limit = int(d.limit);
  const month = typeof d.month === "string" && /^\d{4}-\d{2}-01$/.test(d.month) ? d.month : null;
  if (sent === null || monthlyLimit === null || credits === null || limit === null || month === null) return null;
  return { month, sent, monthlyLimit, credits, limit };
}

export interface CataloguePrice {
  id: string;
  billingModel: string;
  baseAmountPaise: number;
  taxRateBp: number;
  chargeAmountPaise: number;
  interval: string;
  intervalCount: number;
  hasProviderPlan: boolean;
  activeFrom: string;
  activeUntil: string | null;
}

export const PLAN_VISIBILITIES = ["public", "coming_soon", "hidden"] as const;
export type PlanVisibility = (typeof PLAN_VISIBILITIES)[number];

export interface CataloguePlan {
  code: string;
  name: string;
  kind: string;
  category: string;
  status: string;
  purchasable: boolean;
  visibility: PlanVisibility;
  trialDays: number | null;
  firstChargeGraceDays: number;
  renewalGraceDays: number;
  prices: CataloguePrice[];
  entitlements: Array<{ key: string; enabled: boolean; limitValue: number | null }>;
}

export interface PlatformSettingsView {
  lockWindowDays: number;
  purgeAfterDays: number;
  pendingChargeBufferHours: number;
  publicSignupOpen: boolean;
  supplierGstin: string | null;
  supplierState: string | null;
  supplierLegalName: string | null;
  sac: string | null;
}

export interface EntitlementKey {
  key: string;
  kind: "boolean" | "limit";
}

export interface PlansCatalogue {
  plans: CataloguePlan[];
  settings: PlatformSettingsView | null;
  entitlementKeys: EntitlementKey[];
}

function parsePrice(raw: unknown): CataloguePrice[] {
  const y = rec(raw);
  if (!y || typeof y.id !== "string") return [];
  return [
    {
      id: y.id,
      billingModel: str(y.billing_model) ?? "",
      baseAmountPaise: num(y.base_amount_paise),
      taxRateBp: num(y.tax_rate_bp),
      chargeAmountPaise: num(y.charge_amount_paise),
      interval: str(y.interval) ?? "",
      intervalCount: num(y.interval_count),
      hasProviderPlan: bool(y.has_provider_plan),
      activeFrom: str(y.active_from) ?? "",
      activeUntil: str(y.active_until),
    },
  ];
}

export function parsePlansCatalogue(raw: unknown): PlansCatalogue {
  const r = rec(raw) ?? {};
  const s = rec(r.settings);
  return {
    plans: arr(r.plans).flatMap((p) => {
      const x = rec(p);
      if (!x || typeof x.code !== "string") return [];
      const visibility = str(x.visibility);
      return [
        {
          code: x.code,
          name: str(x.name) ?? x.code,
          kind: str(x.kind) ?? "",
          category: str(x.category) ?? "",
          status: str(x.status) ?? "",
          purchasable: bool(x.purchasable),
          visibility: visibility && (PLAN_VISIBILITIES as readonly string[]).includes(visibility) ? (visibility as PlanVisibility) : "hidden",
          trialDays: numOrNull(x.trial_days),
          firstChargeGraceDays: num(x.first_charge_grace_days),
          renewalGraceDays: num(x.renewal_grace_days),
          prices: arr(x.prices).flatMap(parsePrice),
          entitlements: arr(x.entitlements).flatMap((e) => {
            const y = rec(e);
            return y && typeof y.key === "string" ? [{ key: y.key, enabled: bool(y.enabled), limitValue: numOrNull(y.limit_value) }] : [];
          }),
        },
      ];
    }),
    settings: s
      ? {
          lockWindowDays: num(s.lock_window_days),
          purgeAfterDays: num(s.purge_after_days),
          pendingChargeBufferHours: num(s.pending_charge_buffer_hours),
          publicSignupOpen: bool(s.public_signup_open),
          supplierGstin: str(s.supplier_gstin),
          supplierState: str(s.supplier_state),
          supplierLegalName: str(s.supplier_legal_name),
          sac: str(s.sac),
        }
      : null,
    entitlementKeys: arr(r.entitlement_keys).flatMap((k) => {
      const y = rec(k);
      return y && typeof y.key === "string" ? [{ key: y.key, kind: y.kind === "limit" ? ("limit" as const) : ("boolean" as const) }] : [];
    }),
  };
}

export async function plansCatalogue(): Promise<PlansCatalogue> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_plans_catalogue");
  if (error) return failed("platform.plans_catalogue.failed", error, "Plans and prices could not be loaded.");
  return parsePlansCatalogue(data);
}

export interface DeadLetterRow {
  jobId: string;
  kind: string;
  attempts: number;
  lastErrorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export async function deadLetters(): Promise<DeadLetterRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_dead_letters");
  if (error) return failed("platform.dead_letters.failed", error, "Dead letters could not be loaded.");
  return arr(data).flatMap((d) => {
    const x = rec(d);
    return x && typeof x.job_id === "string" && typeof x.kind === "string"
      ? [{ jobId: x.job_id, kind: x.kind, attempts: num(x.attempts), lastErrorCode: str(x.last_error_code) || null, createdAt: str(x.created_at) ?? "", finishedAt: str(x.finished_at) }]
      : [];
  });
}

export interface RumRow {
  environment: string;
  screen: string;
  metric: string;
  device: string;
  samples: number;
  p50: number | null;
  p75: number | null;
  p95: number | null;
}

export async function rumReport(days: number): Promise<RumRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_rum_report", { p_days: days });
  if (error) return failed("platform.rum_report.failed", error, "The performance report could not be loaded.");
  return arr(data).flatMap((d) => {
    const x = rec(d);
    return x
      ? [
          {
            environment: str(x.environment) ?? "",
            screen: str(x.screen) ?? "",
            metric: str(x.metric) ?? "",
            device: str(x.device) ?? "",
            samples: num(x.samples),
            p50: numOrNull(x.p50),
            p75: numOrNull(x.p75),
            p95: numOrNull(x.p95),
          },
        ]
      : [];
  });
}

export interface AlertRow {
  alertId: string;
  rule: string;
  severity: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

export async function openAlerts(): Promise<AlertRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_open_alerts");
  if (error) return failed("platform.open_alerts.failed", error, "Open alerts could not be loaded.");
  return arr(data).flatMap((d) => {
    const x = rec(d);
    return x && typeof x.alert_id === "string"
      ? [{ alertId: x.alert_id, rule: str(x.rule) ?? "", severity: str(x.severity) ?? "", count: num(x.alert_count), firstSeen: str(x.first_seen) ?? "", lastSeen: str(x.last_seen) ?? "" }]
      : [];
  });
}

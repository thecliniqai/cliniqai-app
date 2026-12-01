"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import { markAction } from "@/lib/observability/db-timing";
import { mapDbError, type DbErrorLike } from "@/lib/db/errors";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { MAX_MONEY_PAISE } from "@/lib/money/parse";
import { DEFAULT_CLINIC_TZ as PLATFORM_TZ, isYmd, zonedDateTimeToUtcIso } from "@/lib/datetime";
import { en } from "@/messages/en";
import { deleteMemberTotpFactors } from "@/features/platform/system";
import { parseWhoami, portalReady } from "./guard";

/**
 * V2-13c 13C-02 (SUB §9.3, SUB-09; D-2, D-13, D-14; T-13C-01, T-13C-06): the portal's writes. Guard kind `platform`
 * (tests/security/guard-manifest.ts): each action marks itself, reads the caller from the cookie session, then asks
 * `platform.whoami()`: anyone who is not an active platform admin with an aal2 session and two verified factors (D-3) is refused
 * before any other call. Then ONE caller-bound `public.platform_*` RPC under the admin's own JWT (no service role): its
 * `platform.*` definer applies the actor rule again (admin row + aal2), validates, writes, and records the audit row with
 * before/after in the same transaction. The only ids taken from input are the TARGET clinic / member / job / plan the RPC
 * itself authorises; the actor is never input.
 *
 * D-14 alone adds a service-role step: `resetMemberMfaAction` calls the audited RPC FIRST (it refuses a platform admin and a
 * user with no clinic membership, and answers the factor ids), then features/platform/system deletes exactly those factors
 * through the Auth admin API (proposed ADR-0005 A6).
 *
 * Results carry a fixed message (messages/en.ts `platform.errors`), never driver text.
 */
export type PlatformActionCode = "unauthenticated" | "forbidden" | "invalid_input" | "not_found" | "refused" | "unavailable";
export type PlatformActionResult<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; code: PlatformActionCode; reason?: string; message: string };

type Failure = Extract<PlatformActionResult, { ok: false }>;
const E = en.platform.errors;
const REASON_MESSAGES: Readonly<Record<string, string>> = E.reasons;

function fail(code: PlatformActionCode, reason?: string): Failure {
  const message = (reason !== undefined ? REASON_MESSAGES[reason] : undefined) ?? E[code];
  return { ok: false, code, ...(reason ? { reason } : {}), message };
}

/** The caller as a portal-ready platform admin (aal2, two factors), or a refusal. */
async function requireAdmin(): Promise<Failure | null> {
  try {
    await getSessionClaims();
  } catch (err) {
    return err instanceof UnauthenticatedError ? fail("unauthenticated") : fail("unavailable");
  }
  const { data, error } = await (await createClient()).rpc("platform_whoami");
  if (error) {
    log.warn({ event: "platform.action.whoami_failed", code: errorTag(error), requestId: await getRequestId() });
    return fail("unavailable");
  }
  const who = parseWhoami(data);
  if (!who || !portalReady(who)) return fail("forbidden");
  return null;
}

/** A refused / failed RPC as a fixed-text result (the raised reason picks the text; the log carries the event and error tag). */
async function rpcFailure(event: `${string}.${string}`, error: DbErrorLike): Promise<Failure> {
  const mapped = mapDbError(error);
  if (mapped.code === "INTERNAL") {
    log.warn({ event, code: errorTag(error), requestId: await getRequestId() });
  }
  switch (mapped.code) {
    case "VALIDATION_FAILED":
      return fail("invalid_input", mapped.reason);
    case "FORBIDDEN":
      return fail("forbidden", mapped.reason === "MFA_RESET_REFUSED" ? mapped.reason : undefined);
    case "NOT_FOUND":
      return fail("not_found", mapped.reason);
    case "CONFLICT":
    case "PRECONDITION_FAILED":
      return fail("refused", mapped.reason);
    default:
      return fail("unavailable");
  }
}

// The generated RPC types mark every argument non-null; these RPCs take SQL NULL for "none" (clear the comp, no limit, no expiry,
// no provider plan, start now).
const nullable = <T>(v: T | null): T => v as T;

const uuid = z.string().uuid();
const reason = z.string().trim().min(1).max(500);
const planCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const entitlementKey = z.string().regex(/^[a-z*][a-z0-9_.*]{0,99}$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const limit = z.number().int().min(0).max(1_000_000_000);

/** A calendar day in IST as its last second (the portal's dates are IST, SUB §10.3). */
const endOfIstDay = (day: string): string | null => (isYmd(day) ? zonedDateTimeToUtcIso(day, "23:59:59", PLATFORM_TZ) : null);

const tenantPage = (id: string) => `/platform/tenants/${id}`;

// -- Tenant detail actions ---------------------------------------------------------------------------------------------

const extendTrialInput = z.object({ targetTenantId: uuid, days: z.number().int().min(1).max(90), reason });

export async function extendTrialAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.extend_trial_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = extendTrialInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, days, reason: why } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_extend_trial", { p_tenant: targetTenantId, p_days: days, p_reason: why });
  if (error) return rpcFailure("platform.extend_trial.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const setCompInput = z.object({ targetTenantId: uuid, until: isoDate.nullable(), reason });

export async function setCompAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_comp_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = setCompInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, until, reason: why } = parsed.data;
  const untilIso = until === null ? null : endOfIstDay(until);
  if (until !== null && untilIso === null) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_set_comp", { p_tenant: targetTenantId, p_until: nullable(untilIso), p_reason: why });
  if (error) return rpcFailure("platform.set_comp.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const grantOverrideInput = z.object({
  targetTenantId: uuid,
  key: entitlementKey,
  enabled: z.boolean(),
  limit: limit.nullable(),
  expiresOn: isoDate.nullable(),
  reason,
});

export async function grantOverrideAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.grant_override_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = grantOverrideInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, key, enabled, limit: max, expiresOn, reason: why } = parsed.data;
  const expiresAt = expiresOn === null ? null : endOfIstDay(expiresOn);
  if (expiresOn !== null && expiresAt === null) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_grant_override", {
    p_tenant: targetTenantId,
    p_key: key,
    p_enabled: enabled,
    p_limit: nullable(max),
    p_expires_at: nullable(expiresAt),
    p_reason: why,
  });
  if (error) return rpcFailure("platform.grant_override.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const revokeOverrideInput = z.object({ targetTenantId: uuid, key: entitlementKey, reason });

export async function revokeOverrideAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.revoke_override_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = revokeOverrideInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, key, reason: why } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_revoke_override", { p_tenant: targetTenantId, p_key: key, p_reason: why });
  if (error) return rpcFailure("platform.revoke_override.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const requestReconcileInput = z.object({ targetTenantId: uuid, reason });

export async function requestReconcileAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.request_reconcile_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = requestReconcileInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, reason: why } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_request_reconcile", { p_tenant: targetTenantId, p_reason: why });
  if (error) return rpcFailure("platform.request_reconcile.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const resetMemberMfaInput = z.object({ targetTenantId: uuid, targetUserId: uuid, reason });

/**
 * D-14: the RPC records the reset (audit row) and answers the member's TOTP factor ids; then the Auth admin API deletes exactly
 * those. The tenant id only names the page to refresh (the RPC resolves the member's clinic itself).
 */
export async function resetMemberMfaAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.reset_member_mfa_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = resetMemberMfaInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, targetUserId, reason: why } = parsed.data;
  const { data, error } = await (await createClient()).rpc("platform_reset_member_mfa_record", { p_user: targetUserId, p_reason: why });
  if (error) return rpcFailure("platform.reset_member_mfa.failed", error);
  const factorIds = (Array.isArray(data) ? data : []).filter((id): id is string => typeof id === "string" && uuid.safeParse(id).success);
  if (factorIds.length === 0) return fail("refused", "MFA_NOT_ENROLLED");
  const deleted = await deleteMemberTotpFactors(targetUserId, factorIds);
  if (!deleted.ok) return fail("unavailable");
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

// -- Plans & prices ----------------------------------------------------------------------------------------------------

const createPlanPriceInput = z.object({
  planCode,
  basePaise: z.number().int().min(1).max(MAX_MONEY_PAISE),
  taxRateBp: z.number().int().min(0).max(10_000),
  providerPlanId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,100}$/)
    .nullable(),
  // IST wall-clock "YYYY-MM-DDTHH:mm" from the form, or null for "now".
  activeFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
    .nullable(),
});

export async function createPlanPriceAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.create_plan_price_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = createPlanPriceInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { planCode: code, basePaise, taxRateBp, providerPlanId, activeFrom } = parsed.data;
  let activeFromIso: string | null = null;
  if (activeFrom !== null) {
    const ymd = activeFrom.slice(0, 10);
    const hhmm = activeFrom.slice(11);
    if (!isYmd(ymd)) return fail("invalid_input");
    try {
      activeFromIso = zonedDateTimeToUtcIso(ymd, hhmm, PLATFORM_TZ);
    } catch {
      return fail("invalid_input");
    }
  }
  const { error } = await (await createClient()).rpc("platform_create_plan_price", {
    p_plan_code: code,
    p_base_amount_paise: basePaise,
    p_tax_rate_bp: taxRateBp,
    p_provider_plan_id: nullable(providerPlanId),
    p_active_from: nullable(activeFromIso),
  });
  if (error) return rpcFailure("platform.create_plan_price.failed", error);
  revalidatePath("/platform/plans");
  return { ok: true };
}

const setProductAvailabilityInput = z.object({
  planCode,
  purchasable: z.boolean(),
  visibility: z.enum(["public", "coming_soon", "hidden"]),
});

export async function setProductAvailabilityAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_product_availability_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = setProductAvailabilityInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { planCode: code, purchasable, visibility } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_set_product_availability", {
    p_plan_code: code,
    p_purchasable: purchasable,
    p_visibility: visibility,
  });
  if (error) return rpcFailure("platform.set_product_availability.failed", error);
  revalidatePath("/platform/plans");
  return { ok: true };
}

const setPlanTermsInput = z.object({
  planCode,
  trialDays: z.number().int().min(0).max(90).nullable(),
  firstChargeGraceDays: z.number().int().min(0).max(30).nullable(),
  renewalGraceDays: z.number().int().min(0).max(30).nullable(),
  reason,
});

export async function setPlanTermsAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_plan_terms_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = setPlanTermsInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const p = parsed.data;
  if (p.trialDays === null && p.firstChargeGraceDays === null && p.renewalGraceDays === null) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_set_plan_terms", {
    p_plan_code: p.planCode,
    p_trial_days: nullable(p.trialDays),
    p_first_charge_grace_days: nullable(p.firstChargeGraceDays),
    p_renewal_grace_days: nullable(p.renewalGraceDays),
    p_reason: p.reason,
  });
  if (error) return rpcFailure("platform.set_plan_terms.failed", error);
  revalidatePath("/platform/plans");
  return { ok: true };
}

const setPlanEntitlementInput = z.object({ planCode, key: entitlementKey, enabled: z.boolean(), limit: limit.nullable(), reason });

export async function setPlanEntitlementAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_plan_entitlement_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = setPlanEntitlementInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const p = parsed.data;
  const { error } = await (await createClient()).rpc("platform_set_plan_entitlement", {
    p_plan_code: p.planCode,
    p_key: p.key,
    p_enabled: p.enabled,
    p_limit: nullable(p.limit),
    p_reason: p.reason,
  });
  if (error) return rpcFailure("platform.set_plan_entitlement.failed", error);
  revalidatePath("/platform/plans");
  return { ok: true };
}

const days = z.number().int().min(0).max(9999);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const settingsPatch = z
  .strictObject({
    lock_window_days: days.optional(),
    purge_after_days: days.optional(),
    pending_charge_buffer_hours: days.optional(),
    public_signup_open: z.boolean().optional(),
    supplier_gstin: optionalText(15),
    supplier_state: optionalText(2),
    supplier_legal_name: optionalText(200),
    sac: z.string().trim().regex(/^\d{4,8}$/).optional(),
  })
  .refine((p) => Object.keys(p).length > 0);

export async function updateSettingsAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.update_settings_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = z.object({ patch: settingsPatch, reason }).safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  // An emptied text field clears the setting (NULL), as the RPC expects.
  const patch = Object.fromEntries(Object.entries(parsed.data.patch).map(([k, v]) => [k, v === "" ? null : v]));
  const { error } = await (await createClient()).rpc("platform_update_settings", { p_patch: patch, p_reason: parsed.data.reason });
  if (error) return rpcFailure("platform.update_settings.failed", error);
  revalidatePath("/platform/plans");
  return { ok: true };
}

// -- Ops ---------------------------------------------------------------------------------------------------------------

const replayInput = z.object({ targetJobId: uuid, reason });

export async function replayDeadLetterAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.replay_dead_letter_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = replayInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_replay_dead_letter", { p_job: parsed.data.targetJobId, p_reason: parsed.data.reason });
  if (error) return rpcFailure("platform.replay_dead_letter.failed", error);
  revalidatePath("/platform/ops");
  return { ok: true };
}

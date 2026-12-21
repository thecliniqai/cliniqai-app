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
import { enforce } from "@/lib/rate-limit/limit";
import { recordAuthEvent } from "@/features/auth/security";
import { authErrorCodeOf, isRateLimitCode } from "@/features/auth/errors";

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
      return fail("forbidden", mapped.reason === "MFA_RESET_REFUSED" || mapped.reason === "RECENT_AUTH_REQUIRED" ? mapped.reason : undefined);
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

// CLQ-16 (PO 2026-12-11): the clinic's appointment-reminder limit. platform.set_reminder_limit / platform.add_reminder_credits apply the
// actor rule again, need the reason and audit before/after; the sending rule (private.message_governance) reads the result.
const setReminderLimitInput = z.object({ targetTenantId: uuid, limit: z.number().int().min(1).max(100_000), reason });

export async function setReminderLimitAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_reminder_limit_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = setReminderLimitInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, limit: max, reason: why } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_set_reminder_limit", { p_tenant: targetTenantId, p_limit: max, p_reason: why });
  if (error) return rpcFailure("platform.set_reminder_limit.failed", error);
  revalidatePath(tenantPage(targetTenantId));
  return { ok: true };
}

const addReminderCreditsInput = z.object({ targetTenantId: uuid, extra: z.number().int().min(1).max(10_000), reason });

export async function addReminderCreditsAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.add_reminder_credits_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = addReminderCreditsInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { targetTenantId, extra, reason: why } = parsed.data;
  const { error } = await (await createClient()).rpc("platform_add_reminder_credits", { p_tenant: targetTenantId, p_extra: extra, p_reason: why });
  if (error) return rpcFailure("platform.add_reminder_credits.failed", error);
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

// -- 13C-05 Coupons and Refund (SUB-COUPON-06; SUB §14.3, §14.7) ---------------------------------------------------------

const couponPage = (id: string) => `/platform/coupons/${id}`;
const couponName = z.string().trim().min(2).max(60);

const createCouponInput = z.object({
  name: couponName,
  purpose: z.enum(["marketing", "uat", "goodwill", "partner"]),
  kind: z.enum(["percent", "amount", "free_cycles", "trial_extension", "uat"]),
  percentBp: z.number().int().min(1).max(9900).optional(),
  amountOffPaise: z.number().int().min(1).max(MAX_MONEY_PAISE).optional(),
  freeCycles: z.number().int().min(1).max(12).optional(),
  trialExtraDays: z.number().int().min(1).max(90).optional(),
  freeUntil: isoDate.optional(),
  validTo: isoDate,
  maxRedemptions: z.number().int().min(1).max(100_000).optional(),
});

/** A campaign (13b-ii platform.create_coupon); percent/amount ones start paused until their provider offers are registered. */
export async function createCouponAction(input: unknown): Promise<PlatformActionResult<{ couponId: string }>> {
  await markAction("platform.create_coupon_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = createCouponInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const v = parsed.data;
  const validTo = endOfIstDay(v.validTo);
  const freeUntil = v.freeUntil ? endOfIstDay(v.freeUntil) : null;
  if (!validTo || (v.kind === "uat" && !freeUntil)) return fail("invalid_input");
  const spec: Record<string, unknown> = {
    name: v.name,
    purpose: v.purpose,
    kind: v.kind,
    valid_to: validTo,
    ...(v.percentBp !== undefined ? { percent_bp: v.percentBp, duration: "once" } : {}),
    ...(v.amountOffPaise !== undefined ? { amount_off_paise: v.amountOffPaise, duration: "once" } : {}),
    ...(v.freeCycles !== undefined ? { free_cycles: v.freeCycles } : {}),
    ...(v.trialExtraDays !== undefined ? { trial_extra_days: v.trialExtraDays } : {}),
    ...(freeUntil ? { free_until: freeUntil } : {}),
    ...(v.maxRedemptions !== undefined ? { max_redemptions: v.maxRedemptions } : {}),
  };
  const { data, error } = await (await createClient()).rpc("platform_create_coupon", { p_spec: spec as never });
  if (error) return rpcFailure("platform.create_coupon.failed", error);
  const couponId = String((data as { coupon_id?: unknown } | null)?.coupon_id ?? "");
  revalidatePath("/platform/coupons");
  return { ok: true, couponId };
}

const generateCodesInput = z.object({
  couponId: uuid,
  count: z.number().int().min(1).max(500),
  prefix: z.string().trim().regex(/^[A-Z0-9]{0,8}$/).optional(),
  singleUse: z.boolean(),
  assignedEmails: z.array(z.string().trim().toLowerCase().email().max(254)).max(500).optional(),
});

/** Generates codes; they are answered ONCE here (the browser offers the CSV) and never listed again by any read. */
export async function generateCodesAction(input: unknown): Promise<PlatformActionResult<{ codes: string[] }>> {
  await markAction("platform.generate_codes_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = generateCodesInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const v = parsed.data;
  const emails = v.assignedEmails && v.assignedEmails.length > 0 ? v.assignedEmails : null;
  if (emails && emails.length !== v.count) return fail("invalid_input");
  const { data, error } = await (await createClient()).rpc("platform_generate_codes", {
    p_coupon: v.couponId,
    p_count: v.count,
    p_prefix: nullable(v.prefix || null),
    p_single_use: v.singleUse,
    p_assigned_emails: nullable(emails),
  });
  if (error) return rpcFailure("platform.generate_codes.failed", error);
  const codes = ((data as { codes?: unknown } | null)?.codes ?? []) as unknown[];
  revalidatePath(couponPage(v.couponId));
  return { ok: true, codes: codes.filter((c): c is string => typeof c === "string") };
}

const couponStatusInput = z.object({ couponId: uuid, status: z.enum(["active", "paused", "archived"]), reason });

export async function setCouponStatusAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.set_coupon_status_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = couponStatusInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_set_coupon_status", {
    p_coupon: parsed.data.couponId,
    p_status: parsed.data.status,
    p_reason: parsed.data.reason,
  });
  if (error) return rpcFailure("platform.set_coupon_status.failed", error);
  revalidatePath(couponPage(parsed.data.couponId));
  revalidatePath("/platform/coupons");
  return { ok: true };
}

const offerInput = z.object({
  couponId: uuid,
  planPriceId: uuid,
  supplyType: z.enum(["intra", "inter"]),
  providerOfferId: z.string().trim().regex(/^[A-Za-z0-9_]{1,64}$/),
  offerAmountPaise: z.number().int().min(0).max(MAX_MONEY_PAISE),
  redemptionType: z.enum(["single_use", "limited_cycles", "forever"]),
  cycles: z.number().int().min(1).max(120).optional(),
});

/** Registers the provider offer for one supply type (13b-ii checks the price, the amounts and one offer per supply type). */
export async function registerProviderOfferAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.register_provider_offer_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = offerInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const v = parsed.data;
  const { error } = await (await createClient()).rpc("platform_register_provider_offer", {
    p_coupon: v.couponId,
    p_plan_price: v.planPriceId,
    p_supply_type: v.supplyType,
    p_provider_offer_id: v.providerOfferId,
    p_offer_amount_paise: v.offerAmountPaise,
    p_redemption_type: v.redemptionType,
    p_cycles: nullable(v.cycles ?? null),
  });
  if (error) return rpcFailure("platform.register_provider_offer.failed", error);
  revalidatePath(couponPage(v.couponId));
  return { ok: true };
}

const revokeRedemptionInput = z.object({ couponId: uuid, redemptionId: uuid, reason });

export async function revokeRedemptionAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.revoke_redemption_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = revokeRedemptionInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_revoke_redemption", { p_redemption: parsed.data.redemptionId, p_reason: parsed.data.reason });
  if (error) return rpcFailure("platform.revoke_redemption.failed", error);
  revalidatePath(couponPage(parsed.data.couponId));
  return { ok: true };
}

const applyCouponInput = z.object({ targetTenantId: uuid, code: z.string().trim().min(3).max(40), reason });

/** "Apply code to clinic": the 13B-06 RPC reserves the code and creates the owner's re-confirm task (no charge changes here). */
export async function applyCouponToTenantAction(input: unknown): Promise<PlatformActionResult> {
  await markAction("platform.apply_coupon_to_tenant_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = applyCouponInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const v = parsed.data;
  const { error } = await (await createClient()).rpc("platform_apply_coupon_to_tenant", { p_tenant: v.targetTenantId, p_code: v.code, p_reason: v.reason });
  if (error) return rpcFailure("platform.apply_coupon.failed", error);
  revalidatePath(tenantPage(v.targetTenantId));
  return { ok: true };
}

const refundInput = z.object({
  targetTenantId: uuid,
  paymentId: uuid,
  amountPaise: z.number().int().min(1).max(MAX_MONEY_PAISE),
  speed: z.enum(["normal", "optimum"]),
  reasonCode: z.enum(["uat_tester", "double_debit", "goodwill", "other"]),
  reason,
  totpCode: z.string().trim().regex(/^\d{6}$/),
  requestId: uuid,
});

/**
 * SUB §14.7 Refund (13b-ii platform.refund_payment behind 000195's request id). The admin proves themselves again with a code from
 * their authenticator on every refund (a fresh TOTP step-up on this session; the D-11 reauth limits per session and per user apply;
 * `auth.reauthenticated` on success, a warning event on failure); the database repeats the rule (000195: a ui caller needs a recent
 * TOTP amr, private.assert_recent_auth), so a direct PostgREST call without the step-up is refused. A repeat of the same request id
 * answers the first result; the payment must belong to the page's clinic. The refund job and the credit note follow 13b-ii.
 */
export async function refundPaymentAction(input: unknown): Promise<PlatformActionResult<{ refundId: string; replayed: boolean }>> {
  await markAction("platform.refund_payment_action");
  const refused = await requireAdmin();
  if (refused) return refused;
  const parsed = refundInput.safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const v = parsed.data;
  const db = await createClient();
  const userId = (await getSessionClaims()).userId;
  for (const policy of ["auth.reauth.session", "auth.reauth.user"] as const) {
    if (!(await enforce(db, policy)).ok) return fail("refused", "RATE_LIMITED");
  }
  const { data: list, error: listError } = await db.auth.mfa.listFactors();
  if (listError) return fail("unavailable");
  const verified = list?.totp?.filter((f) => f.status === "verified") ?? [];
  let stepUp: unknown = verified.length === 0 ? new Error("no factor") : null;
  for (const factor of verified) {
    ({ error: stepUp } = await db.auth.mfa.challengeAndVerify({ factorId: factor.id, code: v.totpCode }));
    if (!stepUp) break;
  }
  if (stepUp) {
    log.warn({ event: "platform.refund.step_up_failed", requestId: await getRequestId() });
    return isRateLimitCode(authErrorCodeOf(stepUp)) ? fail("refused", "RATE_LIMITED") : fail("forbidden", "TOTP_CODE_INVALID");
  }
  await recordAuthEvent("auth.reauthenticated", { userId, method: "totp", aal: "aal2" });
  const { data, error } = await db.rpc("platform_refund_payment_once", {
    p_tenant: v.targetTenantId,
    p_payment: v.paymentId,
    p_amount_paise: v.amountPaise,
    p_speed: v.speed,
    p_reason_code: v.reasonCode,
    p_reason: v.reason,
    p_request: v.requestId,
  });
  if (error) return rpcFailure("platform.refund_payment.failed", error);
  const out = (data ?? {}) as { refund_id?: unknown; replayed?: unknown };
  revalidatePath(tenantPage(v.targetTenantId));
  return { ok: true, refundId: String(out.refund_id ?? ""), replayed: out.replayed === true };
}

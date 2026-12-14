import "server-only";

import { getSystemDb } from "@/lib/supabase/system";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import { errorTag, log, logWord } from "@/lib/log";

/**
 * The owner billing actions' service-role entries (V2-13b 13B-02; D-4, ADR-0005 `features/*\/system.ts` allow-list). Callers are
 * the server actions in ./commands.ts and the status route, AFTER they authenticated the session and resolved the clinic from it;
 * the tenant passed here is always that session clinic, never caller input.
 *
 * Provider truth only (SUB §10.1): `syncCheckout` fetches the subscription (and its latest payment) from the provider and hands the
 * snapshot to `billing_sync_apply_system`, which resolves the clinic from the STORED provider_subscription_id. No client-supplied
 * state is applied anywhere.
 */

const db = () => getSystemDb("billing.owner_checkout");

export interface CheckoutPrice {
  id: string;
  providerPlanId: string | null;
  chargePaise: number;
}

/** The purchasable Standard price (the one `my_billing_overview` shows), with its provider plan id. */
export async function checkoutPrice(priceId: string): Promise<CheckoutPrice | null> {
  const { data, error } = await db()
    .from("plan_prices")
    .select("id, provider_plan_id, charge_amount_paise")
    .eq("id", priceId)
    .maybeSingle<{ id: string; provider_plan_id: string | null; charge_amount_paise: number | null }>();
  if (error || !data) return null;
  return { id: data.id, providerPlanId: data.provider_plan_id, chargePaise: Number(data.charge_amount_paise ?? 0) };
}

/** The provider subscription stored on the clinic (or null). */
export async function storedSubscriptionId(tenantId: string): Promise<string | null> {
  const { data, error } = await db()
    .from("tenant_subscriptions")
    .select("provider_subscription_id")
    .eq("tenant_id", tenantId)
    .maybeSingle<{ provider_subscription_id: string | null }>();
  if (error || !data) return null;
  return data.provider_subscription_id;
}

export type BeginCheckoutOutcome = { ok: true } | { ok: false; reason: "in_progress" | "not_incomplete" | "price" | "coupon" | "failed" };

export async function beginCheckout(
  tenantId: string,
  providerSubscriptionId: string,
  priceId: string,
  allowUnlinkedPrice: boolean,
  /** 13B-08b (ADV-1): the reservation this Start took (only that one is linked), or null. */
  redemptionId: string | null = null,
): Promise<BeginCheckoutOutcome> {
  const { error } = await db().rpc("billing_begin_checkout_system", {
    p_tenant: tenantId,
    p_provider_subscription_id: providerSubscriptionId,
    p_plan_price_id: priceId,
    p_allow_unlinked_price: allowUnlinkedPrice,
    p_now: billingNow().toISOString(),
    p_redemption: (redemptionId ?? null) as never,
  });
  if (!error) return { ok: true };
  const message = error.message ?? "";
  if (message.includes("CHECKOUT_IN_PROGRESS")) return { ok: false, reason: "in_progress" };
  if (message.includes("NOT_INCOMPLETE")) return { ok: false, reason: "not_incomplete" };
  if (message.includes("PRICE_NOT_PURCHASABLE")) return { ok: false, reason: "price" };
  if (message.includes("COUPON_RESERVATION_INVALID")) return { ok: false, reason: "coupon" };
  log.warn({ event: "billing.checkout.begin_failed", code: errorTag(error) });
  return { ok: false, reason: "failed" };
}

export type SyncOutcome = "applied" | "noop" | "stale" | "unknown_subscription" | "refused" | "replaced" | "failed";

/** Fetch the clinic's stored provider subscription and apply it (T1 on an authenticated mandate). */
export async function syncCheckout(tenantId: string): Promise<SyncOutcome> {
  const subscriptionId = await storedSubscriptionId(tenantId);
  if (!subscriptionId) return "unknown_subscription";
  try {
    const now = billingNow();
    const snapshot = await fetchProviderSnapshot(getBillingProvider(), subscriptionId, now);
    const { data, error } = await db().rpc("billing_sync_apply_system", {
      p_snapshot: snapshot as never,
      p_event_id: null as never,
      p_now: now.toISOString(),
    });
    if (error) {
      log.warn({ event: "billing.checkout.sync_failed", code: errorTag(error) });
      return "failed";
    }
    const outcome = (data as { outcome?: string } | null)?.outcome;
    log.info({ event: "billing.checkout.synced", reason: logWord(outcome ?? "none") });
    return (["applied", "noop", "stale", "unknown_subscription", "refused", "replaced"] as const).find((o) => o === outcome) ?? "failed";
  } catch (error) {
    log.warn({ event: "billing.checkout.sync_failed", code: errorTag(error) });
    return "failed";
  }
}

export type OwnerCommandResult = { ok: true; data: Record<string, unknown> } | { ok: false; reason: string };

/**
 * 13B-05: the owner commands (cancel, begin/complete a replacement subscription) for the session's clinic (`tenantId` comes from the
 * caller's resolved session context, never from input). Refusals come back by their fixed P0001 reason.
 */
export async function ownerCommand(
  action:
    | "cancel"
    | "begin_replacement"
    | "complete_replacement"
    | "pending"
    | "replacement_terms"
    | "claim_replacement"
    | "release_claim"
    | "status_check",
  tenantId: string,
  actorId: string,
  args: Record<string, unknown> = {},
): Promise<OwnerCommandResult> {
  const { data, error } = await db().rpc("billing_owner_command_system", {
    p_action: action,
    p_tenant: tenantId,
    p_actor: actorId,
    p_args: args as never,
    p_now: billingNow().toISOString(),
  });
  if (error) {
    const reason = /([A-Z][A-Z_]{3,40})/.exec(error.message ?? "")?.[1] ?? "FAILED";
    if (reason === "FAILED") log.warn({ event: "billing.owner_command_failed", code: errorTag(error) });
    return { ok: false, reason };
  }
  return { ok: true, data: (data ?? {}) as Record<string, unknown> };
}

/**
 * CLQ-23 "Check payment status" (SUB §6.3 T4/T8, late success): provider truth for the session's clinic, never client state.
 * 1. a PENDING replacement subscription (the owner paid, but the checkout handler never reached the server) is fetched and, when the
 *    provider has it authenticated or charged, completed (`billing_sync_apply_system` → sync_apply → complete_replacement; the
 *    database cross-checks notes.tenant_id and the stored pending id);
 * 2. the stored subscription is fetched and applied (a late retry that succeeded: T4, or T8 after the lock), and its latest payment
 *    recorded (the GST invoice), as the billing.sync job would.
 * Answers the replaced subscription to cancel at the provider (the cancel is also queued for billing.housekeeping).
 */
export async function refreshFromProvider(
  tenantId: string,
  pendingSubscriptionId: string | null,
): Promise<{ outcome: SyncOutcome | "none"; replaced: { oldSubscriptionId: string; atCycleEnd: boolean } | null }> {
  const now = billingNow();
  let replaced: { oldSubscriptionId: string; atCycleEnd: boolean } | null = null;
  try {
    if (pendingSubscriptionId) {
      const pending = await fetchProviderSnapshot(getBillingProvider(), pendingSubscriptionId, now);
      if (pending.status === "authenticated" || pending.status === "active") {
        const { data, error } = await db().rpc("billing_sync_apply_system", {
          p_snapshot: pending as never,
          p_event_id: null as never,
          p_now: now.toISOString(),
        });
        if (error) log.warn({ event: "billing.status_check.pending_failed", code: errorTag(error) });
        const d = (data ?? {}) as { outcome?: string; old_subscription_id?: string | null; old_at_cycle_end?: boolean };
        if (d.outcome === "replaced" && typeof d.old_subscription_id === "string" && d.old_subscription_id !== pendingSubscriptionId) {
          replaced = { oldSubscriptionId: d.old_subscription_id, atCycleEnd: d.old_at_cycle_end === true };
        }
      }
    }
    const subscriptionId = await storedSubscriptionId(tenantId);
    if (!subscriptionId) return { outcome: "unknown_subscription", replaced };
    const snapshot = await fetchProviderSnapshot(getBillingProvider(), subscriptionId, now);
    const { data, error } = await db().rpc("billing_sync_apply_system", {
      p_snapshot: snapshot as never,
      p_event_id: null as never,
      p_now: now.toISOString(),
    });
    if (error) {
      log.warn({ event: "billing.status_check.sync_failed", code: errorTag(error) });
      return { outcome: "failed", replaced };
    }
    const recorded = await db().rpc("billing_record_payment_system", { p_snapshot: snapshot as never, p_now: now.toISOString() });
    if (recorded.error) log.warn({ event: "billing.status_check.payment_record_failed", code: errorTag(recorded.error) });
    const outcome = (data as { outcome?: string } | null)?.outcome;
    log.info({ event: "billing.status_check.synced", reason: logWord(outcome ?? "none") });
    return {
      outcome: (["applied", "noop", "stale", "unknown_subscription", "refused", "replaced"] as const).find((o) => o === outcome) ?? "failed",
      replaced,
    };
  } catch (error) {
    log.warn({ event: "billing.status_check.failed", code: errorTag(error) });
    return { outcome: "failed", replaced };
  }
}

/** Marks a queued provider cancel done (13B-08a; the cancel happened at the provider). */
export async function cancelQueueDone(subscriptionId: string): Promise<void> {
  const { error } = await db().rpc("billing_cancel_queue_system", { p_action: "done", p_sub: subscriptionId, p_now: billingNow().toISOString() });
  if (error) log.warn({ event: "billing.cancel_queue_done_failed", code: errorTag(error) });
}

/** The provider snapshot of a subscription id (the pending replacement), fetched now. */
export async function fetchSnapshot(subscriptionId: string) {
  return fetchProviderSnapshot(getBillingProvider(), subscriptionId, billingNow());
}

// --- 13B-06: coupons (SUB §14.5) ---------------------------------------------------------------------------------------------------

/** What the database decided for a code: the status and, when usable, the terms (no code, no coupon or code id). */
export interface CouponTerms {
  status: "ok" | "reserved" | "none" | "invalid" | "already_used" | "signup_closed" | "limited" | "in_progress";
  redemptionId?: string;
  name?: string;
  kind?: "percent" | "amount" | "free_cycles" | "trial_extension" | "uat";
  duration?: "once" | "repeating" | "forever";
  startAt?: string;
  fundedUntil?: string | null;
  offerId?: string | null;
  firstAmountPaise?: number;
  chargePaise?: number;
  taxablePaise?: number;
  cyclesTotal?: number | null;
  freeCycles?: number | null;
  trialExtraDays?: number | null;
  freeUntil?: string | null;
}

const COUPON_STATUSES = ["ok", "reserved", "none", "invalid", "already_used", "signup_closed", "limited", "in_progress"] as const;

export function parseCouponTerms(raw: unknown): CouponTerms {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const status = (COUPON_STATUSES as readonly string[]).includes(String(r.status)) ? (r.status as CouponTerms["status"]) : "invalid";
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
  const out: CouponTerms = {
    status,
    fundedUntil: str(r.funded_until),
    offerId: str(r.offer_id),
    cyclesTotal: num(r.cycles_total),
    freeCycles: num(r.free_cycles),
    trialExtraDays: num(r.trial_extra_days),
    freeUntil: str(r.free_until),
  };
  if (str(r.redemption_id)) out.redemptionId = str(r.redemption_id)!;
  if (str(r.name)) out.name = str(r.name)!;
  if (str(r.kind)) out.kind = r.kind as CouponTerms["kind"];
  if (str(r.duration)) out.duration = r.duration as CouponTerms["duration"];
  if (str(r.start_at)) out.startAt = str(r.start_at)!;
  if (num(r.first_amount) !== null) out.firstAmountPaise = num(r.first_amount)!;
  if (num(r.charge_paise) !== null) out.chargePaise = num(r.charge_paise)!;
  if (num(r.taxable) !== null) out.taxablePaise = num(r.taxable)!;
  return out;
}

async function couponCall(action: "preview" | "reserve" | "release", tenantId: string, ownerId: string, args: Record<string, unknown>) {
  const { data, error } = await db().rpc("billing_coupon_system", {
    p_action: action,
    p_tenant: tenantId,
    p_owner: ownerId,
    p_args: args as never,
    p_now: billingNow().toISOString(),
  });
  if (error) {
    log.warn({ event: "billing.coupon_call_failed", reason: logWord(action), code: errorTag(error) });
    return null;
  }
  return data as unknown;
}

/** The preview of a code for the session's onboarding clinic (no reservation; spends the clinic's daily budget). */
export async function couponPreview(tenantId: string, ownerId: string, code: string): Promise<CouponTerms> {
  const data = await couponCall("preview", tenantId, ownerId, { code });
  return data === null ? { status: "invalid" } : parseCouponTerms(data);
}

/** Reserves `code` (or returns the admin-attached reservation when `code` is null) for the clinic's checkout. */
export async function couponReserve(tenantId: string, ownerId: string, code: string | null): Promise<CouponTerms | null> {
  const data = await couponCall("reserve", tenantId, ownerId, code === null ? {} : { code });
  return data === null ? null : parseCouponTerms(data);
}

/** Releases a reservation whose checkout did not start. */
export async function couponRelease(tenantId: string, ownerId: string, redemptionId: string): Promise<void> {
  await couponCall("release", tenantId, ownerId, { redemption_id: redemptionId });
}

/** The first-charge instant and offer of a replacement subscription (resume / change method carry the coupon; re-confirm applies it). */
export async function replacementTerms(
  tenantId: string,
  actorId: string,
  mode: "resume" | "change_method" | "repurchase" | "reconfirm",
): Promise<{ allowed: boolean; startAt: string | null; offerId: string | null }> {
  const res = await ownerCommand("replacement_terms", tenantId, actorId, { mode });
  if (!res.ok) return { allowed: false, startAt: null, offerId: null };
  const d = res.data;
  return {
    allowed: d.allowed !== false,
    startAt: typeof d.start_at === "string" ? d.start_at : null,
    offerId: typeof d.offer_id === "string" ? d.offer_id : null,
  };
}

/**
 * V2-13c 13C-03 (SUB §6.5, D-7): a 15-minute signed URL for one export part. Called only by app/api/billing/export/[id] AFTER the
 * session, recent authentication and `tenant_export_download` (owner of the export's clinic, ready, unexpired, a listed part,
 * audited) answered the object path; the bucket has no client policy, so only the service role can sign. The URL is returned to
 * the route for its 302 and never stored or logged. Null when Storage could not sign.
 */
export const EXPORT_URL_SECONDS = 15 * 60;

export async function signExportPart(objectPath: string): Promise<string | null> {
  const { data, error } = await getSystemDb("billing.export_sign")
    .storage.from("tenant-exports")
    .createSignedUrl(objectPath, EXPORT_URL_SECONDS, { download: true });
  if (error || !data?.signedUrl) {
    log.warn({ event: "billing.export_sign.failed", code: errorTag(error) });
    return null;
  }
  return data.signedUrl;
}

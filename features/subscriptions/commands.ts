"use server";

import { hasRole } from "@/lib/permissions";
import { resolveServiceContext } from "@/lib/auth/context";
import { forgetSessionContext } from "@/lib/auth/tenant";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import { headers } from "next/headers";
import { clientIp, enforce } from "@/lib/rate-limit/limit";
import { getBillingProvider } from "@/lib/billing";
import { billingNow } from "@/lib/billing/clock";
import { trialFirstChargeAt } from "@/lib/billing/anchor";
import { COUPON_CODE_INPUT, describeCoupon } from "./coupon-copy";
import { BillingProviderError, PROVIDER_ID_PATTERN } from "@/lib/billing/provider";
import { serverEnv } from "@/lib/env-server";
import { errorTag, log } from "@/lib/log";
import { markAction } from "@/lib/observability/db-timing";
import { en } from "@/messages/en";
import { readBillingOverview } from "./queries";
import { billingProfileSchema, verifyCheckoutSchema } from "./schemas";
import {
  beginCheckout,
  checkoutPrice,
  fetchSnapshot,
  cancelQueueDone,
  couponPreview,
  couponRelease,
  couponReserve,
  ownerCommand,
  refreshFromProvider,
  replacementTerms,
  type CouponTerms,
  storedSubscriptionId,
  syncCheckout,
} from "@/features/subscriptions/system";

/**
 * Owner onboarding and checkout server actions (V2-13b 13B-02; SUB §5.1, §5.4; AUTH §3.1; D-4, D-10, D-18, D-19).
 *
 * Every action authenticates from the session cookie, resolves the clinic from the session (never from input) and checks the role:
 * the billing profile is owner/admin (`clinic:manage`), checkout and its confirmation are the owner's (DR7). They run while the clinic
 * is `incomplete` (access `billing`). Provider truth (D-4): the browser never sends a status; the checkout result is only a trigger
 * for a server-side signature check and a provider fetch.
 */

type Msg = { ok: false; message: string; code?: "recent_auth_required" };
const t = () => en.subscription.checkout;

export type SaveProfileResult = { ok: true; version: number } | Msg;

export async function saveBillingProfileAction(input: unknown): Promise<SaveProfileResult> {
  await markAction("subscriptions.save_billing_profile");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return { ok: false, message: resolved.error };
  const parsed = billingProfileSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? t().profile_invalid };
  const p = parsed.data;
  const { data, error } = await resolved.ctx.db.rpc("save_billing_profile", {
    p_tenant_id: resolved.ctx.tenantId,
    p_legal_name: p.legalName,
    p_gstin: p.gstin ?? (null as never),
    p_state_code: p.stateCode,
    p_address: p.address ?? (null as never),
    p_billing_email: p.billingEmail ?? (null as never),
    p_whatsapp_billing_opt_in: p.whatsappBillingOptIn,
    p_plans_branches: p.plansBranches,
    p_expected_version: p.expectedVersion ?? (null as never),
  });
  if (error) {
    const message = error.message ?? "";
    if (message.includes("ROW_CHANGED")) return { ok: false, message: t().profile_changed };
    if (message.includes("INPUT_INVALID")) return { ok: false, message: t().profile_invalid };
    log.warn({ event: "subscriptions.profile_save_failed", code: errorTag(error) });
    return { ok: false, message: t().failed };
  }
  return { ok: true, version: Number((data as { version?: number } | null)?.version ?? 1) };
}

export type StartCheckoutResult =
  | { ok: true; state: "checkout"; provider: "razorpay" | "fake"; keyId: string | null; subscriptionId: string; trial: boolean }
  | { ok: true; state: "pending" | "started" | "signup_closed" | "profile_required" }
  | Msg;

const c = () => en.subscription.coupon;

/** The typed code, or null when none was given; `false` when it is not code-shaped (refused before any data access). */
function codeOf(input: unknown): string | null | false {
  const raw = (input as { code?: unknown } | null)?.code;
  if (raw === undefined || raw === null || raw === "") return null;
  return typeof raw === "string" && COUPON_CODE_INPUT.test(raw.trim()) ? raw.trim() : false;
}

/** SUB §14.5 step 2: 5 code checks per 15 minutes per user and per address (the clinic's 20 per day is spent in the database). */
async function couponBudget(db: Parameters<typeof enforce>[0]): Promise<boolean> {
  const user = await enforce(db, "coupon.user");
  if (!user.ok) return false;
  const ip = await enforce(db, "coupon.ip", clientIp(await headers()));
  return ip.ok;
}

export type ValidateCouponResult = { ok: true; description: string; firstDebitAt: string; firstAmountPaise: number } | Msg;

/**
 * The code-entry preview (SUB §14.5 step 2): owner of the onboarding clinic, rate-limited, server-side only. Every refusal is the
 * same "This code can't be used" except "You have already used this offer", shown only to the owner who used it. Nothing is reserved.
 */
export async function validateCouponAction(input: unknown): Promise<ValidateCouponResult> {
  await markAction("subscriptions.validate_coupon");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return { ok: false, message: resolved.error };
  const { ctx } = resolved;
  if (!hasRole(ctx.roles, "owner")) return { ok: false, message: t().owner_only };
  const code = codeOf(input);
  if (!code) return { ok: false, message: c().invalid };
  if (!(await couponBudget(ctx.db))) return { ok: false, message: c().invalid };
  const terms = await couponPreview(ctx.tenantId, ctx.userId, code);
  if (terms.status === "already_used") return { ok: false, message: c().already_used };
  if (terms.status !== "ok" || !terms.kind || !terms.startAt || terms.firstAmountPaise === undefined) return { ok: false, message: c().invalid };
  return {
    ok: true,
    description: describeCoupon({ ...terms, kind: terms.kind, startAt: terms.startAt, firstAmountPaise: terms.firstAmountPaise }),
    firstDebitAt: terms.startAt,
    firstAmountPaise: terms.firstAmountPaise,
  };
}

export async function startTrialCheckoutAction(input?: unknown): Promise<StartCheckoutResult> {
  await markAction("subscriptions.start_trial_checkout");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return { ok: false, message: resolved.error };
  const { ctx } = resolved;
  if (!hasRole(ctx.roles, "owner")) return { ok: false, message: t().owner_only };
  const code = codeOf(input);
  if (code === false) return { ok: false, message: c().invalid };

  const overview = await readBillingOverview(ctx.db);
  if (!overview) return { ok: false, message: t().failed };
  if (overview.status !== "incomplete") return { ok: true, state: "started" };
  if (!overview.profile) return { ok: true, state: "profile_required" };
  if (overview.checkoutPending) {
    // SUB §5.4: never a second subscription while a created one exists; the stored one may already be authorised.
    const synced = await syncCheckout(ctx.tenantId);
    if (synced === "applied") return { ok: true, state: "started" };
    // 13B-08a (iso #5): still `created` at the provider: the owner may reopen checkout on the SAME subscription.
    const stored = await storedSubscriptionId(ctx.tenantId);
    if (stored) {
      try {
        const sub = await getBillingProvider().fetchSubscription(stored);
        if (sub.status === "created") {
          const fakeProvider = serverEnv().BILLING_PROVIDER === "fake";
          return {
            ok: true,
            state: "checkout",
            provider: fakeProvider ? "fake" : "razorpay",
            keyId: fakeProvider ? null : (serverEnv().RAZORPAY_KEY_ID ?? null),
            subscriptionId: stored,
            trial: overview.trialEligible,
          };
        }
      } catch {
        // fall through to "confirming"
      }
    }
    return { ok: true, state: "pending" };
  }
  if (!overview.price) return { ok: false, message: t().unavailable };
  // 13B-06 (SUB §14.5 step 3): the typed code (rate-limited like the preview) or an admin-attached one is reserved under the coupon
  // and code row locks before the provider subscription exists; its terms (shifted start, offer) come from the database.
  if (code && !(await couponBudget(ctx.db))) return { ok: false, message: c().invalid };
  const terms: CouponTerms | null = await couponReserve(ctx.tenantId, ctx.userId, code);
  if (terms === null) return { ok: false, message: t().failed };
  if (terms.status === "already_used") return { ok: false, message: c().already_used };
  // 13B-08b (ADV-1): another Start of this clinic has a checkout open: confirm that one, reserve nothing.
  if (terms.status === "in_progress") return { ok: true, state: "pending" };
  // D-10: no code-less debit before the GSTIN exists and signup is opened; a valid `uat` code passes (it debits nothing before
  // free_until; the database refuses any other code with signup_closed).
  if (terms.status === "signup_closed" || (!overview.signupOpen && terms.status !== "reserved")) return { ok: true, state: "signup_closed" };
  if (terms.status !== "reserved" && terms.status !== "none") return { ok: false, message: c().invalid };
  const reserved = terms.status === "reserved" ? terms : null;
  const release = async () => {
    if (reserved?.redemptionId) await couponRelease(ctx.tenantId, ctx.userId, reserved.redemptionId);
  };

  const env = serverEnv();
  const price = await checkoutPrice(overview.price.id);
  const fake = env.BILLING_PROVIDER === "fake";
  // D-18: a plan is never bought without its provider plan (the Fake accepts a placeholder in the local tiers only).
  const planId = price?.providerPlanId ?? (fake ? "plan_fake_standard" : null);
  if (!price || !planId || !PROVIDER_ID_PATTERN.test(planId)) {
    await release();
    return { ok: false, message: t().unavailable };
  }

  const now = billingNow();
  const couponStart = reserved?.startAt ? new Date(reserved.startAt) : null;
  const startAt =
    couponStart && couponStart.getTime() > now.getTime() + 60_000
      ? couponStart
      : overview.trialEligible
        ? trialFirstChargeAt(now, overview.price.trialDays)
        : undefined;
  let subscriptionId: string;
  try {
    const provider = getBillingProvider();
    const created = await provider.createSubscription({
      planId,
      ...(startAt ? { startAt: Math.floor(startAt.getTime() / 1000) } : {}),
      totalCount: 120,
      customerNotify: false,
      notes: { tenant_id: ctx.tenantId, subject: "base", ...(reserved?.redemptionId ? { redemption_id: reserved.redemptionId } : {}) },
      ...(reserved?.offerId ? { offerId: reserved.offerId } : {}),
    });
    subscriptionId = created.id;
  } catch (error) {
    log.warn({ event: "subscriptions.checkout_create_failed", code: error instanceof BillingProviderError ? error.code : errorTag(error) });
    await release();
    return { ok: false, message: t().unavailable };
  }

  const begun = await beginCheckout(ctx.tenantId, subscriptionId, price.id, fake && !price.providerPlanId, reserved?.redemptionId ?? null);
  if (!begun.ok) {
    // Never leave an orphan subscription at the provider: cancel the one just created (best effort; housekeeping retries).
    try {
      await getBillingProvider().cancelSubscription(subscriptionId, { atCycleEnd: false });
    } catch (error) {
      log.warn({ event: "subscriptions.checkout_orphan_cancel_failed", code: errorTag(error) });
    }
    // 13B-08b (ADV-1): only this Start's own unlinked reservation is released (the database refuses a linked one); never on
    // in_progress, where the other request's checkout owns the clinic's coupon.
    if (begun.reason !== "in_progress") await release();
    if (begun.reason === "in_progress") return { ok: true, state: "pending" };
    if (begun.reason === "not_incomplete") return { ok: true, state: "started" };
    if (begun.reason === "coupon") return { ok: false, message: c().invalid };
    return { ok: false, message: t().unavailable };
  }

  return {
    ok: true,
    state: "checkout",
    provider: fake ? "fake" : "razorpay",
    keyId: fake ? null : (env.RAZORPAY_KEY_ID ?? null),
    subscriptionId,
    trial: Boolean(startAt),
  };
}

/** CLQ-14 (L-2): `code: "unauthenticated"` when the request carried no session, so the page branches on a code, not on the text. */
export type ConfirmCheckoutResult = { ok: true; status: string } | Msg | { ok: false; message: string; code: "unauthenticated" };

const refusedCheckout = (resolved: { error: string; reason: string }): ConfirmCheckoutResult =>
  resolved.reason === "unauthenticated" ? { ok: false, code: "unauthenticated", message: resolved.error } : { ok: false, message: resolved.error };

/**
 * The checkout modal's `handler` result (SUB §5.1 step 4): the server checks the signature over `payment_id|subscription_id` with the
 * key secret, that the subscription is the one stored on THIS clinic, then fetches it from the provider and applies it (T1).
 */
export async function verifyCheckoutAction(input: unknown): Promise<ConfirmCheckoutResult> {
  await markAction("subscriptions.verify_checkout");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return refusedCheckout(resolved);
  const { ctx } = resolved;
  if (!hasRole(ctx.roles, "owner")) return { ok: false, message: t().owner_only };
  const parsed = verifyCheckoutSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: t().verify_failed };

  const stored = await storedSubscriptionId(ctx.tenantId);
  if (!stored || stored !== parsed.data.subscriptionId) return { ok: false, message: t().verify_failed };
  let valid = false;
  try {
    valid = getBillingProvider().verifyCheckoutSignature({
      paymentId: parsed.data.paymentId,
      subscriptionId: parsed.data.subscriptionId,
      signature: parsed.data.signature,
    });
  } catch {
    valid = false;
  }
  if (!valid) {
    log.warn({ event: "subscriptions.checkout_signature_invalid" });
    return { ok: false, message: t().verify_failed };
  }
  await syncCheckout(ctx.tenantId);
  const overview = await readBillingOverview(ctx.db);
  return { ok: true, status: overview?.status ?? "incomplete" };
}

// --- 13B-05: the owner's billing after checkout (SUB §5.3, §8.2; AUTH §4.6 recent auth) -------------------------------------------

export type OwnerBillingResult = { ok: true; message: string } | Msg;

const ownerOnly = async (sensitive: "billing.subscription.cancel" | "billing.mandate.change") => {
  const resolved = await resolveServiceContext("clinic:manage", "billing", { sensitive });
  if (!resolved.ok) return { ok: false as const, message: resolved.error };
  if (!hasRole(resolved.ctx.roles, "owner")) return { ok: false as const, message: t().owner_only };
  const recent = await requireRecentAuth(sensitive, "sensitive");
  if (!recent.ok) {
    return recent.reason === "RECENT_AUTH_REQUIRED"
      ? { ok: false as const, code: "recent_auth_required" as const, message: recent.error }
      : { ok: false as const, message: recent.error };
  }
  return { ok: true as const, ctx: resolved.ctx };
};

/**
 * Cancel (SUB §5.3, §6.3): in the trial the provider subscription is cancelled at once (Razorpay refuses cycle-end cancels before
 * the first cycle) and access continues to trial_end exactly; in a paid period it is cancelled at cycle end and access continues to
 * the period end. The provider is told first; the clinic's flags follow (`owner_cancel`, version-checked).
 */
export async function cancelSubscriptionAction(input: unknown): Promise<OwnerBillingResult> {
  await markAction("subscriptions.cancel_subscription");
  const guard = await ownerOnly("billing.subscription.cancel");
  if (!guard.ok) return guard;
  const { ctx } = guard;
  const expectedVersion = Number((input as { expectedVersion?: unknown } | null)?.expectedVersion);
  const overview = await readBillingOverview(ctx.db);
  if (!overview || !["trialing", "active"].includes(overview.status) || overview.cancelAtPeriodEnd) {
    return { ok: false, message: t().cancel_unavailable };
  }
  // 13B-08a (iso #3, adv L-1): the clinic is marked first (version required); the provider cancel is queued in that transaction and
  // tried at once here; a failure is retried by billing.housekeeping, so no debit follows a confirmed cancel.
  const done = await ownerCommand("cancel", ctx.tenantId, ctx.userId, {
    expected_version: Number.isInteger(expectedVersion) ? expectedVersion : overview.version,
  });
  if (!done.ok) return { ok: false, message: done.reason === "ROW_CHANGED" ? t().profile_changed : t().cancel_unavailable };
  const subscriptionId = typeof done.data.provider_subscription_id === "string" ? done.data.provider_subscription_id : null;
  if (subscriptionId) await cancelAtProvider(subscriptionId, overview.status === "active");
  return { ok: true, message: t().cancelled };
}

/** Cancels at the provider and marks the queued cancel done; a failure stays queued for billing.housekeeping. */
async function cancelAtProvider(subscriptionId: string, atCycleEnd: boolean): Promise<void> {
  try {
    await getBillingProvider().cancelSubscription(subscriptionId, { atCycleEnd });
    await cancelQueueDone(subscriptionId);
  } catch (error) {
    if (error instanceof BillingProviderError && error.code === "provider_not_found") {
      await cancelQueueDone(subscriptionId);
      return;
    }
    log.warn({ event: "subscriptions.provider_cancel_deferred", code: error instanceof BillingProviderError ? error.code : errorTag(error) });
  }
}

export type ReplacementMode = "resume" | "change_method" | "repurchase" | "reconfirm";

const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Resume, change the payment method, re-purchase, or (CLQ-23) "Pay now and restart AutoPay" from past due (SUB §5.3, §8.2, T4, T8):
 * a NEW provider subscription (Razorpay subscriptions cannot be restarted or have their mandate changed) is created and stored as
 * pending before checkout opens; `verifyReplacementAction` completes it from provider truth. Start: resume/change method at the next
 * anchor (trial end or period end), past due and re-purchase at once (the first charge is the authorisation).
 *
 * CLQ-23 idempotency: `clientRequestId` (one per click intent, made by the screen) is claimed in the database BEFORE the provider
 * subscription is created (`claim_replacement`, under the clinic's row lock). The same request again (a double click, a retry), or
 * any request while this clinic's checkout is open, gets the SAME pending subscription back, so a double click creates one provider
 * subscription. The database first writes any due time rule (a trial past its grace is expired before a re-purchase).
 */
export async function startReplacementAction(mode: ReplacementMode, clientRequestId?: unknown): Promise<StartCheckoutResult> {
  await markAction("subscriptions.start_replacement");
  const guard = await ownerOnly("billing.mandate.change");
  if (!guard.ok) return guard;
  const { ctx } = guard;
  if (mode !== "resume" && mode !== "change_method" && mode !== "repurchase" && mode !== "reconfirm") return { ok: false, message: t().failed };
  if (typeof clientRequestId !== "string" || !CLIENT_REQUEST_ID.test(clientRequestId)) return { ok: false, message: t().failed };
  const overview = await readBillingOverview(ctx.db);
  if (!overview?.price) return { ok: false, message: t().unavailable };
  // 13B-08a (adv L-7): no new mandate (and so no debit) while the supplier GSTIN is missing (D-10).
  if (!overview.signupOpen) return { ok: true, state: "signup_closed" };
  const env = serverEnv();
  const price = await checkoutPrice(overview.price.id);
  const fake = env.BILLING_PROVIDER === "fake";
  const planId = price?.providerPlanId ?? (fake ? "plan_fake_standard" : null);
  if (!price || !planId || !PROVIDER_ID_PATTERN.test(planId)) return { ok: false, message: t().unavailable };
  const checkoutOf = (subscriptionId: string): StartCheckoutResult => ({
    ok: true,
    state: "checkout",
    provider: fake ? "fake" : "razorpay",
    keyId: fake ? null : (env.RAZORPAY_KEY_ID ?? null),
    subscriptionId,
    trial: false,
  });

  const claim = await ownerCommand("claim_replacement", ctx.tenantId, ctx.userId, { mode, client_request_id: clientRequestId });
  if (!claim.ok) return { ok: false, message: t().failed };
  const claimed = claim.data.state;
  if (claimed === "in_progress") return { ok: true, state: "pending" };
  if (claimed === "done") return { ok: true, state: "started" };
  if (claimed === "existing") {
    // Reopen the checkout on the subscription already created for this clinic (never a second one) while the provider still has it
    // unauthorised; once authorised or charged it is being confirmed ("Check payment status" completes it from provider truth).
    // Review M4: whatever mode opened it (the banner's pay-now, then the grace ran out): completing it from expired is T8.
    const existingId = typeof claim.data.subscription_id === "string" ? claim.data.subscription_id : null;
    if (!existingId) return { ok: true, state: "pending" };
    try {
      const sub = await getBillingProvider().fetchSubscription(existingId);
      return sub.status === "created" ? checkoutOf(existingId) : { ok: true, state: "pending" };
    } catch {
      return { ok: true, state: "pending" };
    }
  }
  if (claimed !== "claimed") return { ok: false, message: t().failed };
  const release = () => ownerCommand("release_claim", ctx.tenantId, ctx.userId, { client_request_id: clientRequestId });

  // Review M3: an older pending subscription (its checkout window passed) may have been paid without reaching us; ask the provider
  // before it is superseded (and cancelled), and complete it instead of charging again.
  const stale = await ownerCommand("pending", ctx.tenantId, ctx.userId);
  const staleId = stale.ok && typeof stale.data.pending_subscription_id === "string" ? stale.data.pending_subscription_id : null;
  if (staleId) {
    try {
      const prior = await getBillingProvider().fetchSubscription(staleId);
      if (prior.status !== "created") {
        const refreshed = await refreshFromProvider(ctx.tenantId, staleId);
        if (refreshed.replaced) await cancelAtProvider(refreshed.replaced.oldSubscriptionId, refreshed.replaced.atCycleEnd);
        await release();
        return refreshed.replaced ? { ok: true, state: "started" } : { ok: true, state: "pending" };
      }
    } catch {
      await release();
      return { ok: true, state: "pending" };
    }
  }

  const now = billingNow().getTime();
  // 13B-06 (SUB §14.6): the first charge and the offer come from the database: resume carries the coupon (same deferred debit,
  // same offer), a method change carries free time and a `forever` offer, re-confirm applies the coupon the admin attached.
  const terms = await replacementTerms(ctx.tenantId, ctx.userId, mode);
  if (!terms.allowed) {
    await release();
    return { ok: false, message: t().mode_unavailable };
  }
  const anchor = terms.startAt;
  const startAt = anchor && Date.parse(anchor) > now ? Math.floor(Date.parse(anchor) / 1000) : undefined;

  let subscriptionId: string;
  try {
    const created = await getBillingProvider().createSubscription({
      planId,
      ...(startAt ? { startAt } : {}),
      totalCount: 120,
      customerNotify: false,
      notes: { tenant_id: ctx.tenantId, subject: "base" },
      ...(terms.offerId ? { offerId: terms.offerId } : {}),
    });
    subscriptionId = created.id;
  } catch (error) {
    log.warn({ event: "subscriptions.replacement_create_failed", code: error instanceof BillingProviderError ? error.code : errorTag(error) });
    await release();
    return { ok: false, message: t().unavailable };
  }
  // The claim wrote any due time rule (a new version): the stored row is read again for the version check.
  const settled = await readBillingOverview(ctx.db);
  const begun = await ownerCommand("begin_replacement", ctx.tenantId, ctx.userId, {
    subscription_id: subscriptionId,
    mode,
    expected_version: settled?.version ?? overview.version,
    client_request_id: clientRequestId,
  });
  if (!begun.ok) {
    try {
      await getBillingProvider().cancelSubscription(subscriptionId, { atCycleEnd: false });
    } catch (error) {
      log.warn({ event: "subscriptions.checkout_orphan_cancel_failed", code: errorTag(error) });
    }
    await release();
    if (begun.reason === "CHECKOUT_IN_PROGRESS") return { ok: true, state: "pending" };
    return { ok: false, message: begun.reason === "ROW_CHANGED" ? t().profile_changed : t().mode_unavailable };
  }
  return checkoutOf(subscriptionId);
}

/** The replacement checkout's result: signature over the PENDING subscription of this clinic, then provider truth completes it. */
export async function verifyReplacementAction(input: unknown): Promise<ConfirmCheckoutResult> {
  await markAction("subscriptions.verify_replacement");
  const guard = await ownerOnly("billing.mandate.change");
  if (!guard.ok) return guard;
  const { ctx } = guard;
  const parsed = verifyCheckoutSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: t().verify_failed };
  const pending = await ownerCommand("pending", ctx.tenantId, ctx.userId);
  const pendingId = pending.ok ? pending.data.pending_subscription_id : null;
  // Review M2: the provider's webhook (or a status check) may have completed this replacement before the checkout handler ran: the
  // subscription is then the clinic's stored one. The signature is still required.
  const alreadyDone =
    typeof pendingId !== "string" && pending.ok && pending.data.subscription_id === parsed.data.subscriptionId;
  if (!alreadyDone && (typeof pendingId !== "string" || pendingId !== parsed.data.subscriptionId)) return { ok: false, message: t().verify_failed };
  let valid = false;
  try {
    valid = getBillingProvider().verifyCheckoutSignature(parsed.data);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, message: t().verify_failed };
  if (alreadyDone) {
    // The device's cached access level (session-context cookie) predates the payment: forget it, or /today and /billing/locked
    // would disagree (a redirect loop) until the next status poll.
    await forgetSessionContext();
    const now = await readBillingOverview(ctx.db);
    return { ok: true, status: now?.status ?? "unknown" };
  }
  if (typeof pendingId !== "string") return { ok: false, message: t().verify_failed };
  let snapshot;
  try {
    snapshot = await fetchSnapshot(pendingId);
  } catch {
    return { ok: false, message: t().verify_failed };
  }
  const done = await ownerCommand("complete_replacement", ctx.tenantId, ctx.userId, { snapshot });
  if (!done.ok) return { ok: false, message: t().verify_failed };
  const oldId = done.data.old_subscription_id;
  if (typeof oldId === "string" && oldId !== pendingId) {
    // 13B-08a (iso #3, adv M-4): queued in complete_replacement's transaction; tried now, retried by housekeeping on a failure.
    // Change method in a paid period: the old mandate covers the running cycle and ends at its end (SUB §8.2).
    await cancelAtProvider(oldId, done.data.old_at_cycle_end === true);
  }
  // CLQ-23: the subscription changed in the app: the device's cached access level is stale (a locked clinic is open again).
  await forgetSessionContext();
  const after = await readBillingOverview(ctx.db);
  return { ok: true, status: after?.status ?? "unknown" };
}

/**
 * The page's resume and poll path (SUB §5.4): while the clinic is incomplete with a stored provider subscription, fetch it from the
 * provider and apply it. Owner/admin; answers the stored status only.
 */
export async function refreshCheckoutAction(): Promise<ConfirmCheckoutResult> {
  await markAction("subscriptions.refresh_checkout");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return refusedCheckout(resolved);
  const { ctx } = resolved;
  const before = await readBillingOverview(ctx.db);
  if (!before) return { ok: false, message: t().failed };
  if (before.status !== "incomplete" || !before.checkoutPending) return { ok: true, status: before.status };
  await syncCheckout(ctx.tenantId);
  const after = await readBillingOverview(ctx.db);
  return { ok: true, status: after?.status ?? before.status };
}

export type PaymentStatusResult = { ok: true; status: string; accessLevel: string; throttled: boolean } | Msg;

/**
 * CLQ-23 "Check payment status" (SUB §6.3 T4/T8 late success; §10.1 API as truth): owner or admin of the session's clinic, at any
 * access level but purged. Re-fetches the clinic's provider subscription (and a pending replacement whose checkout never reached the
 * server) and applies it, so a late successful debit or retry unlocks the clinic without waiting for the webhook or the daily
 * reconcile. One provider fetch per clinic per 10 s (`status_check`, the database throttle); nothing comes from the caller.
 */
export async function checkPaymentStatusAction(): Promise<PaymentStatusResult> {
  await markAction("subscriptions.check_payment_status");
  const resolved = await resolveServiceContext("clinic:manage", "billing");
  if (!resolved.ok) return { ok: false, message: resolved.error };
  const { ctx } = resolved;
  const before = await readBillingOverview(ctx.db);
  if (!before) return { ok: false, message: t().failed };
  if (before.status === "incomplete" || before.status === "purged") return { ok: true, status: before.status, accessLevel: before.accessLevel, throttled: false };
  const allowed = await ownerCommand("status_check", ctx.tenantId, ctx.userId);
  if (!allowed.ok) return { ok: false, message: t().failed };
  if (allowed.data.allowed !== true) return { ok: true, status: before.status, accessLevel: before.accessLevel, throttled: true };
  const pending = await ownerCommand("pending", ctx.tenantId, ctx.userId);
  const pendingId = pending.ok && typeof pending.data.pending_subscription_id === "string" ? pending.data.pending_subscription_id : null;
  const refreshed = await refreshFromProvider(ctx.tenantId, pendingId);
  if (refreshed.replaced) await cancelAtProvider(refreshed.replaced.oldSubscriptionId, refreshed.replaced.atCycleEnd);
  // Review L4: a provider or database failure is said as such, never as "no payment yet".
  if (refreshed.outcome === "failed" && !refreshed.replaced) return { ok: false, message: t().unavailable };
  const after = await readBillingOverview(ctx.db);
  if (after && after.accessLevel !== before.accessLevel) await forgetSessionContext();
  return { ok: true, status: after?.status ?? before.status, accessLevel: after?.accessLevel ?? before.accessLevel, throttled: false };
}

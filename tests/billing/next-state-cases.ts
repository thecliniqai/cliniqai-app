/**
 * The lifecycle case table (V2-13b 13B-01, D-6; SUBSCRIPTIONS_AND_PLANS.md §6.2, §6.3, §11 "Pure unit").
 *
 * One table, two implementations: every row runs against `nextState` (lib/billing/lifecycle.ts,
 * tests/billing/lifecycle-next-state.spec.ts); every `sql: true` row also runs against `billing_internal.provider_next_state`
 * (tests/billing/lifecycle-next-state-db.spec.ts). The time rules (`tick`) and the archive/purge/deletion events are TypeScript-only
 * until 13B-03's lifecycle_tick (its twin) runs the same rows.
 *
 * Worked example of SUB §4: T0 = 10 Nov 2026 15:20 IST; first charge (trial end) 24 Nov 10:00 IST; renewals on the 24th.
 */
import {
  DEFAULT_LIFECYCLE_CONFIG,
  incompleteState,
  type LifecycleConfig,
  type LifecycleEvent,
  type ProviderSnapshot,
  type SubscriptionState,
  type Transition,
} from "@/lib/billing/lifecycle";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

export const T0 = at("2026-11-10T09:50:00Z");
export const START = at("2026-11-24T04:30:00Z");
export const P1_END = at("2026-12-24T04:30:00Z");
export const P2_END = at("2027-01-24T04:30:00Z");

export interface NextStateCase {
  name: string;
  /** Also run against billing_internal.provider_next_state. */
  sql: boolean;
  state: SubscriptionState;
  event: LifecycleEvent;
  now: string;
  cfg: LifecycleConfig;
  transition: Transition | null;
  /** The fields the result must hold (timestamps compared as instants); a null transition must return `state` unchanged. */
  expect: Partial<SubscriptionState>;
}

function trialing(over: Partial<SubscriptionState> = {}): SubscriptionState {
  return {
    ...incompleteState(),
    status: "trialing",
    trial_start: iso(T0),
    trial_end: iso(START),
    access_ends_at: iso(START + DAY),
    trial_consumed: true,
    mandate_authenticated_at: iso(T0),
    provider_status: "authenticated",
    ...over,
  };
}
function active(over: Partial<SubscriptionState> = {}): SubscriptionState {
  return trialing({
    status: "active",
    current_period_start: iso(START),
    current_period_end: iso(P1_END),
    access_ends_at: iso(P1_END + DAY),
    provider_status: "active",
    provider_paid_count: 1,
    ...over,
  });
}
function pastDue(over: Partial<SubscriptionState> = {}): SubscriptionState {
  return trialing({
    status: "past_due",
    past_due_since: iso(START),
    grace_until: iso(START + 4 * DAY),
    access_ends_at: iso(START + 4 * DAY),
    provider_status: "pending",
    ...over,
  });
}
function expired(over: Partial<SubscriptionState> = {}): SubscriptionState {
  return pastDue({
    status: "expired",
    halted_at: iso(START + 3 * DAY),
    expired_at: iso(START + 3 * DAY),
    access_ends_at: iso(START + 3 * DAY),
    archive_at: iso(START + 33 * DAY),
    purge_at: iso(START + 183 * DAY),
    provider_status: "halted",
    ...over,
  });
}

function snap(over: Partial<ProviderSnapshot> & Pick<ProviderSnapshot, "status">, now: number): LifecycleEvent {
  return {
    kind: "provider",
    snapshot: {
      provider: "razorpay",
      subscription_id: "sub_CaseTable01",
      tenant_id: null,
      plan_id: "plan_CaseStandard",
      authenticated_at: null,
      start_at: iso(START),
      current_start: null,
      current_end: null,
      charge_at: iso(START),
      ended_at: null,
      paid_count: 0,
      latest_payment: null,
      mandate: null,
      fetched_at: iso(now),
      ...over,
    },
  };
}
const paid = (n: number, from: number, to: number) => ({
  paid_count: n,
  current_start: iso(from),
  current_end: iso(to),
  latest_payment: { id: `pay_Case${n}`, status: "captured" as const, amount_paise: 176882, at: iso(from + 60_000) },
});
const failed = (n: number, when: number) => ({
  paid_count: n,
  latest_payment: { id: `pay_CaseFail${n}`, status: "failed" as const, amount_paise: 176882, at: iso(when) },
});

const C = DEFAULT_LIFECYCLE_CONFIG;

function row(
  name: string,
  sql: boolean,
  state: SubscriptionState,
  event: (now: number) => LifecycleEvent,
  now: number,
  transition: Transition | null,
  expect: Partial<SubscriptionState> = {},
  cfg: LifecycleConfig = C,
): NextStateCase {
  return { name, sql, state, event: event(now), now: iso(now), cfg, transition, expect };
}

export const NEXT_STATE_CASES: NextStateCase[] = [
  // T1 ---------------------------------------------------------------------------------------------------------------------
  row("T1: authenticated on incomplete → trialing until the provider's first charge, + 24 h buffer", true, incompleteState(),
    (n) => snap({ status: "authenticated" }, n), T0, "T1",
    { status: "trialing", trial_start: iso(T0), trial_end: iso(START), access_ends_at: iso(START + DAY), trial_consumed: true,
      mandate_authenticated_at: iso(T0), provider_status: "authenticated" }),
  row("13B-08a: a repeat owner's clinic (no trial) stays incomplete on authentication: no T1", true,
    { ...incompleteState(), trial_eligible: false }, (n) => snap({ status: "authenticated", start_at: null }, n), T0, null, {}),
  row("T1 without start_at: the SUB §4 anchor (IST date + 14 days, 10:00 IST)", true, incompleteState(),
    (n) => snap({ status: "authenticated", start_at: null }, n), T0, "T1",
    { status: "trialing", trial_end: iso(START), access_ends_at: iso(START + DAY) }),
  row("T1 with buffer 0: access ends exactly at trial end", true, incompleteState(),
    (n) => snap({ status: "authenticated" }, n), T0, "T1", { access_ends_at: iso(START) }, { ...C, buffer_hours: 0 }),
  row("T1: `active` with no paid charge is still an authentication", true, incompleteState(),
    (n) => snap({ status: "active", paid_count: 0 }, n), T0, "T1", { status: "trialing" }),
  // 13B-06 (SUB §14.4): a coupon-deferred first debit (free cycles / UAT) -------------------------------------------------------
  row("13B-06 T1 with a coupon-deferred first debit: trial to the natural anchor, access to funded_until + buffer", true,
    { ...incompleteState(), funded_until: iso(P2_END) }, (n) => snap({ status: "authenticated", start_at: iso(P2_END) }, n), T0, "T1",
    { status: "trialing", trial_end: iso(START), access_ends_at: iso(P2_END + DAY), funded_until: iso(P2_END) }),
  row("13B-06: an authenticated re-sync never moves the trial to funded_until (no RESCHEDULE)", true,
    trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }),
    (n) => snap({ status: "authenticated", start_at: iso(P2_END) }, n), T0 + DAY, null),
  row("13B-06: the deferred first charge renews the coupon-funded period and clears funded_by", true,
    active({ current_period_end: iso(P2_END), funded_until: iso(P2_END), funded_by: "coupon", provider_paid_count: 0,
             access_ends_at: iso(P2_END + DAY) }),
    (n) => snap({ status: "active", ...paid(1, P2_END, P2_END + 31 * DAY) }, n), P2_END + HOUR, "RENEW",
    { status: "active", funded_by: null, current_period_end: iso(P2_END + 31 * DAY), access_ends_at: iso(P2_END + 32 * DAY) }),
  row("duplicate: the same authenticated state on trialing changes nothing", true, trialing(),
    (n) => snap({ status: "authenticated" }, n), T0 + HOUR, null),
  row("created (checkout not finished) on incomplete changes nothing", true, incompleteState(),
    (n) => snap({ status: "created" }, n), T0, null),
  row("RESCHEDULE: a later first charge (trial extended at the provider) moves trial_end and access", true, trialing(),
    (n) => snap({ status: "authenticated", start_at: iso(START + 7 * DAY) }, n), T0 + DAY, "RESCHEDULE",
    { status: "trialing", trial_end: iso(START + 7 * DAY), access_ends_at: iso(START + 8 * DAY) }),

  // T2 / RENEW ---------------------------------------------------------------------------------------------------------------
  row("T2: the first charge → active for the provider's period, + 24 h buffer", true, trialing(),
    (n) => snap({ status: "active", ...paid(1, START, P1_END) }, n), START + HOUR, "T2",
    { status: "active", current_period_start: iso(START), current_period_end: iso(P1_END), access_ends_at: iso(P1_END + DAY),
      provider_paid_count: 1 }),
  row("T2 out of order: charged seen before authenticated moves incomplete straight to active", true, incompleteState(),
    (n) => snap({ status: "active", authenticated_at: iso(T0), ...paid(1, START, P1_END) }, n), START + HOUR, "T2",
    { status: "active", trial_start: iso(T0), trial_end: iso(START), trial_consumed: true, access_ends_at: iso(P1_END + DAY) }),
  row("RENEW: the next charge moves the period", true, active(),
    (n) => snap({ status: "active", ...paid(2, P1_END, P2_END) }, n), P1_END + HOUR, "RENEW",
    { status: "active", current_period_start: iso(P1_END), current_period_end: iso(P2_END), access_ends_at: iso(P2_END + DAY),
      provider_paid_count: 2 }),
  row("duplicate charge: the same period on active changes nothing", true, active(),
    (n) => snap({ status: "active", ...paid(1, START, P1_END) }, n), START + 2 * HOUR, null),

  // T3 / T4 ----------------------------------------------------------------------------------------------------------------
  row("T3 first charge failed: past_due with the 4-day first-charge grace from the failure", true, trialing(),
    (n) => snap({ status: "pending", ...failed(0, START + 5 * 60_000) }, n), START + HOUR, "T3",
    { status: "past_due", past_due_since: iso(START + 5 * 60_000), grace_until: iso(START + 5 * 60_000 + 4 * DAY),
      access_ends_at: iso(START + 5 * 60_000 + 4 * DAY) }),
  row("T3 renewal failed: the 7-day renewal grace", true, active(),
    (n) => snap({ status: "pending", current_start: iso(START), current_end: iso(P1_END), ...failed(1, P1_END) }, n), P1_END + HOUR, "T3",
    { status: "past_due", grace_until: iso(P1_END + 7 * DAY), access_ends_at: iso(P1_END + 7 * DAY) }),
  row("T3 with grace 0: access ends at the failure (a later success unlocks: late success)", true, trialing(),
    (n) => snap({ status: "pending", ...failed(0, START) }, n), START + HOUR, "T3",
    { status: "past_due", grace_until: iso(START), access_ends_at: iso(START) }, { ...C, first_charge_grace_days: 0 }),
  row("T4: a retry succeeded → active, dunning cleared", true, pastDue(),
    (n) => snap({ status: "active", ...paid(1, START + DAY, P1_END + DAY) }, n), START + DAY + HOUR, "T4",
    { status: "active", past_due_since: null, grace_until: null, halted_at: null, access_ends_at: iso(P1_END + 2 * DAY) }),

  // T5 ----------------------------------------------------------------------------------------------------------------------
  row("T5 halted before the grace end: expired now (least(grace_until, halted_at))", true, pastDue(),
    (n) => snap({ status: "halted", ...failed(0, START + 3 * DAY) }, n), START + 3 * DAY, "T5",
    { status: "expired", halted_at: iso(START + 3 * DAY), expired_at: iso(START + 3 * DAY), access_ends_at: iso(START + 3 * DAY),
      archive_at: iso(START + 33 * DAY), purge_at: iso(START + 183 * DAY) }),
  row("halted again on expired changes nothing", true, expired(),
    (n) => snap({ status: "halted", ...failed(0, START + 3 * DAY) }, n), START + 4 * DAY, null),
  row("T5 cancelled while past_due: nothing in flight, expired now", true, pastDue(),
    (n) => snap({ status: "cancelled" }, n), START + 2 * DAY, "T5",
    { status: "expired", cancel_at_period_end: true, cancel_source: "upi_app", expired_at: iso(START + 2 * DAY) }),

  // Cancel, T6, T7 ----------------------------------------------------------------------------------------------------------
  row("revoke in trial: the mandate cancelled from the UPI app keeps access to trial end exactly (no buffer)", true, trialing(),
    (n) => snap({ status: "cancelled" }, n), T0 + 2 * DAY, "CANCEL",
    { status: "trialing", cancel_at_period_end: true, cancel_source: "upi_app", canceled_at: iso(T0 + 2 * DAY),
      mandate_revoked_at: iso(T0 + 2 * DAY), access_ends_at: iso(START) }),
  row("T7 by the provider: a cancelled trial seen after trial end expires at trial end", true, trialing(),
    (n) => snap({ status: "cancelled" }, n), START + HOUR, "T7",
    { status: "expired", expired_at: iso(START), access_ends_at: iso(START) }),
  row("owner's cancel at cycle end: provider cancelled after the period end → T6 at the period end", true,
    active({ cancel_at_period_end: true, canceled_at: iso(START + 10 * DAY), cancel_source: "owner", access_ends_at: iso(P1_END) }),
    (n) => snap({ status: "cancelled", ...paid(1, START, P1_END) }, n), P1_END + HOUR, "T6",
    { status: "expired", expired_at: iso(P1_END), access_ends_at: iso(P1_END), cancel_source: "owner" }),
  row("mandate revoked while active: the flag, access to period end without the buffer", true, active(),
    (n) => snap({ status: "cancelled", ...paid(1, START, P1_END) }, n), START + 10 * DAY, "CANCEL",
    { status: "active", cancel_at_period_end: true, cancel_source: "upi_app", access_ends_at: iso(P1_END) }),
  row("duplicate cancel: the same cancelled state again changes nothing", true,
    active({ cancel_at_period_end: true, canceled_at: iso(START + 10 * DAY), cancel_source: "upi_app",
             mandate_revoked_at: iso(START + 10 * DAY), access_ends_at: iso(P1_END), provider_status: "cancelled" }),
    (n) => snap({ status: "cancelled", ...paid(1, START, P1_END) }, n), START + 11 * DAY, null),
  row("completed (all cycles done) mid-period: the flag with source provider", true, active(),
    (n) => snap({ status: "completed", ...paid(1, START, P1_END) }, n), START + 10 * DAY, "CANCEL",
    { status: "active", cancel_at_period_end: true, cancel_source: "provider", access_ends_at: iso(P1_END) }),

  // T8 / T10, late success, charge after cancel -----------------------------------------------------------------------------
  row("T8 late success after the lock: a live period reactivates, expiry cleared", true, expired(),
    (n) => snap({ status: "active", ...paid(1, START + 4 * DAY, P1_END + 4 * DAY) }, n), START + 4 * DAY + HOUR, "T8",
    { status: "active", expired_at: null, archive_at: null, purge_at: null, halted_at: null, access_ends_at: iso(P1_END + 5 * DAY) }),
  row("late success with a period already over changes nothing", true, expired(),
    (n) => snap({ status: "active", ...paid(1, START, START + 2 * DAY) }, n), START + 4 * DAY, null),
  row("charge after the owner's cancel (race): nothing moves, CHARGE_AFTER_CANCEL for the alert/refund", true,
    active({ cancel_at_period_end: true, canceled_at: iso(P1_END - 5 * DAY), cancel_source: "owner", access_ends_at: iso(P1_END) }),
    (n) => snap({ status: "active", ...paid(2, P1_END, P2_END) }, n), P1_END + HOUR, "CHARGE_AFTER_CANCEL",
    { status: "active", current_period_end: iso(P1_END), access_ends_at: iso(P1_END), provider_paid_count: 2 }),
  row("owner's scheduled cancel: the provider still active in the period changes nothing (no renewal after a cancel)", true,
    active({ cancel_at_period_end: true, canceled_at: iso(START + 5 * DAY), cancel_source: "owner", access_ends_at: iso(P1_END) }),
    (n) => snap({ status: "active", ...paid(1, START, P1_END) }, n), START + 6 * DAY, null),
  row("T10 re-purchase from archived: active, archive cleared", true,
    expired({ status: "archived", archived_at: iso(START + 33 * DAY) }),
    (n) => snap({ status: "active", ...paid(1, START + 40 * DAY, START + 70 * DAY) }, n), START + 40 * DAY + HOUR, "T10",
    { status: "active", archived_at: null, archive_at: null, expired_at: null, access_ends_at: iso(START + 71 * DAY) }),
  row("purged ignores every provider state", true, expired({ status: "purged", purged_at: iso(START + 200 * DAY) }),
    (n) => snap({ status: "active", ...paid(1, START + 201 * DAY, START + 231 * DAY) }, n), START + 201 * DAY, null),

  // Time rules (13B-03's lifecycle_tick twin) --------------------------------------------------------------------------------
  row("T3 time rule: no charge by trial end + buffer → past_due with the first-charge grace", false, trialing(),
    () => ({ kind: "tick" }), START + DAY, "T3",
    { status: "past_due", past_due_since: iso(START), grace_until: iso(START + 4 * DAY), access_ends_at: iso(START + 4 * DAY) }),
  row("no tick transition inside the buffer", false, trialing(), () => ({ kind: "tick" }), START + DAY - 60_000, null),
  row("T7 tick: a cancelled trial expires at trial end exactly", false,
    trialing({ cancel_at_period_end: true, canceled_at: iso(T0 + DAY), cancel_source: "owner", access_ends_at: iso(START) }),
    () => ({ kind: "tick" }), START, "T7", { status: "expired", expired_at: iso(START) }),
  row("T6 tick: active cancelling expires at period end", false,
    active({ cancel_at_period_end: true, canceled_at: iso(START + DAY), cancel_source: "owner", access_ends_at: iso(P1_END) }),
    () => ({ kind: "tick" }), P1_END, "T6", { status: "expired", expired_at: iso(P1_END) }),
  row("T3 time rule on renewal: the 7-day renewal grace", false, active(), () => ({ kind: "tick" }), P1_END + DAY, "T3",
    { status: "past_due", grace_until: iso(P1_END + 7 * DAY) }),
  row("T5 tick at grace end", false, pastDue(), () => ({ kind: "tick" }), START + 4 * DAY, "T5",
    { status: "expired", expired_at: iso(START + 4 * DAY) }),
  row("T5 tick: halted before the grace end locks at halted_at", false, pastDue({ halted_at: iso(START + 2 * DAY), access_ends_at: iso(START + 2 * DAY) }),
    () => ({ kind: "tick" }), START + 2 * DAY, "T5", { status: "expired", expired_at: iso(START + 2 * DAY) }),
  row("T9: expired + 30 days → archived", false, expired(), () => ({ kind: "tick" }), START + 33 * DAY, "T9",
    { status: "archived", archived_at: iso(START + 33 * DAY) }),
  row("13B-06 FUND tick: at trial end the free coupon period starts (active, funded_by coupon) to funded_until", false,
    trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }), () => ({ kind: "tick" }), START, "FUND",
    { status: "active", current_period_start: iso(START), current_period_end: iso(P2_END), funded_by: "coupon", access_ends_at: iso(P2_END + DAY) }),
  row("13B-06: no FUND before the trial ends", false, trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }),
    () => ({ kind: "tick" }), START - 60_000, null),
  row("13B-06: a cancelled trial with free cycles expires at trial end (T7, no free period)", false,
    trialing({ funded_until: iso(P2_END), cancel_at_period_end: true, canceled_at: iso(T0 + DAY), cancel_source: "owner", access_ends_at: iso(START) }),
    () => ({ kind: "tick" }), START, "T7", { status: "expired", expired_at: iso(START) }),
  row("13B-06 FUND after a paid period (re-confirmed coupon): the period extends to funded_until", false,
    active({ funded_until: iso(P2_END + 31 * DAY), access_ends_at: iso(P2_END + 32 * DAY) }), () => ({ kind: "tick" }), P1_END, "FUND",
    { status: "active", current_period_start: iso(P1_END), current_period_end: iso(P2_END + 31 * DAY), funded_by: "coupon" }),
  row("13B-06: no charge by funded_until + buffer → T3 with the first-charge grace", false,
    active({ current_period_end: iso(P2_END), funded_until: iso(P2_END), funded_by: "coupon", provider_paid_count: 0, access_ends_at: iso(P2_END + DAY) }),
    () => ({ kind: "tick" }), P2_END + DAY, "T3", { status: "past_due", grace_until: iso(P2_END + 4 * DAY) }),
  row("T11: purge with notices sent and an export offered after the horizon", false,
    expired({ status: "archived", archived_at: iso(START + 33 * DAY) }),
    () => ({ kind: "purge_approved", notices_sent: true, export_offered: true }), START + 183 * DAY, "T11",
    { status: "purged", purged_at: iso(START + 183 * DAY) }),
  row("T11 refused without an export offered (SUB-D7)", false, expired({ status: "archived", archived_at: iso(START + 33 * DAY) }),
    () => ({ kind: "purge_approved", notices_sent: true, export_offered: false }), START + 183 * DAY, null),
  row("T12: the owner's deletion request locks now, purge after 7 days", false, active(),
    () => ({ kind: "deletion_requested" }), START + 5 * DAY, "T12",
    { status: "expired", expired_at: iso(START + 5 * DAY), access_ends_at: iso(START + 5 * DAY), cancel_source: "owner",
      purge_at: iso(START + 12 * DAY) }),
];

/** The SubscriptionState keys whose values are instants (compared as epoch milliseconds). */
export const TIME_KEYS: ReadonlyArray<keyof SubscriptionState> = [
  "trial_start",
  "trial_end",
  "current_period_start",
  "current_period_end",
  "access_ends_at",
  "canceled_at",
  "past_due_since",
  "grace_until",
  "halted_at",
  "expired_at",
  "archive_at",
  "archived_at",
  "purge_at",
  "purged_at",
  "mandate_authenticated_at",
  "mandate_revoked_at",
  "funded_until",
];

/** `state` restricted to the lifecycle keys, instants as epoch ms (so `2026-…Z` and `2026-…+00:00` compare equal). */
export function normalise(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(incompleteState()) as Array<keyof SubscriptionState>) {
    const value = state[key];
    out[key] = (TIME_KEYS as readonly string[]).includes(key) && typeof value === "string" ? Date.parse(value) : (value ?? null);
  }
  return out;
}

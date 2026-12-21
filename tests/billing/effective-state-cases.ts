/**
 * CLQ-23 (SUB §6.2, §6.3 T3/T5): the effective-state and access-level case table. One table, two implementations: every row runs
 * against `effectiveState` / `accessLevelAt` (lib/billing/lifecycle.ts, effective-state.spec.ts) and against
 * `billing_internal.effective_state` / `billing_internal.tenant_access_level` (effective-state-db.spec.ts, local stack).
 *
 * The staging defect (13 Dec): a trial whose first charge never came was LOCKED at trial end + 24 h while it still read "Free
 * trial", because the T3 time rule waited for billing.tick. Every row here has NO job run: the stored row is whatever the last
 * transition wrote, and the clock has moved on.
 *
 * Worked example of SUB §4: first charge (trial end) 24 Nov 2026 10:00 IST; renewals on the 24th.
 */
import {
  DEFAULT_LIFECYCLE_CONFIG,
  incompleteState,
  type AccessLevel,
  type LifecycleConfig,
  type SubscriptionState,
  type SubscriptionStatus,
} from "@/lib/billing/lifecycle";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

export const START = Date.parse("2026-11-24T04:30:00Z");
const T0 = START - 14 * DAY;
const P1_END = Date.parse("2026-12-24T04:30:00Z");
const P2_END = Date.parse("2027-01-24T04:30:00Z");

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

export interface EffectiveCase {
  name: string;
  state: SubscriptionState;
  now: string;
  cfg: LifecycleConfig;
  compUntil: string | null;
  /** The effective status and the access level at `now`. */
  status: SubscriptionStatus;
  level: AccessLevel;
  /** When set, the effective access_ends_at (instant). */
  accessEndsAt?: string;
  /** Also run through `tenant_access_level` on a real row (rows whose config is the platform default and that need no plan). */
  dbAccess: boolean;
}

const C = DEFAULT_LIFECYCLE_CONFIG;

function row(
  name: string,
  state: SubscriptionState,
  now: number,
  status: SubscriptionStatus,
  level: AccessLevel,
  extra: { accessEndsAt?: number; cfg?: LifecycleConfig; compUntil?: number; dbAccess?: boolean } = {},
): EffectiveCase {
  return {
    name,
    state,
    now: iso(now),
    cfg: extra.cfg ?? C,
    compUntil: extra.compUntil === undefined ? null : iso(extra.compUntil),
    status,
    level,
    ...(extra.accessEndsAt === undefined ? {} : { accessEndsAt: iso(extra.accessEndsAt) }),
    dbAccess: extra.dbAccess ?? extra.cfg === undefined,
  };
}

export const EFFECTIVE_CASES: EffectiveCase[] = [
  // The staging defect and the first-charge grace (T3 time rule, then T5) ----------------------------------------------------
  row("trial, inside the buffer: still the trial", trialing(), START + DAY - 60_000, "trialing", "full", { accessEndsAt: START + DAY }),
  row("CLQ-23: trial end + 24 h, no charge, no job: payment due with the 4-day grace (not locked)", trialing(), START + DAY,
    "past_due", "full", { accessEndsAt: START + 4 * DAY }),
  row("CLQ-23: two days into the grace, still no job: payment due, full access", trialing(), START + 2 * DAY, "past_due", "full",
    { accessEndsAt: START + 4 * DAY }),
  row("one second before the grace ends: full", trialing(), START + 4 * DAY - 1000, "past_due", "full"),
  row("T5 at the grace end: expired, locked", trialing(), START + 4 * DAY, "expired", "locked", { accessEndsAt: START + 4 * DAY }),
  row("long after: expired (archive is the archive job's, not an access rule)", trialing(), START + 40 * DAY, "expired", "locked"),
  // Cancellations never get a grace ------------------------------------------------------------------------------------------
  row("a cancelled trial locks at trial end exactly (T7)",
    trialing({ cancel_at_period_end: true, canceled_at: iso(START - 2 * DAY), cancel_source: "owner", access_ends_at: iso(START) }),
    START, "expired", "locked"),
  row("active and cancelling locks at the period end (T6)",
    active({ cancel_at_period_end: true, canceled_at: iso(P1_END - 2 * DAY), cancel_source: "owner", access_ends_at: iso(P1_END) }),
    P1_END, "expired", "locked"),
  // Renewal: the 7-day grace ------------------------------------------------------------------------------------------------
  row("renewal not charged by period end + 24 h: payment due, 7-day grace", active(), P1_END + DAY, "past_due", "full",
    { accessEndsAt: P1_END + 7 * DAY }),
  row("renewal grace ends: locked", active(), P1_END + 7 * DAY, "expired", "locked"),
  // 13B-06 coupon-funded free period, then the first charge's grace ----------------------------------------------------------
  row("a coupon-funded period starts at trial end without the job (FUND)",
    trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }), START + 5 * DAY, "active", "full",
    { accessEndsAt: P2_END + DAY }),
  row("after the funded period, the first debit's grace (4 days) applies",
    trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }), P2_END + DAY, "past_due", "full",
    { accessEndsAt: P2_END + 4 * DAY }),
  row("and locks at its end", trialing({ funded_until: iso(P2_END), access_ends_at: iso(P2_END + DAY) }), P2_END + 4 * DAY,
    "expired", "locked"),
  // Stored past_due (the job ran T3) and the provider's halt -----------------------------------------------------------------
  row("stored past_due inside the grace: full",
    trialing({ status: "past_due", past_due_since: iso(START), grace_until: iso(START + 4 * DAY), access_ends_at: iso(START + 4 * DAY),
      provider_status: "pending" }), START + 3 * DAY, "past_due", "full"),
  row("halted before the grace end locks at halted_at",
    trialing({ status: "past_due", past_due_since: iso(START), grace_until: iso(START + 4 * DAY), halted_at: iso(START + 2 * DAY),
      access_ends_at: iso(START + 2 * DAY), provider_status: "halted" }), START + 2 * DAY, "expired", "locked"),
  // Settings: buffer 0, grace 0 (the PO may set either) ----------------------------------------------------------------------
  row("buffer 0, grace 4: trial end itself starts the grace",
    trialing({ access_ends_at: iso(START) }), START, "past_due", "full", { cfg: { ...C, buffer_hours: 0 }, accessEndsAt: START + 4 * DAY }),
  row("buffer 0, grace 0: locks at trial end", trialing({ access_ends_at: iso(START) }), START, "expired", "locked",
    { cfg: { ...C, buffer_hours: 0, first_charge_grace_days: 0 } }),
  // Fail closed and the other levels -----------------------------------------------------------------------------------------
  row("a trialing row whose access ended early (trial end ahead) stays locked: no rule moves it",
    trialing({ trial_end: iso(START + 10 * DAY), access_ends_at: iso(START - HOUR) }), START, "trialing", "locked"),
  row("active with no period end and no access end: locked (fails closed)",
    active({ current_period_end: null, access_ends_at: null }), START, "active", "locked"),
  row("incomplete: onboarding", incompleteState(), START, "incomplete", "onboarding"),
  row("comp keeps an expired clinic full",
    trialing({ status: "expired", expired_at: iso(START - DAY), access_ends_at: iso(START - DAY) }), START, "expired", "full",
    { compUntil: START + DAY }),
  row("purged: none", trialing({ status: "purged", purged_at: iso(START - DAY) }), START, "purged", "none"),
];

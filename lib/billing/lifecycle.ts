/**
 * The subscription lifecycle as one pure function (V2-13b 13B-01, D-6; SUBSCRIPTIONS_AND_PLANS.md §6.1-§6.3).
 *
 * `nextState(state, event, now, cfg)` is the SPEC. Its SQL twin for provider snapshots is `billing_internal.provider_next_state`
 * (migration 000180), which `billing_internal.apply_provider_state` runs under the row lock; the two are checked against one case
 * table (tests/billing/next-state-cases.ts: every row runs here, every `sql: true` row also runs against the SQL). The time rules
 * (`tick`) and the archive/purge/deletion events are specified here first; 13B-03's `billing_internal.lifecycle_tick` is their twin.
 *
 * Shapes are the database's (snake_case, ISO timestamps or null) so one case table feeds both implementations.
 *
 * Provider statuses (Razorpay Subscriptions): created → authenticated (mandate, no charge yet) → active (charged) → pending (a charge
 * failed, retries running) → halted (retries exhausted); cancelled / completed end it; `expired` is an unauthorised link expiring.
 * Rules ("event as a trigger, API as truth", SUB §10.1): the snapshot is a fresh provider fetch, never a webhook body; the function
 * moves the stored row towards it and is idempotent (the same snapshot twice changes nothing the second time).
 */

export type SubscriptionStatus = "incomplete" | "trialing" | "active" | "past_due" | "expired" | "archived" | "purged";
export type CancelSource = "owner" | "upi_app" | "admin" | "provider";
export const PROVIDER_STATUSES = [
  "created",
  "authenticated",
  "active",
  "pending",
  "halted",
  "cancelled",
  "completed",
  "expired",
  "paused",
  "resumed",
] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];
export type PaymentStatus = "created" | "authorized" | "captured" | "failed" | "refunded";

/** The lifecycle columns of `public.tenant_subscriptions` (ISO strings or null). */
export interface SubscriptionState {
  status: SubscriptionStatus;
  trial_start: string | null;
  trial_end: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  access_ends_at: string | null;
  cancel_at_period_end: boolean;
  canceled_at: string | null;
  cancel_source: CancelSource | null;
  past_due_since: string | null;
  grace_until: string | null;
  halted_at: string | null;
  expired_at: string | null;
  archive_at: string | null;
  archived_at: string | null;
  purge_at: string | null;
  purged_at: string | null;
  trial_consumed: boolean;
  /** 13B-08a (adv M-2): false for a repeat owner's clinic: no T1, the first charge starts the plan (T2). Absent = eligible. */
  trial_eligible?: boolean;
  mandate_authenticated_at: string | null;
  mandate_revoked_at: string | null;
  provider_status: ProviderStatus | null;
  provider_paid_count: number;
  /** 13B-06 (SUB §14.4): the coupon-deferred first debit (free cycles / UAT); the tick funds the gap after the trial. */
  funded_until?: string | null;
  /** 13B-06: `coupon` while the current active period is a free coupon period. */
  funded_by?: "coupon" | null;
}

/** A normalised provider fetch (lib/billing/snapshot.ts builds it from the Razorpay or Fake entities). */
export interface ProviderSnapshot {
  provider: "razorpay";
  subscription_id: string;
  /** `notes.tenant_id` set at creation; cross-checked against the stored mapping, never trusted alone (SUB §10.1). */
  tenant_id: string | null;
  plan_id: string | null;
  status: ProviderStatus;
  /** When the mandate was authenticated, if the provider says (Razorpay does not: the trial then starts at the apply time). */
  authenticated_at: string | null;
  /** The first charge (= trial end, SUB §4 anchor). */
  start_at: string | null;
  current_start: string | null;
  current_end: string | null;
  charge_at: string | null;
  ended_at: string | null;
  paid_count: number;
  latest_payment: { id: string; status: PaymentStatus; amount_paise: number; at: string } | null;
  mandate: { method: "upi" | "card"; display: string | null } | null;
  /** When this snapshot was fetched: the freshness key (an older snapshot than the last applied one is a no-op). */
  fetched_at: string;
}

export interface LifecycleConfig {
  /** platform_settings.pending_charge_buffer_hours (SUB §6.2; 0 allowed). */
  buffer_hours: number;
  /** plans.first_charge_grace_days (0 allowed). */
  first_charge_grace_days: number;
  /** plans.renewal_grace_days (0 allowed). */
  renewal_grace_days: number;
  /** plans.trial_days (the fallback anchor when the provider gives no start_at). */
  trial_days: number;
  /** platform_settings.lock_window_days (expired → archived). */
  lock_window_days: number;
  /** platform_settings.purge_after_days (expired → purge eligible). */
  purge_after_days: number;
}

export type LifecycleEvent =
  | { kind: "provider"; snapshot: ProviderSnapshot }
  /** The time rules (13B-03 lifecycle_tick): T3 time rule, T5 grace end, T6, T7, T9. */
  | { kind: "tick" }
  /** T11: archived → purged, only with every SUB-D7 precondition. */
  | { kind: "purge_approved"; notices_sent: boolean; export_offered: boolean }
  /** T12: the owner's erasure request (DPDP): access ends now, purge after a 7-day cooling-off. */
  | { kind: "deletion_requested" };

export type Transition =
  | "T1"
  | "T2"
  | "T3"
  | "T4"
  | "T5"
  | "T6"
  | "T7"
  | "T8"
  | "T9"
  | "T10"
  | "T11"
  | "T12"
  /** The provider ended the mandate (owner cancel confirmed, UPI-app revoke, completed): the cancel flag, no status change. */
  | "CANCEL"
  /** active → active with a new period (a renewal charge). */
  | "RENEW"
  /** trialing → trialing with a moved first-charge date (extend_trial through the provider). */
  | "RESCHEDULE"
  /** A charge captured after the owner cancelled (SUB §6.3 race): no state change; an alert (13b-i, D-16) / refund (13B-07). */
  | "CHARGE_AFTER_CANCEL"
  /** 13B-06 (SUB §14.4): trialing/active → active, coupon-funded, from the end of the trial (or period) to funded_until. */
  | "FUND";

export interface LifecycleResult {
  state: SubscriptionState;
  transition: Transition | null;
  /** The `subscription_events.type` of the transition (null when nothing changed). */
  event_type: string | null;
}

export const DEFAULT_LIFECYCLE_CONFIG: LifecycleConfig = {
  buffer_hours: 24,
  first_charge_grace_days: 4,
  renewal_grace_days: 7,
  trial_days: 14,
  lock_window_days: 30,
  purge_after_days: 180,
};

export const EVENT_TYPES: Readonly<Record<Transition, string>> = {
  T1: "trial.started",
  T2: "subscription.activated",
  T3: "payment.failed",
  T4: "payment.recovered",
  T5: "subscription.halted",
  T6: "subscription.ended",
  T7: "trial.ended",
  T8: "subscription.reactivated",
  T9: "subscription.archived",
  T10: "subscription.restored",
  T11: "subscription.purged",
  T12: "subscription.deletion_requested",
  CANCEL: "subscription.cancel_scheduled",
  RENEW: "subscription.renewed",
  RESCHEDULE: "trial.rescheduled",
  CHARGE_AFTER_CANCEL: "payment.after_cancel",
  FUND: "coupon.free_period_started",
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** IST is UTC+05:30 all year (no DST), so the 10:00 IST anchor is 04:30 UTC. */
const IST_OFFSET_MS = 5.5 * HOUR;

function ms(value: string | null): number | null {
  if (value === null) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}
function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
function reqMs(value: string | null, fallback: number): number {
  return ms(value) ?? fallback;
}

/** SUB §4: the IST date of `t0` plus `days`, at 10:00 IST. */
export function trialAnchor(t0: number, days: number): number {
  const istMidnight = Math.floor((t0 + IST_OFFSET_MS) / DAY) * DAY - IST_OFFSET_MS;
  return istMidnight + days * DAY + 10 * HOUR;
}

/** SUB §6.2: access_ends_at as every transition maintains it. */
export function accessEndsAt(state: SubscriptionState, cfg: LifecycleConfig): string | null {
  const buffer = cfg.buffer_hours * HOUR;
  switch (state.status) {
    case "trialing": {
      const end = ms(state.trial_end);
      if (end === null) return null;
      if (state.cancel_at_period_end) return iso(end);
      // 13B-06: a coupon-deferred first debit is the charge the buffer waits for.
      const funded = ms(state.funded_until ?? null);
      return iso((funded !== null && funded > end ? funded : end) + buffer);
    }
    case "active": {
      const end = ms(state.current_period_end);
      if (end === null) return null;
      return iso(state.cancel_at_period_end ? end : end + buffer);
    }
    case "past_due": {
      const grace = ms(state.grace_until);
      const halted = ms(state.halted_at);
      if (grace === null) return iso(halted);
      return iso(halted === null ? grace : Math.min(grace, halted));
    }
    default:
      return state.access_ends_at;
  }
}

function result(state: SubscriptionState, transition: Transition | null, cfg: LifecycleConfig): LifecycleResult {
  const next = { ...state, access_ends_at: accessEndsAt(state, cfg) };
  return { state: next, transition, event_type: transition ? EVENT_TYPES[transition] : null };
}

function unchanged(state: SubscriptionState): LifecycleResult {
  return { state, transition: null, event_type: null };
}

/** The fields an expiry sets: the moment access ended and the archive/purge horizons from it. */
function expire(state: SubscriptionState, endedAt: number, cfg: LifecycleConfig): SubscriptionState {
  return {
    ...state,
    status: "expired",
    expired_at: iso(endedAt),
    access_ends_at: iso(endedAt),
    archive_at: iso(endedAt + cfg.lock_window_days * DAY),
    purge_at: iso(endedAt + cfg.purge_after_days * DAY),
  };
}

function clearDunning(state: SubscriptionState): SubscriptionState {
  return { ...state, past_due_since: null, grace_until: null, halted_at: null };
}

function clearExpiry(state: SubscriptionState): SubscriptionState {
  return { ...state, expired_at: null, archive_at: null, archived_at: null, purge_at: null };
}

function withProvider(state: SubscriptionState, snap: ProviderSnapshot): SubscriptionState {
  return { ...state, provider_status: snap.status, provider_paid_count: Math.max(state.provider_paid_count, snap.paid_count) };
}

/** T1: the mandate is authenticated. trial_end is the provider's first charge (start_at), else the SUB §4 anchor. */
function startTrial(state: SubscriptionState, snap: ProviderSnapshot, now: number, cfg: LifecycleConfig): SubscriptionState {
  const t0 = reqMs(snap.authenticated_at, now);
  const startAt = ms(snap.start_at);
  const anchor = trialAnchor(t0, cfg.trial_days);
  const funded = ms(state.funded_until ?? null);
  // 13B-06: the provider's start_at is the coupon-deferred first debit; the trial keeps its natural anchor.
  const trialEnd =
    funded !== null && startAt !== null && startAt >= funded ? Math.min(anchor, startAt) : startAt !== null && startAt > t0 ? startAt : anchor;
  return {
    ...state,
    status: "trialing",
    trial_start: iso(t0),
    trial_end: iso(trialEnd),
    trial_consumed: true,
    cancel_at_period_end: false,
    canceled_at: null,
    cancel_source: null,
    mandate_authenticated_at: state.mandate_authenticated_at ?? iso(t0),
    mandate_revoked_at: null,
  };
}

/** The paid period of an `active` snapshot (T2, T4, T8, T10, RENEW). */
function activate(state: SubscriptionState, snap: ProviderSnapshot, now: number): SubscriptionState {
  let next: SubscriptionState = {
    ...clearDunning(state),
    status: "active",
    current_period_start: snap.current_start,
    current_period_end: snap.current_end,
    // 13B-06: a paid period ends any coupon-funded one.
    funded_by: null,
  };
  if (next.mandate_authenticated_at === null) next = { ...next, mandate_authenticated_at: iso(reqMs(snap.authenticated_at, now)) };
  // Out of order (the charge seen before the authentication): the trial that preceded the first charge is recorded.
  if (state.status === "incomplete") {
    const auth = ms(snap.authenticated_at);
    const startAt = ms(snap.start_at);
    if (auth !== null && startAt !== null && startAt > auth) {
      next = { ...next, trial_start: iso(auth), trial_end: iso(startAt), trial_consumed: true };
    }
  }
  return next;
}

function providerEvent(state: SubscriptionState, snap: ProviderSnapshot, now: number, cfg: LifecycleConfig): LifecycleResult {
  const s = state.status;
  if (s === "purged") return unchanged(state);
  const pay = snap.latest_payment;
  const paidMore = snap.paid_count > state.provider_paid_count;
  const effective: ProviderStatus = snap.status === "active" && snap.paid_count === 0 ? "authenticated" : snap.status;

  switch (effective) {
    case "authenticated": {
      if (s === "incomplete" && state.trial_eligible === false) return unchanged(state);
      if (s === "incomplete") return result(withProvider(startTrial(state, snap, now, cfg), snap), "T1", cfg);
      if (s === "trialing" && !state.cancel_at_period_end) {
        const startAt = ms(snap.start_at);
        const trialStart = reqMs(state.trial_start, now);
        if (startAt !== null && startAt > trialStart && startAt !== ms(state.trial_end) && startAt !== ms(state.funded_until ?? null)) {
          return result(withProvider({ ...state, trial_end: iso(startAt) }, snap), "RESCHEDULE", cfg);
        }
      }
      return unchanged(state);
    }

    case "active": {
      const end = ms(snap.current_end);
      if (end === null || snap.current_start === null) return unchanged(state);
      // After the owner cancelled, a provider `active` never extends or revives access (re-purchase stores a new subscription
      // and clears the cancel, 13B-05). A charge captured after the cancel (SUB §6.3 race) is reported once: nothing moves;
      // 13b-i alerts (D-16), 13B-07 refunds.
      if (state.cancel_source === "owner" && state.canceled_at !== null && s !== "incomplete") {
        if (paidMore && pay !== null && pay.status === "captured" && reqMs(pay.at, now) > reqMs(state.canceled_at, now)) {
          return {
            state: { ...state, provider_paid_count: snap.paid_count },
            transition: "CHARGE_AFTER_CANCEL",
            event_type: EVENT_TYPES.CHARGE_AFTER_CANCEL,
          };
        }
        return unchanged(state);
      }
      if (s === "incomplete" || s === "trialing") return result(withProvider(activate(state, snap, now), snap), "T2", cfg);
      if (s === "past_due") return result(withProvider(activate(state, snap, now), snap), "T4", cfg);
      if (s === "expired" || s === "archived") {
        // Late success (§6.3) / re-purchase (T8, T10): only a live period reactivates.
        if (end <= now) return unchanged(state);
        const revived = clearExpiry({ ...activate(state, snap, now), cancel_at_period_end: false, canceled_at: null, cancel_source: null, mandate_revoked_at: null });
        return result(withProvider(revived, snap), s === "expired" ? "T8" : "T10", cfg);
      }
      if (s === "active") {
        if (snap.current_end === state.current_period_end || ms(state.current_period_end) === end) return unchanged(state);
        if ((ms(state.current_period_end) ?? 0) > end) return unchanged(state);
        return result(withProvider(activate(state, snap, now), snap), "RENEW", cfg);
      }
      return unchanged(state);
    }

    case "pending": {
      if (s !== "trialing" && s !== "active") return unchanged(state);
      const since = pay !== null && pay.status === "failed" ? reqMs(pay.at, now) : now;
      const firstCharge = snap.paid_count === 0;
      const graceDays = firstCharge ? cfg.first_charge_grace_days : cfg.renewal_grace_days;
      const next: SubscriptionState = {
        ...state,
        status: "past_due",
        past_due_since: iso(since),
        grace_until: iso(since + graceDays * DAY),
        halted_at: null,
      };
      return result(withProvider(next, snap), "T3", cfg);
    }

    case "halted": {
      if (s !== "trialing" && s !== "active" && s !== "past_due") return unchanged(state);
      const since = state.past_due_since ?? (pay !== null && pay.status === "failed" ? pay.at : iso(now));
      const next = expire({ ...state, past_due_since: since, halted_at: iso(now) }, now, cfg);
      return { state: withProvider(next, snap), transition: "T5", event_type: EVENT_TYPES.T5 };
    }

    case "cancelled":
    case "completed": {
      if (s !== "trialing" && s !== "active" && s !== "past_due") return unchanged(state);
      const source: CancelSource = state.cancel_source ?? (effective === "completed" ? "provider" : "upi_app");
      const flagged: SubscriptionState = {
        ...state,
        cancel_at_period_end: true,
        canceled_at: state.canceled_at ?? iso(now),
        cancel_source: source,
        mandate_revoked_at: state.mandate_revoked_at ?? iso(now),
      };
      if (s === "past_due") {
        // Nothing is in flight any more (no retries after a cancel): access ends now.
        return { state: withProvider(expire(flagged, now, cfg), snap), transition: "T5", event_type: EVENT_TYPES.T5 };
      }
      const periodEnd = s === "trialing" ? ms(state.trial_end) : ms(state.current_period_end);
      if (periodEnd !== null && now >= periodEnd) {
        const t: Transition = s === "trialing" ? "T7" : "T6";
        return { state: withProvider(expire(flagged, periodEnd, cfg), snap), transition: t, event_type: EVENT_TYPES[t] };
      }
      const already =
        state.cancel_at_period_end && state.canceled_at !== null && state.mandate_revoked_at !== null && state.provider_status === snap.status;
      if (already) return unchanged(state);
      return result(withProvider(flagged, snap), "CANCEL", cfg);
    }

    default:
      // created, expired (an unauthorised link), paused, resumed: nothing to apply.
      return unchanged(state);
  }
}

/**
 * 13B-06 FUND (SUB §14.4): a free coupon period follows the end of the trial (or paid period) up to the deferred debit. Returns the
 * result when the rule applies (funded_until after the end), `unchanged` before the end, null when there is no funded period.
 */
function fund(state: SubscriptionState, end: number, now: number, cfg: LifecycleConfig): LifecycleResult | null {
  const funded = ms(state.funded_until ?? null);
  if (funded === null || funded <= end) return null;
  if (now < end) return unchanged(state);
  const next: SubscriptionState = {
    ...state,
    status: "active",
    current_period_start: iso(end),
    current_period_end: iso(funded),
    funded_by: "coupon",
    access_ends_at: iso(funded + cfg.buffer_hours * HOUR),
  };
  return { state: next, transition: "FUND", event_type: EVENT_TYPES.FUND };
}

function tickEvent(state: SubscriptionState, now: number, cfg: LifecycleConfig): LifecycleResult {
  const buffer = cfg.buffer_hours * HOUR;
  switch (state.status) {
    case "trialing": {
      const end = ms(state.trial_end);
      if (end === null) return unchanged(state);
      if (state.cancel_at_period_end) {
        return now >= end ? { state: expire(state, end, cfg), transition: "T7", event_type: EVENT_TYPES.T7 } : unchanged(state);
      }
      const funded = fund(state, end, now, cfg);
      if (funded) return funded;
      if (now < end + buffer) return unchanged(state);
      // T3 time rule: no charge by the anchor + buffer.
      const next: SubscriptionState = {
        ...state,
        status: "past_due",
        past_due_since: iso(end),
        grace_until: iso(end + cfg.first_charge_grace_days * DAY),
        halted_at: null,
      };
      return result(next, "T3", cfg);
    }
    case "active": {
      const end = ms(state.current_period_end);
      if (end === null) return unchanged(state);
      if (state.cancel_at_period_end) {
        return now >= end ? { state: expire(state, end, cfg), transition: "T6", event_type: EVENT_TYPES.T6 } : unchanged(state);
      }
      const funded = fund(state, end, now, cfg);
      if (funded) return funded;
      if (now < end + buffer) return unchanged(state);
      // 13B-06: the first debit after a coupon-funded period is a first charge (the first-charge grace).
      const firstCharge = state.funded_by === "coupon" && state.provider_paid_count === 0;
      const next: SubscriptionState = {
        ...state,
        status: "past_due",
        past_due_since: iso(end),
        grace_until: iso(end + (firstCharge ? cfg.first_charge_grace_days : cfg.renewal_grace_days) * DAY),
        halted_at: null,
      };
      return result(next, "T3", cfg);
    }
    case "past_due": {
      const ends = ms(accessEndsAt(state, cfg));
      if (ends === null || now < ends) return unchanged(state);
      return { state: expire(state, ends, cfg), transition: "T5", event_type: EVENT_TYPES.T5 };
    }
    case "expired": {
      const archiveAt = ms(state.archive_at) ?? (ms(state.expired_at) ?? now) + cfg.lock_window_days * DAY;
      if (now < archiveAt) return unchanged(state);
      return { state: { ...state, status: "archived", archived_at: iso(now) }, transition: "T9", event_type: EVENT_TYPES.T9 };
    }
    default:
      return unchanged(state);
  }
}

/**
 * The next stored state for `event` at `now`. Pure and total: an event that does not apply returns the state unchanged with
 * `transition: null`. The caller (apply_provider_state / lifecycle_tick) writes the row, the event row and the version bump.
 */
export function nextState(
  state: SubscriptionState,
  event: LifecycleEvent,
  now: Date,
  cfg: LifecycleConfig = DEFAULT_LIFECYCLE_CONFIG,
): LifecycleResult {
  const t = now.getTime();
  switch (event.kind) {
    case "provider":
      return providerEvent(state, event.snapshot, t, cfg);
    case "tick":
      return tickEvent(state, t, cfg);
    case "purge_approved": {
      const purgeAt = ms(state.purge_at);
      if (state.status !== "archived" || purgeAt === null || t < purgeAt || !event.notices_sent || !event.export_offered) {
        return unchanged(state);
      }
      return { state: { ...state, status: "purged", purged_at: iso(t) }, transition: "T11", event_type: EVENT_TYPES.T11 };
    }
    case "deletion_requested": {
      if (state.status === "purged" || state.status === "archived") return unchanged(state);
      const flagged: SubscriptionState = {
        ...state,
        cancel_at_period_end: true,
        canceled_at: state.canceled_at ?? iso(t),
        cancel_source: "owner",
      };
      const next = { ...expire(flagged, t, cfg), purge_at: iso(t + 7 * DAY) };
      return { state: next, transition: "T12", event_type: EVENT_TYPES.T12 };
    }
  }
}

/** The time rules the lifecycle job writes (T9 archive is the tenant.archive job's; it never changes access). */
const SETTLING_TRANSITIONS: ReadonlySet<Transition> = new Set<Transition>(["T3", "T5", "T6", "T7", "FUND"]);

/**
 * CLQ-23 (SUB §6.2, §6.3 T3): the state the clinic is really in at `now`: the stored row moved through every due time rule (the
 * tick, until nothing more is due). Access and the status shown are decided on it, so a lifecycle job that ran late (or not at all)
 * never shortens access: a trial past its anchor + buffer is past_due with the first-charge grace, never locked at the buffer.
 * SQL twin: `billing_internal.effective_state` (migration 000208); tests/billing/effective-state-cases.ts runs both.
 */
export function effectiveState(state: SubscriptionState, now: Date, cfg: LifecycleConfig = DEFAULT_LIFECYCLE_CONFIG): SubscriptionState {
  let current = state;
  // At most trialing → (FUND) active → past_due (T3) → expired (T5).
  for (let i = 0; i < 4; i++) {
    const step = nextState(current, { kind: "tick" }, now, cfg);
    if (step.transition === null || !SETTLING_TRANSITIONS.has(step.transition)) break;
    current = step.state;
  }
  return current;
}

export type AccessLevel = "full" | "locked" | "onboarding" | "none";

/**
 * SUB §6.2 + CLQ-23: the access level at `now` (SQL twin: `billing_internal.tenant_access_level`). `compUntil` is the platform's
 * comp flag (not part of the lifecycle state).
 */
export function accessLevelAt(
  state: SubscriptionState,
  now: Date,
  cfg: LifecycleConfig = DEFAULT_LIFECYCLE_CONFIG,
  compUntil: string | null = null,
): AccessLevel {
  const t = now.getTime();
  if (state.status === "purged") return "none";
  const comp = ms(compUntil);
  if (comp !== null && t < comp) return "full";
  if (state.status === "incomplete") return "onboarding";
  const inAccess = (s: SubscriptionState) => {
    const ends = ms(s.access_ends_at);
    return (s.status === "trialing" || s.status === "active" || s.status === "past_due") && ends !== null && t < ends;
  };
  if (inAccess(state)) return "full";
  if ((state.status === "trialing" || state.status === "active") && inAccess(effectiveState(state, now, cfg))) return "full";
  return "locked";
}

/** A blank `incomplete` row (what the tenants trigger creates). */
export function incompleteState(): SubscriptionState {
  return {
    status: "incomplete",
    trial_start: null,
    trial_end: null,
    current_period_start: null,
    current_period_end: null,
    access_ends_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    cancel_source: null,
    past_due_since: null,
    grace_until: null,
    halted_at: null,
    expired_at: null,
    archive_at: null,
    archived_at: null,
    purge_at: null,
    purged_at: null,
    trial_consumed: false,
    mandate_authenticated_at: null,
    mandate_revoked_at: null,
    provider_status: null,
    provider_paid_count: 0,
    funded_until: null,
    funded_by: null,
  };
}

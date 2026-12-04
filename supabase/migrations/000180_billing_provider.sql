-- Migration: 000180_billing_provider.sql (provisional number; the plan text says 000180, renumbered at merge, 13B-NOTES E-3)
-- V2-13b plan 13B-01 (SUB-03; SUBSCRIPTIONS_AND_PLANS.md §6.2, §6.3, §10.1; decisions D-1..D-6; threats T-13B-01, T-13B-03,
-- T-13B-11). Provider events move a clinic's subscription only through provider truth, once, in any order.
--
-- 1. tenant_subscriptions gains provider_status, provider_paid_count and provider_synced_at (expand only): the last provider
--    status applied, the paid-charge count it carried and the fetch time of the snapshot (the freshness key: an older snapshot
--    is a no-op).
-- 2. billing_internal.provider_webhook_events: one row per Razorpay event id (x-razorpay-event-id), PII-minimised payload (ids,
--    statuses, amounts, method kind), processing outcome. RLS on, no policy, no tenant access; the schema is not exposed through
--    the Data API, so only the functions below (and the service role through them) reach it. Payloads are nulled after 90 days
--    by the V2-13 retention sweep (deferred to the V2-13 merge, 13B-NOTES).
-- 3. billing_internal.provider_next_state(state, snapshot, cfg, p_now): the SQL twin of lib/billing/lifecycle.ts `nextState`
--    for provider snapshots (D-6). Pure (STABLE only because timestamptz renders through the session zone). Maps the provider
--    status plus the charge facts to T1-T8 (SUB §6.3) and maintains access_ends_at per the §6.2 table. One case table
--    (tests/billing/next-state-cases.ts) runs against both.
-- 4. billing_internal.snapshot_assert(snapshot): the snapshot shape (SNAPSHOT_INVALID).
-- 5. billing_internal.apply_provider_state(p_tenant, p_snapshot, p_event_id, p_now) (D-5): row lock, provider_subscription_id
--    cross-check against the stored mapping and notes.tenant_id (PROVIDER_SUBSCRIPTION_MISMATCH), freshness (older fetch or fewer
--    paid charges: no-op `stale`), next state, one UPDATE (version + 1), one subscription_events row (actor `provider`, the
--    event id, no PII), the event row marked processed; all in the caller's transaction. The billing/settings domain versions
--    move through the statement trigger of item 8.
-- 6. billing_internal.record_webhook_event(...): insert on conflict do nothing → `new` | `duplicate`; a new subscription.* /
--    payment.* / invoice.* event naming a subscription enqueues ONE tenant-less `billing.sync_subscription` job (dedupe key
--    `billing.sync:<subscription>:<event>`, SUB §10.1). Tenant-less on purpose: claim_jobs cancels the jobs of a clinic that is
--    not `full` (R-27), and an `incomplete` clinic is exactly the one T1 must reach. refund.* events are recorded for 13B-07
--    (no job kind yet); any other type is recorded, marked `ignored_event_type` and nothing is enqueued.
-- 7. billing_internal.sync_apply(p_snapshot, p_event_id, p_now): the job's entry: the tenant comes from the stored
--    provider_subscription_id only (never from notes); an unknown subscription or a refused snapshot marks the event and returns
--    an outcome instead of raising (the job is done, nothing moved). public.billing_webhook_record_system and
--    public.billing_sync_apply_system are the service-role entries (SECURITY INVOKER, service role and no session, as
--    reminder_scan_system).
-- 8. private.cv_tenant_subscriptions_update: statement trigger, a change of an access column bumps the clinic's `billing` and
--    `settings` versions once per transaction (09E R-18), so an open device learns the access change.
-- Every function: search_path '', REVOKE from PUBLIC/anon/authenticated, explicit GRANT (billing_internal: service_role only).
-- New P0001 reasons (lib/db/errors.ts): SNAPSHOT_INVALID, PROVIDER_SUBSCRIPTION_MISMATCH, WEBHOOK_EVENT_INVALID.

-- 1. --------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_subscriptions
    ADD COLUMN provider_status text CHECK (provider_status IS NULL OR provider_status IN
        ('created', 'authenticated', 'active', 'pending', 'halted', 'cancelled', 'completed', 'expired', 'paused', 'resumed')),
    ADD COLUMN provider_paid_count integer NOT NULL DEFAULT 0 CHECK (provider_paid_count >= 0),
    ADD COLUMN provider_synced_at timestamptz;
COMMENT ON COLUMN public.tenant_subscriptions.provider_synced_at IS
    '13B-01: fetch time of the last provider snapshot applied (billing_internal.apply_provider_state); an older snapshot is a no-op.';

-- 2. --------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.provider_webhook_events (
    event_id text PRIMARY KEY CHECK (event_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    provider text NOT NULL DEFAULT 'razorpay' CHECK (provider IN ('razorpay')),
    event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*){1,3}$' AND char_length(event_type) <= 64),
    provider_subscription_id text CHECK (provider_subscription_id IS NULL OR provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    received_at timestamptz NOT NULL DEFAULT now(),
    signature_valid boolean NOT NULL DEFAULT true,
    payload jsonb CHECK (payload IS NULL OR (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 8192)),
    processed_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error text CHECK (last_error IS NULL OR last_error ~ '^[A-Za-z0-9_.:-]{1,64}$')
);
CREATE INDEX idx_provider_webhook_events_subscription ON billing_internal.provider_webhook_events (provider_subscription_id, received_at);
CREATE INDEX idx_provider_webhook_events_received ON billing_internal.provider_webhook_events (received_at);
COMMENT ON TABLE billing_internal.provider_webhook_events IS
    '13B-01 (SUB §10.1): one row per Razorpay webhook event id (dedupe). PII-minimised payload (ids, statuses, amounts, method kind), nulled after 90 days by the retention sweep. No tenant access; written only by billing_internal functions.';
ALTER TABLE billing_internal.provider_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE billing_internal.provider_webhook_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE billing_internal.provider_webhook_events TO service_role;

-- 3. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.provider_next_state(p_state jsonb, p_snapshot jsonb, p_cfg jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_from text;
    v_raw text := p_snapshot ->> 'status';
    v_status text;
    v_paid integer := coalesce((p_snapshot ->> 'paid_count')::integer, 0);
    v_pay jsonb := CASE WHEN jsonb_typeof(p_snapshot -> 'latest_payment') = 'object' THEN p_snapshot -> 'latest_payment' END;
    v_pay_status text;
    v_pay_at timestamptz;
    v_auth timestamptz := (p_snapshot ->> 'authenticated_at')::timestamptz;
    v_start_at timestamptz := (p_snapshot ->> 'start_at')::timestamptz;
    v_cur_start timestamptz := (p_snapshot ->> 'current_start')::timestamptz;
    v_cur_end timestamptz := (p_snapshot ->> 'current_end')::timestamptz;
    v_buffer interval := make_interval(hours => coalesce((p_cfg ->> 'buffer_hours')::integer, 24));
    v_first integer := coalesce((p_cfg ->> 'first_charge_grace_days')::integer, 4);
    v_renewal integer := coalesce((p_cfg ->> 'renewal_grace_days')::integer, 7);
    v_trial_days integer := coalesce((p_cfg ->> 'trial_days')::integer, 14);
    v_lock integer := coalesce((p_cfg ->> 'lock_window_days')::integer, 30);
    v_purge integer := coalesce((p_cfg ->> 'purge_after_days')::integer, 180);
    v_t text;
    v_recompute boolean := false;
    v_t0 timestamptz;
    v_since timestamptz;
    v_end timestamptz;
    v_already boolean;
    v_paid_more boolean;
BEGIN
    s := jsonb_populate_record(NULL::public.tenant_subscriptions, p_state);
    s.provider_paid_count := coalesce(s.provider_paid_count, 0);
    s.cancel_at_period_end := coalesce(s.cancel_at_period_end, false);
    s.trial_consumed := coalesce(s.trial_consumed, false);
    v_from := s.status;
    IF v_pay IS NOT NULL THEN
        v_pay_status := v_pay ->> 'status';
        v_pay_at := (v_pay ->> 'at')::timestamptz;
    END IF;
    v_paid_more := v_paid > s.provider_paid_count;
    -- `active` without a paid charge is an authentication (Razorpay marks the immediate-start auth charge as the first cycle).
    v_status := CASE WHEN v_raw = 'active' AND v_paid = 0 THEN 'authenticated' ELSE v_raw END;

    IF v_from = 'purged' THEN
        v_t := NULL;

    ELSIF v_status = 'authenticated' THEN
        IF v_from = 'incomplete' THEN
            -- T1: trial_end is the provider's first charge (start_at), else the SUB §4 anchor (IST date + trial days, 10:00 IST).
            v_t0 := coalesce(v_auth, p_now);
            s.status := 'trialing';
            s.trial_start := v_t0;
            s.trial_end := CASE WHEN v_start_at > v_t0 THEN v_start_at
                                ELSE (((v_t0 AT TIME ZONE 'Asia/Kolkata')::date + v_trial_days) + time '10:00') AT TIME ZONE 'Asia/Kolkata' END;
            s.trial_consumed := true;
            s.cancel_at_period_end := false;
            s.canceled_at := NULL;
            s.cancel_source := NULL;
            s.mandate_authenticated_at := coalesce(s.mandate_authenticated_at, v_t0);
            s.mandate_revoked_at := NULL;
            v_t := 'T1';
            v_recompute := true;
        ELSIF v_from = 'trialing' AND NOT s.cancel_at_period_end
              AND v_start_at IS NOT NULL AND v_start_at > coalesce(s.trial_start, p_now)
              AND v_start_at IS DISTINCT FROM s.trial_end THEN
            s.trial_end := v_start_at;
            v_t := 'RESCHEDULE';
            v_recompute := true;
        END IF;

    ELSIF v_status = 'active' THEN
        IF v_cur_end IS NOT NULL AND v_cur_start IS NOT NULL THEN
            IF s.cancel_source = 'owner' AND s.canceled_at IS NOT NULL AND v_from <> 'incomplete' THEN
                -- After the owner cancelled, `active` never extends or revives access (re-purchase stores a new subscription
                -- and clears the cancel, 13B-05). A charge after the cancel (SUB §6.3 race) is reported once; nothing moves
                -- (13b-i: the event for the alert, D-16).
                IF v_paid_more AND v_pay_status = 'captured' AND coalesce(v_pay_at, p_now) > s.canceled_at THEN
                    s.provider_paid_count := v_paid;
                    v_t := 'CHARGE_AFTER_CANCEL';
                END IF;
            ELSIF v_from IN ('incomplete', 'trialing', 'past_due')
                  OR (v_from IN ('expired', 'archived') AND v_cur_end > p_now)
                  OR (v_from = 'active' AND v_cur_end > coalesce(s.current_period_end, '-infinity'::timestamptz)) THEN
                v_t := CASE v_from WHEN 'incomplete' THEN 'T2' WHEN 'trialing' THEN 'T2' WHEN 'past_due' THEN 'T4'
                                   WHEN 'expired' THEN 'T8' WHEN 'archived' THEN 'T10' ELSE 'RENEW' END;
                IF v_from = 'incomplete' AND v_auth IS NOT NULL AND v_start_at IS NOT NULL AND v_start_at > v_auth THEN
                    -- Out of order (the charge seen before the authentication): the trial that preceded it is recorded.
                    s.trial_start := v_auth;
                    s.trial_end := v_start_at;
                    s.trial_consumed := true;
                END IF;
                s.status := 'active';
                s.current_period_start := v_cur_start;
                s.current_period_end := v_cur_end;
                s.past_due_since := NULL;
                s.grace_until := NULL;
                s.halted_at := NULL;
                s.mandate_authenticated_at := coalesce(s.mandate_authenticated_at, v_auth, p_now);
                IF v_from IN ('expired', 'archived') THEN
                    s.cancel_at_period_end := false;
                    s.canceled_at := NULL;
                    s.cancel_source := NULL;
                    s.mandate_revoked_at := NULL;
                    s.expired_at := NULL;
                    s.archive_at := NULL;
                    s.archived_at := NULL;
                    s.purge_at := NULL;
                END IF;
                v_recompute := true;
            END IF;
        END IF;

    ELSIF v_status = 'pending' THEN
        IF v_from IN ('trialing', 'active') THEN
            v_since := CASE WHEN v_pay_status = 'failed' THEN coalesce(v_pay_at, p_now) ELSE p_now END;
            s.status := 'past_due';
            s.past_due_since := v_since;
            s.grace_until := v_since + make_interval(days => CASE WHEN v_paid = 0 THEN v_first ELSE v_renewal END);
            s.halted_at := NULL;
            v_t := 'T3';
            v_recompute := true;
        END IF;

    ELSIF v_status = 'halted' THEN
        IF v_from IN ('trialing', 'active', 'past_due') THEN
            s.past_due_since := coalesce(s.past_due_since, CASE WHEN v_pay_status = 'failed' THEN v_pay_at END, p_now);
            s.halted_at := p_now;
            s.status := 'expired';
            s.expired_at := p_now;
            s.access_ends_at := p_now;
            s.archive_at := p_now + make_interval(days => v_lock);
            s.purge_at := p_now + make_interval(days => v_purge);
            v_t := 'T5';
        END IF;

    ELSIF v_status IN ('cancelled', 'completed') THEN
        IF v_from IN ('trialing', 'active', 'past_due') THEN
            v_already := s.cancel_at_period_end AND s.canceled_at IS NOT NULL AND s.mandate_revoked_at IS NOT NULL
                         AND s.provider_status IS NOT DISTINCT FROM v_raw;
            s.cancel_at_period_end := true;
            s.canceled_at := coalesce(s.canceled_at, p_now);
            s.cancel_source := coalesce(s.cancel_source, CASE WHEN v_status = 'completed' THEN 'provider' ELSE 'upi_app' END);
            s.mandate_revoked_at := coalesce(s.mandate_revoked_at, p_now);
            v_end := CASE WHEN v_from = 'trialing' THEN s.trial_end WHEN v_from = 'active' THEN s.current_period_end ELSE p_now END;
            IF v_from = 'past_due' OR (v_end IS NOT NULL AND p_now >= v_end) THEN
                v_end := CASE WHEN v_from = 'past_due' THEN p_now ELSE v_end END;
                s.status := 'expired';
                s.expired_at := v_end;
                s.access_ends_at := v_end;
                s.archive_at := v_end + make_interval(days => v_lock);
                s.purge_at := v_end + make_interval(days => v_purge);
                v_t := CASE v_from WHEN 'trialing' THEN 'T7' WHEN 'active' THEN 'T6' ELSE 'T5' END;
            ELSIF NOT v_already THEN
                v_t := 'CANCEL';
                v_recompute := true;
            END IF;
        END IF;
    END IF;
    -- created, expired (an unauthorised link), paused, resumed: nothing to apply.

    IF v_t IS NULL THEN
        RETURN jsonb_build_object('state', p_state, 'transition', NULL, 'event_type', NULL);
    END IF;

    IF v_t <> 'CHARGE_AFTER_CANCEL' THEN
        s.provider_status := v_raw;
        s.provider_paid_count := greatest(s.provider_paid_count, v_paid);
    END IF;
    IF v_recompute THEN
        -- SUB §6.2: the access_ends_at table.
        s.access_ends_at := CASE s.status
            WHEN 'trialing' THEN CASE WHEN s.cancel_at_period_end THEN s.trial_end ELSE s.trial_end + v_buffer END
            WHEN 'active' THEN CASE WHEN s.cancel_at_period_end THEN s.current_period_end ELSE s.current_period_end + v_buffer END
            WHEN 'past_due' THEN least(s.grace_until, s.halted_at)
            ELSE s.access_ends_at END;
    END IF;

    RETURN jsonb_build_object(
        'state', to_jsonb(s),
        'transition', v_t,
        'event_type', CASE v_t
            WHEN 'T1' THEN 'trial.started' WHEN 'T2' THEN 'subscription.activated' WHEN 'T3' THEN 'payment.failed'
            WHEN 'T4' THEN 'payment.recovered' WHEN 'T5' THEN 'subscription.halted' WHEN 'T6' THEN 'subscription.ended'
            WHEN 'T7' THEN 'trial.ended' WHEN 'T8' THEN 'subscription.reactivated' WHEN 'T10' THEN 'subscription.restored'
            WHEN 'CANCEL' THEN 'subscription.cancel_scheduled' WHEN 'RENEW' THEN 'subscription.renewed'
            WHEN 'RESCHEDULE' THEN 'trial.rescheduled' WHEN 'CHARGE_AFTER_CANCEL' THEN 'payment.after_cancel' END);
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.provider_next_state(jsonb, jsonb, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.provider_next_state(jsonb, jsonb, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.provider_next_state(jsonb, jsonb, jsonb, timestamptz) IS
    '13B-01 (D-6): the SQL twin of lib/billing/lifecycle.ts nextState for provider snapshots. Pure: {state, transition, event_type}; transition NULL = nothing to apply.';

-- 4. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.snapshot_assert(p_snapshot jsonb)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_ts timestamptz;
    v_start timestamptz;
    v_end timestamptz;
    v_key text;
    v_pay jsonb;
    v_mandate jsonb;
BEGIN
    IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' OR octet_length(p_snapshot::text) > 8192
       OR p_snapshot ->> 'provider' IS DISTINCT FROM 'razorpay'
       OR coalesce(p_snapshot ->> 'subscription_id', '') !~ '^[A-Za-z0-9_]{1,64}$'
       OR NOT (coalesce(p_snapshot ->> 'status', '') = ANY (ARRAY['created', 'authenticated', 'active', 'pending', 'halted',
                                                                  'cancelled', 'completed', 'expired', 'paused', 'resumed']))
       OR jsonb_typeof(p_snapshot -> 'paid_count') IS DISTINCT FROM 'number'
       OR (p_snapshot ->> 'paid_count') !~ '^[0-9]{1,6}$'
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL
           AND (p_snapshot ->> 'tenant_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
       OR (p_snapshot ->> 'plan_id' IS NOT NULL AND (p_snapshot ->> 'plan_id') !~ '^[A-Za-z0-9_]{1,64}$') THEN
        RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    BEGIN
        v_ts := (p_snapshot ->> 'fetched_at')::timestamptz;
        IF v_ts IS NULL OR v_ts = 'infinity'::timestamptz OR v_ts = '-infinity'::timestamptz THEN
            RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        FOREACH v_key IN ARRAY ARRAY['authenticated_at', 'start_at', 'current_start', 'current_end', 'charge_at', 'ended_at'] LOOP
            v_ts := (p_snapshot ->> v_key)::timestamptz;
        END LOOP;
        v_start := (p_snapshot ->> 'current_start')::timestamptz;
        v_end := (p_snapshot ->> 'current_end')::timestamptz;
        IF v_start IS NOT NULL AND v_end IS NOT NULL AND v_end <= v_start THEN
            RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF jsonb_typeof(p_snapshot -> 'latest_payment') = 'object' THEN
            v_pay := p_snapshot -> 'latest_payment';
            IF coalesce(v_pay ->> 'id', '') !~ '^[A-Za-z0-9_]{1,64}$'
               OR NOT (coalesce(v_pay ->> 'status', '') = ANY (ARRAY['created', 'authorized', 'captured', 'failed', 'refunded']))
               OR coalesce(v_pay ->> 'amount_paise', '') !~ '^[0-9]{1,12}$'
               OR (v_pay ->> 'at')::timestamptz IS NULL THEN
                RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        ELSIF p_snapshot ? 'latest_payment' AND jsonb_typeof(p_snapshot -> 'latest_payment') <> 'null' THEN
            RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF jsonb_typeof(p_snapshot -> 'mandate') = 'object' THEN
            v_mandate := p_snapshot -> 'mandate';
            IF NOT (coalesce(v_mandate ->> 'method', '') IN ('upi', 'card'))
               OR length(v_mandate ->> 'display') > 64 THEN
                RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        ELSIF p_snapshot ? 'mandate' AND jsonb_typeof(p_snapshot -> 'mandate') <> 'null' THEN
            RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    EXCEPTION WHEN data_exception THEN
        RAISE 'SNAPSHOT_INVALID' USING ERRCODE = 'P0001';
    END;
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.snapshot_assert(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.snapshot_assert(jsonb) TO service_role;
COMMENT ON FUNCTION billing_internal.snapshot_assert(jsonb) IS
    '13B-01: refuses (SNAPSHOT_INVALID) a provider snapshot that is not the lib/billing/snapshot.ts shape.';

-- Marks one webhook event's processing outcome (no-op for a NULL or unknown id).
CREATE FUNCTION billing_internal.webhook_event_finish(p_event_id text, p_error text, p_now timestamptz)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE billing_internal.provider_webhook_events e
       SET processed_at = coalesce(p_now, now()),
           attempts = e.attempts + 1,
           last_error = CASE WHEN p_error IS NULL THEN NULL
                             WHEN p_error ~ '^[A-Za-z0-9_.:-]{1,64}$' THEN p_error ELSE 'invalid_error_code' END
     WHERE p_event_id IS NOT NULL AND e.event_id = p_event_id;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.webhook_event_finish(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.webhook_event_finish(text, text, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.webhook_event_finish(text, text, timestamptz) IS
    '13B-01: the processing outcome of one provider webhook event (processed_at, attempts, a machine code or NULL).';

-- 5. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.apply_provider_state(p_tenant uuid, p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_sub public.tenant_subscriptions;
    v_new public.tenant_subscriptions;
    v_fetched timestamptz;
    v_paid integer;
    v_price uuid;
    v_cfg jsonb;
    v_res jsonb;
    v_t text;
    v_version integer;
BEGIN
    IF p_now IS NULL OR p_tenant IS NULL OR (p_event_id IS NOT NULL AND p_event_id !~ '^[A-Za-z0-9_-]{1,64}$') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    v_fetched := (p_snapshot ->> 'fetched_at')::timestamptz;
    v_paid := (p_snapshot ->> 'paid_count')::integer;

    -- Lock, then compare (09E shared rule): concurrent applies of one clinic serialise here.
    SELECT * INTO v_sub FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- Provider truth belongs to the clinic whose stored mapping names it; notes.tenant_id is only a cross-check (SUB §10.1).
    IF v_sub.provider_subscription_id IS NULL
       OR v_sub.provider_subscription_id IS DISTINCT FROM (p_snapshot ->> 'subscription_id')
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL AND (p_snapshot ->> 'tenant_id') <> p_tenant::text) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    -- Freshness: an older fetch, or one with fewer paid charges than already applied, changes nothing.
    IF (v_sub.provider_synced_at IS NOT NULL AND v_fetched < v_sub.provider_synced_at) OR v_paid < v_sub.provider_paid_count THEN
        PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
        RETURN jsonb_build_object('outcome', 'stale', 'status', v_sub.status, 'version', v_sub.version);
    END IF;

    v_price := coalesce(v_sub.plan_price_id,
        (SELECT pp.id FROM public.plan_prices pp
          WHERE pp.provider = 'razorpay' AND pp.provider_plan_id = (p_snapshot ->> 'plan_id')));
    SELECT jsonb_build_object(
               'buffer_hours', coalesce(ps.pending_charge_buffer_hours, 24),
               'lock_window_days', coalesce(ps.lock_window_days, 30),
               'purge_after_days', coalesce(ps.purge_after_days, 180),
               'first_charge_grace_days', coalesce(pl.first_charge_grace_days, 4),
               'renewal_grace_days', coalesce(pl.renewal_grace_days, 7),
               'trial_days', coalesce(nullif(pl.trial_days, 0), 14))
      INTO v_cfg
      FROM (SELECT 1) one
      LEFT JOIN public.platform_settings ps ON ps.id
      LEFT JOIN public.plan_prices pp ON pp.id = v_price
      LEFT JOIN public.plans pl ON pl.id = pp.plan_id;

    v_res := billing_internal.provider_next_state(to_jsonb(v_sub), p_snapshot, v_cfg, p_now);
    v_t := v_res ->> 'transition';
    IF v_t IS NULL THEN
        PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
        RETURN jsonb_build_object('outcome', 'noop', 'status', v_sub.status, 'version', v_sub.version);
    END IF;
    v_new := jsonb_populate_record(NULL::public.tenant_subscriptions, v_res -> 'state');

    UPDATE public.tenant_subscriptions s
       SET status = v_new.status,
           plan_price_id = coalesce(s.plan_price_id, v_price),
           trial_start = v_new.trial_start,
           trial_end = v_new.trial_end,
           current_period_start = v_new.current_period_start,
           current_period_end = v_new.current_period_end,
           access_ends_at = v_new.access_ends_at,
           cancel_at_period_end = v_new.cancel_at_period_end,
           canceled_at = v_new.canceled_at,
           cancel_source = v_new.cancel_source,
           past_due_since = v_new.past_due_since,
           grace_until = v_new.grace_until,
           halted_at = v_new.halted_at,
           expired_at = v_new.expired_at,
           archive_at = v_new.archive_at,
           archived_at = v_new.archived_at,
           purge_at = v_new.purge_at,
           trial_consumed = v_new.trial_consumed,
           mandate_authenticated_at = v_new.mandate_authenticated_at,
           mandate_revoked_at = v_new.mandate_revoked_at,
           mandate_method = coalesce(p_snapshot -> 'mandate' ->> 'method', s.mandate_method),
           mandate_display = coalesce(p_snapshot -> 'mandate' ->> 'display', s.mandate_display),
           provider_status = v_new.provider_status,
           provider_paid_count = v_new.provider_paid_count,
           provider_synced_at = greatest(coalesce(s.provider_synced_at, v_fetched), v_fetched),
           version = s.version + 1,
           updated_at = p_now
     WHERE s.tenant_id = p_tenant
    RETURNING s.version INTO v_version;

    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, provider_event_id,
                                            payload, occurred_at)
    VALUES (p_tenant, 'base', v_res ->> 'event_type', v_sub.status, v_new.status, 'provider', p_event_id,
            jsonb_build_object('transition', v_t, 'provider_status', p_snapshot ->> 'status', 'paid_count', v_paid),
            p_now);

    PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
    RETURN jsonb_build_object('outcome', 'applied', 'transition', v_t, 'from_status', v_sub.status, 'status', v_new.status,
                              'version', v_version);
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz) IS
    '13B-01 (D-5): applies one provider snapshot to the clinic under the row lock: mapping cross-check, freshness, provider_next_state, version + 1, one subscription_events row, the event marked processed. Returns {outcome: applied|noop|stale, ...}.';

-- 6. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.record_webhook_event(
    p_event_id text,
    p_event_type text,
    p_subscription_id text,
    p_payload jsonb,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inserted text;
    v_job uuid;
BEGIN
    IF p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,64}$'
       OR p_event_type IS NULL OR p_event_type !~ '^[a-z][a-z_]*(\.[a-z][a-z_]*){1,3}$' OR char_length(p_event_type) > 64
       OR (p_subscription_id IS NOT NULL AND p_subscription_id !~ '^[A-Za-z0-9_]{1,64}$')
       OR (p_payload IS NOT NULL AND (jsonb_typeof(p_payload) <> 'object' OR octet_length(p_payload::text) > 8192)) THEN
        RAISE 'WEBHOOK_EVENT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO billing_internal.provider_webhook_events (event_id, event_type, provider_subscription_id, payload, received_at)
    VALUES (p_event_id, p_event_type, p_subscription_id, p_payload, coalesce(p_now, now()))
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id INTO v_inserted;
    IF v_inserted IS NULL THEN
        RETURN jsonb_build_object('status', 'duplicate', 'enqueued', false);
    END IF;

    IF p_event_type ~ '^(subscription|payment|invoice)\.' THEN
        IF p_subscription_id IS NULL THEN
            PERFORM billing_internal.webhook_event_finish(p_event_id, 'no_subscription', p_now);
            RETURN jsonb_build_object('status', 'new', 'enqueued', false);
        END IF;
        -- Event as a trigger, API as truth: the job fetches the subscription and applies it (SUB §10.1).
        v_job := ops.enqueue_job('billing.sync_subscription', NULL,
                                 jsonb_build_object('subscription_id', p_subscription_id, 'event_id', p_event_id),
                                 'billing.sync:' || p_subscription_id || ':' || p_event_id, now(), 8);
        RETURN jsonb_build_object('status', 'new', 'enqueued', true, 'job_id', v_job);
    ELSIF p_event_type ~ '^refund\.' THEN
        -- Recorded unprocessed; 13B-07 adds billing.sync_refund and picks these up.
        RETURN jsonb_build_object('status', 'new', 'enqueued', false);
    END IF;

    PERFORM billing_internal.webhook_event_finish(p_event_id, 'ignored_event_type', p_now);
    RETURN jsonb_build_object('status', 'new', 'enqueued', false);
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.record_webhook_event(text, text, text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.record_webhook_event(text, text, text, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.record_webhook_event(text, text, text, jsonb, timestamptz) IS
    '13B-01 (SUB §10.1): records one verified Razorpay event (insert on conflict do nothing: new | duplicate) and enqueues one tenant-less billing.sync_subscription job for a new subscription/payment/invoice event naming a subscription.';

-- 7. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.sync_apply(p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_tenant uuid;
BEGIN
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    SELECT s.tenant_id INTO v_tenant
      FROM public.tenant_subscriptions s
     WHERE s.provider = 'razorpay' AND s.provider_subscription_id = (p_snapshot ->> 'subscription_id');
    IF NOT FOUND THEN
        PERFORM billing_internal.webhook_event_finish(p_event_id, 'subscription_unknown', p_now);
        RETURN jsonb_build_object('outcome', 'unknown_subscription');
    END IF;
    BEGIN
        RETURN billing_internal.apply_provider_state(v_tenant, p_snapshot, p_event_id, p_now);
    EXCEPTION WHEN sqlstate 'P0001' THEN
        -- A refused snapshot (mapping mismatch): nothing moved; the event records why and the job is done.
        PERFORM billing_internal.webhook_event_finish(p_event_id, left(SQLERRM, 64), p_now);
        RETURN jsonb_build_object('outcome', 'refused', 'reason', left(SQLERRM, 64));
    END;
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.sync_apply(jsonb, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.sync_apply(jsonb, text, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.sync_apply(jsonb, text, timestamptz) IS
    '13B-01: the billing.sync_subscription job''s apply: the clinic from the stored provider_subscription_id only, then apply_provider_state; an unknown or refused snapshot marks the event and returns an outcome.';

CREATE FUNCTION public.billing_webhook_record_system(p_event_id text, p_event_type text, p_subscription_id text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN billing_internal.record_webhook_event(p_event_id, p_event_type, p_subscription_id, p_payload, now());
END;
$$;
REVOKE ALL ON FUNCTION public.billing_webhook_record_system(text, text, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.billing_webhook_record_system(text, text, text, jsonb) TO service_role;
COMMENT ON FUNCTION public.billing_webhook_record_system(text, text, text, jsonb) IS
    '13B-01: the Razorpay webhook route''s entry (service role, no session), after the signature check: billing_internal.record_webhook_event at now().';

CREATE FUNCTION public.billing_sync_apply_system(p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The billing clock (TEST_NOW in the local tiers travels months ahead); never an arbitrary instant.
    IF p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN billing_internal.sync_apply(p_snapshot, p_event_id, p_now);
END;
$$;
REVOKE ALL ON FUNCTION public.billing_sync_apply_system(jsonb, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.billing_sync_apply_system(jsonb, text, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_sync_apply_system(jsonb, text, timestamptz) IS
    '13B-01: the billing.sync_subscription job''s entry (service role, no session): billing_internal.sync_apply at the billing clock (p_now within -1 day..+400 days of now()).';

-- 8. --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.cv_tenant_subscriptions_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_ids uuid[];
BEGIN
    SELECT array_agg(DISTINCT n.tenant_id ORDER BY n.tenant_id) INTO v_ids
      FROM new_rows n JOIN old_rows o ON o.tenant_id = n.tenant_id
     WHERE o.status IS DISTINCT FROM n.status
        OR o.access_ends_at IS DISTINCT FROM n.access_ends_at
        OR o.comp_until IS DISTINCT FROM n.comp_until
        OR o.cancel_at_period_end IS DISTINCT FROM n.cancel_at_period_end
        OR o.trial_end IS DISTINCT FROM n.trial_end
        OR o.current_period_end IS DISTINCT FROM n.current_period_end
        OR o.grace_until IS DISTINCT FROM n.grace_until
        OR o.plan_price_id IS DISTINCT FROM n.plan_price_id;
    PERFORM private.clinic_bump(v_ids, 'billing');
    PERFORM private.clinic_bump(v_ids, 'settings');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.cv_tenant_subscriptions_update() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.cv_tenant_subscriptions_update() IS
    '13B-01 (09E R-18): statement trigger: tenant_subscriptions update of an access column (status, access_ends_at, comp_until, cancel flag, trial/period end, grace, price) -> billing and settings, once per transaction.';
CREATE TRIGGER tenant_subscriptions_clinic_version_update AFTER UPDATE ON public.tenant_subscriptions
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
    EXECUTE FUNCTION private.cv_tenant_subscriptions_update();

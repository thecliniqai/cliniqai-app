-- Migration: 000208_clq23_grace_no_early_lock.sql
-- CLQ-23 (PO 2026-12-14; SUBSCRIPTIONS_AND_PLANS.md §6.2, §6.3 T3/T4/T5/T8, §8.2): no lock without the grace period, and the
-- owner's pay-now path.
--
-- Root cause (staging, 13 Dec): a trialing clinic's access_ends_at is trial_end + pending_charge_buffer_hours (set in advance by
-- every transition RPC), while the T3 time rule (trialing/active with no charge by anchor + buffer → past_due, grace_until =
-- anchor + first_charge_grace_days) was applied only by the billing.tick job (billing_internal.lifecycle_tick). tenant_access_level
-- read `p_now < access_ends_at` on the stored row, so with the job late the clinic locked at anchor + 24 h, with its status still
-- `trialing` ("Free trial"), instead of getting the 4-day grace. Access depended on a job having run, which §6.2 forbids.
--
-- 1. billing_internal.effective_state(state, cfg, now): the stored row moved through every due time rule (the tick twin,
--    tick_next_state, applied until nothing more is due: T3, T5, T6, T7, FUND). Pure; the TypeScript twin is
--    lib/billing/lifecycle.ts effectiveState (tests/billing/effective-state-cases.ts runs both).
-- 2. billing_internal.tenant_access_level: unchanged fast path (status trialing/active/past_due and now < access_ends_at → full);
--    a trialing/active row past its access_ends_at is decided on its effective state, so a late job never shortens access. Every
--    caller (RLS helpers, guards, my_tenant_access, tenant_access_for_system, jobs) goes through this one function.
-- 3. resolve_entitlement: a stale `trialing` row whose effective state is past_due gets the base plan, not the trial plan.
-- 4. billing_internal.lifecycle_settle(tenant, now): writes the due time transitions of ONE clinic (the lifecycle_tick body for one
--    row, with events), so the owner commands act on the real state (a stale trialing row past grace is `expired` before a
--    re-purchase). Called first by billing_owner_command_system.
-- 5. public.my_billing_overview: status, grace and access dates from the effective state ("Payment due", not "Free trial"), plus
--    past_due_since / expired_at and the price's plan name (amount due = the price the pay-now checkout charges).
-- 6. Pay now and restart AutoPay, idempotent (a double click gives one provider subscription): billing_internal.owner_billing_requests
--    (one row per clinic) holds the client_request_id claimed BEFORE the provider subscription is created; a repeat of the same
--    request, or any request while a checkout is open, gets the existing pending subscription back. The same row throttles the
--    owner's "Check payment status" (one provider fetch per clinic per 10 s).
-- 7. complete_replacement from a past_due clinic applies the new subscription's snapshot at once (T4: the immediate first charge
--    restores access without waiting for the webhook), and billing_internal.sync_apply completes a PENDING replacement when the
--    provider's webhook (or the owner's status check) arrives for it (the browser closed before the checkout handler ran).
-- Synthetic data only. Proof: supabase/tests/database/clq23_grace_no_early_lock.test.sql, billing_access.test.sql (updated cases),
-- tests/billing/effective-state-*.spec.ts, tests/e2e/billing/payment-due.spec.ts.

-- 1. -----------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.effective_state(p_state jsonb, p_cfg jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_state jsonb := p_state;
    v_res jsonb;
    i integer;
BEGIN
    -- At most trialing → (FUND) active → past_due (T3) → expired (T5): four steps.
    FOR i IN 1..4 LOOP
        v_res := billing_internal.tick_next_state(v_state, p_cfg, p_now);
        EXIT WHEN (v_res ->> 'transition') IS NULL OR (v_res ->> 'transition') NOT IN ('T3', 'T5', 'T6', 'T7', 'FUND');
        v_state := v_res -> 'state';
    END LOOP;
    RETURN v_state;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.effective_state(jsonb, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.effective_state(jsonb, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.effective_state(jsonb, jsonb, timestamptz) IS
    'CLQ-23: the subscription state with every due time rule applied (tick_next_state until no T3/T5/T6/T7/FUND is due). Pure. TypeScript twin: lib/billing/lifecycle.ts effectiveState.';

-- 2. -----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.tenant_access_level(p_tenant uuid, p_now timestamptz)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    e jsonb;
BEGIN
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF s.status = 'purged' THEN
        RETURN 'none';
    END IF;
    IF s.comp_until IS NOT NULL AND p_now < s.comp_until THEN
        RETURN 'full';
    END IF;
    IF s.status = 'incomplete' THEN
        RETURN 'onboarding';
    END IF;
    IF s.status IN ('trialing', 'active', 'past_due') AND p_now < s.access_ends_at THEN
        RETURN 'full';
    END IF;
    -- CLQ-23: a trialing/active row past its access_ends_at is decided on its effective state (the T3 time rule gives the grace
    -- even when billing.tick has not run); past_due, expired and archived rows are already their own effective state for access.
    IF s.status IN ('trialing', 'active') THEN
        e := billing_internal.effective_state(to_jsonb(s), billing_internal.lifecycle_cfg(p_tenant), p_now);
        IF (e ->> 'status') IN ('trialing', 'active', 'past_due') AND p_now < (e ->> 'access_ends_at')::timestamptz THEN
            RETURN 'full';
        END IF;
    END IF;
    RETURN 'locked';
END;
$$;
COMMENT ON FUNCTION billing_internal.tenant_access_level(uuid, timestamptz) IS
    'SUB §6.2 + CLQ-23: none (purged) / full (comp, or trialing/active/past_due before access_ends_at, or a stale trialing/active row whose effective state is still in access: the grace never waits for billing.tick) / onboarding (incomplete) / locked; NULL without a row.';

-- 3. -----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.resolve_entitlement(
    p_tenant uuid,
    p_key text,
    p_now timestamptz,
    OUT enabled boolean,
    OUT limit_value bigint
)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_status text;
    v_plan uuid;
    v_trial_plan uuid;
BEGIN
    enabled := false;
    limit_value := 0;

    -- (1) access level full
    IF billing_internal.tenant_access_level(p_tenant, p_now) IS DISTINCT FROM 'full' THEN
        RETURN;
    END IF;

    -- (2) an unexpired override wins
    SELECT o.enabled, o.limit_value INTO enabled, limit_value
      FROM public.tenant_entitlement_overrides o
     WHERE o.tenant_id = p_tenant
       AND o.key = p_key
       AND (o.expires_at IS NULL OR p_now < o.expires_at);
    IF FOUND THEN
        limit_value := CASE WHEN enabled THEN coalesce(limit_value, 0) ELSE 0 END;
        RETURN;
    END IF;
    enabled := false;
    limit_value := 0;

    -- (3)/(4) the trial plan while trialing, else the base plan (through plan_price_id)
    SELECT s.status, pp.plan_id, p.trial_plan_id INTO v_status, v_plan, v_trial_plan
      FROM public.tenant_subscriptions s
      JOIN public.plan_prices pp ON pp.id = s.plan_price_id
      JOIN public.plans p ON p.id = pp.plan_id
     WHERE s.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    -- CLQ-23: a trial whose time rule has run out (effective past_due) is no longer a trial, whether or not billing.tick ran.
    IF v_status = 'trialing' THEN
        v_status := billing_internal.effective_state(
            (SELECT to_jsonb(s) FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant),
            billing_internal.lifecycle_cfg(p_tenant), p_now) ->> 'status';
    END IF;
    IF v_status = 'trialing' AND v_trial_plan IS NOT NULL THEN
        v_plan := v_trial_plan;
    END IF;

    SELECT coalesce(bool_or(pe.enabled), false),
           coalesce(max(CASE WHEN pe.enabled THEN coalesce(pe.limit_value, 0) ELSE 0 END), 0)
      INTO enabled, limit_value
      FROM public.plan_entitlements pe
     WHERE pe.plan_id = v_plan
       AND pe.key = p_key;
END;
$$;

-- 4. -----------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.lifecycle_settle(p_tenant uuid, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_res jsonb;
    v_new public.tenant_subscriptions;
    v_t text;
    v_out jsonb := '[]'::jsonb;
    i integer;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR i IN 1..4 LOOP
        SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
        EXIT WHEN NOT FOUND;
        v_res := billing_internal.tick_next_state(to_jsonb(s), billing_internal.lifecycle_cfg(p_tenant), p_now);
        v_t := v_res ->> 'transition';
        EXIT WHEN v_t IS NULL OR v_t NOT IN ('T3', 'T5', 'T6', 'T7', 'FUND');
        v_new := jsonb_populate_record(NULL::public.tenant_subscriptions, v_res -> 'state');
        -- The lifecycle_tick write (000192), for this one clinic.
        UPDATE public.tenant_subscriptions t
           SET status = v_new.status, past_due_since = v_new.past_due_since, grace_until = v_new.grace_until,
               halted_at = v_new.halted_at, expired_at = v_new.expired_at, access_ends_at = v_new.access_ends_at,
               archive_at = v_new.archive_at, purge_at = v_new.purge_at,
               current_period_start = v_new.current_period_start, current_period_end = v_new.current_period_end,
               funded_by = v_new.funded_by, version = t.version + 1, updated_at = p_now
         WHERE t.tenant_id = s.tenant_id AND t.status = s.status AND t.version = s.version;
        EXIT WHEN NOT FOUND;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (s.tenant_id, 'base', v_res ->> 'event_type', s.status, v_new.status, 'system',
                jsonb_build_object('transition', v_t, 'rule', 'time', 'settled', true,
                                   'comp', s.comp_until IS NOT NULL AND s.comp_until > p_now)
                || CASE WHEN v_t = 'FUND' THEN jsonb_build_object('funded_until', v_new.funded_until) ELSE '{}'::jsonb END, p_now);
        v_out := v_out || jsonb_build_object('transition', v_t, 'from', s.status, 'to', v_new.status);
    END LOOP;
    RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.lifecycle_settle(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.lifecycle_settle(uuid, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.lifecycle_settle(uuid, timestamptz) IS
    'CLQ-23: writes the due time transitions (T3, T5, T6, T7, FUND) of one clinic with their events, as lifecycle_tick does; called before every owner billing command so it acts on the real state.';

-- 5. -----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.my_billing_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.billing_tenant_ids() LIMIT 1);
    s public.tenant_subscriptions;
    v_profile jsonb;
    v_price jsonb;
    v_open boolean;
    v_coupon jsonb;
BEGIN
    IF auth.uid() IS NULL OR v_tenant IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = v_tenant;
    -- CLQ-23: the state the clinic is really in (a late billing.tick never shows "Free trial" after the trial ended).
    IF s.status IN ('trialing', 'active', 'past_due') THEN
        s := jsonb_populate_record(NULL::public.tenant_subscriptions,
                                   billing_internal.effective_state(to_jsonb(s), billing_internal.lifecycle_cfg(v_tenant), now()));
    END IF;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email, 'whatsapp_billing_opt_in', b.whatsapp_billing_opt_in,
                              'plans_branches', b.plans_branches, 'version', b.version)
      INTO v_profile FROM public.billing_profiles b WHERE b.tenant_id = v_tenant;
    SELECT jsonb_build_object('id', pp.id, 'base_paise', pp.base_amount_paise, 'charge_paise', pp.charge_amount_paise,
                              'trial_days', coalesce(p.trial_days, 14), 'plan_name', p.name)
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE p.code = 'standard' AND p.kind = 'base' AND p.purchasable AND p.status = 'active'
       AND pp.active_from <= now() AND (pp.active_until IS NULL OR pp.active_until > now())
     ORDER BY pp.active_from DESC LIMIT 1;
    SELECT (ps.public_signup_open AND ps.supplier_gstin IS NOT NULL) INTO v_open FROM public.platform_settings ps LIMIT 1;
    -- 13B-06 (SUB §14.3 RLS): the clinic's live (or last ended) coupon without the code or any id.
    SELECT jsonb_build_object('name', c.name, 'kind', c.kind, 'duration', c.duration, 'status', r.status, 'free_until', r.free_until,
                              'start_at', r.start_at, 'cycles_total', r.cycles_total, 'cycles_used', r.cycles_used,
                              'discount_base_paise', r.discount_base_paise, 'reconfirm', r.reconfirm AND r.status = 'reserved',
                              'trial_extra_days', c.trial_extra_days, 'free_cycles', c.free_cycles)
      INTO v_coupon
      FROM billing_internal.coupon_redemptions r JOIN billing_internal.coupons c ON c.id = r.coupon_id
     WHERE r.tenant_id = v_tenant AND r.status IN ('reserved', 'applied')
       AND (r.status = 'applied' OR r.reconfirm)
     ORDER BY r.reserved_at DESC LIMIT 1;
    RETURN jsonb_build_object(
        'tenant_id', v_tenant,
        'status', s.status,
        'access_level', billing_internal.tenant_access_level(v_tenant, now()),
        'trial_start', s.trial_start, 'trial_end', s.trial_end,
        'current_period_end', s.current_period_end, 'access_ends_at', s.access_ends_at,
        'cancel_at_period_end', s.cancel_at_period_end, 'canceled_at', s.canceled_at, 'grace_until', s.grace_until,
        'past_due_since', s.past_due_since, 'expired_at', s.expired_at,
        'comp_until', s.comp_until, 'mandate_method', s.mandate_method, 'mandate_display', s.mandate_display,
        'trial_eligible', s.trial_eligible,
        'checkout_pending', s.status = 'incomplete' AND s.provider_subscription_id IS NOT NULL
                            AND coalesce(s.provider_status, 'created') = 'created',
        'checkout_started_at', s.checkout_started_at,
        'funded_until', s.funded_until, 'funded_by', s.funded_by,
        'coupon', v_coupon,
        'version', s.version,
        'profile', v_profile,
        'price', v_price,
        'signup_open', coalesce(v_open, false));
END;
$$;

-- 6. -----------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.owner_billing_requests (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
    client_request_id uuid,
    mode text CHECK (mode IS NULL OR mode IN ('resume', 'change_method', 'repurchase', 'reconfirm')),
    provider_subscription_id text CHECK (provider_subscription_id IS NULL OR provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    claimed_at timestamptz,
    status_checked_at timestamptz
);
ALTER TABLE billing_internal.owner_billing_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.owner_billing_requests FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE billing_internal.owner_billing_requests IS
    'CLQ-23: one row per clinic: the client_request_id of the owner''s latest replacement checkout (claimed before the provider subscription is created, so a double click creates one) and the last "Check payment status" provider fetch (throttle). Written only by billing_internal functions.';

CREATE FUNCTION billing_internal.claim_replacement(p_tenant uuid, p_mode text, p_request uuid, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    r billing_internal.owner_billing_requests;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_request IS NULL
       OR p_mode IS NULL OR p_mode NOT IN ('resume', 'change_method', 'repurchase', 'reconfirm') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The clinic's subscription row serialises every claim of the clinic.
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO r FROM billing_internal.owner_billing_requests x WHERE x.tenant_id = p_tenant;
    IF FOUND AND r.client_request_id = p_request THEN
        -- The same request again (a double click, a retried action); a stale claim (the process died) falls through to a new one.
        IF r.provider_subscription_id IS NULL AND r.claimed_at > p_now - interval '2 minutes' THEN
            RETURN jsonb_build_object('state', 'in_progress');
        ELSIF r.provider_subscription_id IS NOT NULL AND s.pending_provider_subscription_id = r.provider_subscription_id
              AND s.pending_started_at > p_now - interval '60 minutes' THEN
            RETURN jsonb_build_object('state', 'existing', 'subscription_id', r.provider_subscription_id, 'mode', r.mode);
        ELSIF r.provider_subscription_id IS NOT NULL AND s.provider_subscription_id = r.provider_subscription_id THEN
            -- Completed: this request's subscription is the clinic's subscription now.
            RETURN jsonb_build_object('state', 'done');
        END IF;
    END IF;
    IF FOUND AND r.client_request_id IS NOT NULL AND r.provider_subscription_id IS NULL AND r.claimed_at > p_now - interval '2 minutes' THEN
        -- Another request of this clinic is creating its provider subscription right now.
        RETURN jsonb_build_object('state', 'in_progress');
    END IF;
    IF s.pending_provider_subscription_id IS NOT NULL AND s.pending_started_at > p_now - interval '60 minutes' THEN
        RETURN jsonb_build_object('state', 'existing', 'subscription_id', s.pending_provider_subscription_id, 'mode', s.pending_mode);
    END IF;
    INSERT INTO billing_internal.owner_billing_requests AS x (tenant_id, client_request_id, mode, provider_subscription_id, claimed_at)
    VALUES (p_tenant, p_request, p_mode, NULL, p_now)
    ON CONFLICT (tenant_id) DO UPDATE
       SET client_request_id = excluded.client_request_id, mode = excluded.mode, provider_subscription_id = NULL,
           claimed_at = excluded.claimed_at;
    RETURN jsonb_build_object('state', 'claimed');
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.claim_replacement(uuid, text, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.claim_replacement(uuid, text, uuid, timestamptz) TO service_role;

CREATE FUNCTION billing_internal.release_replacement_claim(p_tenant uuid, p_request uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE billing_internal.owner_billing_requests x
       SET client_request_id = NULL, mode = NULL, claimed_at = NULL
     WHERE x.tenant_id = p_tenant AND x.client_request_id = p_request AND x.provider_subscription_id IS NULL
    RETURNING jsonb_build_object('released', true)
$$;
REVOKE ALL ON FUNCTION billing_internal.release_replacement_claim(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.release_replacement_claim(uuid, uuid) TO service_role;

-- The provider subscription created for a claimed request (begin_replacement succeeded): a repeat of the request reopens it.
CREATE FUNCTION billing_internal.attach_replacement_claim(p_tenant uuid, p_request uuid, p_sub text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE billing_internal.owner_billing_requests x
       SET provider_subscription_id = p_sub
     WHERE x.tenant_id = p_tenant AND x.client_request_id = p_request
$$;
REVOKE ALL ON FUNCTION billing_internal.attach_replacement_claim(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.attach_replacement_claim(uuid, uuid, text) TO service_role;

CREATE FUNCTION billing_internal.status_check_allowed(p_tenant uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_ok boolean := false;
BEGIN
    INSERT INTO billing_internal.owner_billing_requests AS x (tenant_id, status_checked_at)
    VALUES (p_tenant, p_now)
    ON CONFLICT (tenant_id) DO UPDATE SET status_checked_at = excluded.status_checked_at
     WHERE x.status_checked_at IS NULL OR x.status_checked_at <= excluded.status_checked_at - interval '10 seconds'
    RETURNING true INTO v_ok;
    RETURN coalesce(v_ok, false);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.status_check_allowed(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.status_check_allowed(uuid, timestamptz) TO service_role;

-- 7. -----------------------------------------------------------------------------------------------------------------------------
-- complete_replacement (000194 body, unchanged) + T4 at once for a past_due clinic's immediate first charge.
CREATE FUNCTION billing_internal.complete_replacement_settled(p_tenant uuid, p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_before text;
    v_res jsonb;
    v_began_from text;
BEGIN
    SELECT t.status INTO v_before FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    -- The status the checkout started from (an immediate first charge when past due, expired or archived).
    SELECT e.from_status INTO v_began_from FROM public.subscription_events e
     WHERE e.tenant_id = p_tenant AND e.type = 'checkout.started' AND e.payload ->> 'provider_subscription_id' = (p_snapshot ->> 'subscription_id')
     ORDER BY e.occurred_at DESC LIMIT 1;
    v_res := billing_internal.complete_replacement(p_tenant, p_snapshot, p_now);
    IF v_res ->> 'outcome' = 'replaced' AND v_began_from IN ('past_due', 'expired', 'archived') AND v_before IN ('trialing', 'active') THEN
        -- Review M1: the old subscription's retry recovered the clinic while this pay-now checkout was open, so the clinic may have been
        -- charged twice for one period. The new mandate goes forward (it is the one the owner just authorised); the old one is cancelled
        -- NOW, not at cycle end, and the double charge is a divergence the PO is alerted to (refund through the admin refund path).
        UPDATE billing_internal.subscriptions_to_cancel c SET at_cycle_end = false
         WHERE c.provider_subscription_id = v_res ->> 'old_subscription_id' AND c.done_at IS NULL;
        v_res := v_res || jsonb_build_object('old_at_cycle_end', false);
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('divergence', p_tenant, p_now, jsonb_build_object('reason', 'pay_now_after_recovery',
                'old_subscription', v_res ->> 'old_subscription_id', 'new_subscription', p_snapshot ->> 'subscription_id'));
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, p_event_id, p_now));
    END IF;
    IF v_res ->> 'outcome' = 'replaced' AND v_before IN ('past_due', 'expired', 'archived')
       AND (v_res ->> 'mode') IS DISTINCT FROM 'repurchase' THEN
        -- A past-due method change starts at once: its first charge is the debit that failed (T4 when the snapshot is charged; T8
        -- when the grace ran out between the checkout's start and its confirmation). Re-purchase applies inside complete_replacement.
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, p_event_id, p_now));
    END IF;
    RETURN v_res;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.complete_replacement_settled(uuid, jsonb, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.complete_replacement_settled(uuid, jsonb, text, timestamptz) TO service_role;

-- sync_apply (000180 body) + a snapshot of the clinic's PENDING replacement completes it (provider truth; tenant cross-checked inside
-- complete_replacement); the old subscription's cancel is queued there and worked by billing.housekeeping.
CREATE OR REPLACE FUNCTION billing_internal.sync_apply(p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_tenant uuid;
    v_res jsonb;
BEGIN
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    SELECT s.tenant_id INTO v_tenant
      FROM public.tenant_subscriptions s
     WHERE s.provider = 'razorpay' AND s.provider_subscription_id = (p_snapshot ->> 'subscription_id');
    IF NOT FOUND THEN
        SELECT s.tenant_id INTO v_tenant
          FROM public.tenant_subscriptions s
         WHERE s.provider = 'razorpay' AND s.pending_provider_subscription_id = (p_snapshot ->> 'subscription_id');
        IF FOUND AND (p_snapshot ->> 'status') IN ('authenticated', 'active') THEN
            BEGIN
                v_res := billing_internal.complete_replacement_settled(v_tenant, p_snapshot, p_event_id, p_now);
                PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
                RETURN jsonb_build_object('outcome', 'replaced', 'old_subscription_id', v_res ->> 'old_subscription_id',
                                          'old_at_cycle_end', coalesce((v_res ->> 'old_at_cycle_end')::boolean, false));
            EXCEPTION WHEN sqlstate 'P0001' THEN
                PERFORM billing_internal.webhook_event_finish(p_event_id, left(SQLERRM, 64), p_now);
                RETURN jsonb_build_object('outcome', 'refused', 'reason', left(SQLERRM, 64));
            END;
        END IF;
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

-- The owner command entry (000192 body) + settle first, the claim actions, the status-check throttle, and the past-due T4.
CREATE OR REPLACE FUNCTION public.billing_owner_command_system(p_action text, p_tenant uuid, p_actor uuid, p_args jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_res jsonb;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' OR p_tenant IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action IN ('claim_replacement', 'release_claim')
       AND coalesce(p_args ->> 'client_request_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- CLQ-23: every command acts on the clinic's real state (the due time rules written first, whether or not billing.tick ran).
    IF p_action IN ('cancel', 'begin_replacement', 'complete_replacement', 'replacement_terms', 'claim_replacement') THEN
        PERFORM billing_internal.lifecycle_settle(p_tenant, p_now);
    END IF;
    IF p_action = 'cancel' THEN
        RETURN billing_internal.owner_cancel(p_tenant, p_actor, p_now, (p_args ->> 'expected_version')::integer);
    ELSIF p_action = 'begin_replacement' THEN
        v_res := billing_internal.begin_replacement(p_tenant, p_args ->> 'subscription_id', p_args ->> 'mode', p_now,
                                                    (p_args ->> 'expected_version')::integer);
        IF coalesce(p_args ->> 'client_request_id', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            PERFORM billing_internal.attach_replacement_claim(p_tenant, (p_args ->> 'client_request_id')::uuid, p_args ->> 'subscription_id');
        END IF;
        RETURN v_res;
    ELSIF p_action = 'complete_replacement' THEN
        RETURN billing_internal.complete_replacement_settled(p_tenant, p_args -> 'snapshot', NULL, p_now);
    ELSIF p_action = 'replacement_terms' THEN
        RETURN billing_internal.replacement_terms(p_tenant, p_args ->> 'mode', p_now);
    ELSIF p_action = 'pending' THEN
        RETURN (SELECT jsonb_build_object('pending_subscription_id', t.pending_provider_subscription_id, 'mode', t.pending_mode,
                                          'subscription_id', t.provider_subscription_id, 'version', t.version)
                  FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant);
    ELSIF p_action = 'claim_replacement' THEN
        RETURN billing_internal.claim_replacement(p_tenant, p_args ->> 'mode', (p_args ->> 'client_request_id')::uuid, p_now);
    ELSIF p_action = 'release_claim' THEN
        RETURN coalesce(billing_internal.release_replacement_claim(p_tenant, (p_args ->> 'client_request_id')::uuid),
                        jsonb_build_object('released', false));
    ELSIF p_action = 'status_check' THEN
        RETURN jsonb_build_object('allowed', billing_internal.status_check_allowed(p_tenant, p_now));
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;

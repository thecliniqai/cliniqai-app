-- V2-13b 13B-08a: review fixes for 13b-i (isolated review + adversarial review, 2026-11-30; 13B-NOTES "13B-08a").
--
-- 1. (adv M-1, iso #4) create_clinic_with_owner refuses a user who already holds an active membership (has_clinic) unless a platform
--    grant exists; (adv M-3) a signup-created account (confirmation_sent_at set) must have completed the server-side signup step
--    (billing_internal.signup_completions, written only by public.mark_signup_completed on a fresh emailed-code session) before it
--    creates a clinic: an attacker who pre-registered the address with their own password and signs in with it cannot.
-- 2. (adv M-2) provider_next_state: T1 needs trial_eligible; a repeat owner's clinic stays incomplete until its first charge (T2).
-- 3. (adv M-4, iso #3, #11) billing_internal.subscriptions_to_cancel: every superseded or replaced provider subscription is queued in
--    the same transaction (begin_checkout, begin_replacement, complete_replacement) and billing.housekeeping cancels it with retries;
--    the actions still try at once and mark it done. A payment on an unmapped subscription is a divergence finding.
-- 4. (iso #6, #8, #7, adv L-3) record_payment invoices only charges above the ₹5 mandate token, never moves a payment status
--    backwards; issue_invoice keeps CGST = SGST when back-calculating (the paisa goes to the taxable value).
-- 5. (iso #9, adv L-2) notices go to the owner's verified address only (not the unverified billing email); a claim unsent after 30
--    minutes is claimable again.

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.signup_completions (
    user_id uuid PRIMARY KEY,
    completed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE billing_internal.signup_completions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.signup_completions FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.mark_signup_completed()
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_fresh boolean;
BEGIN
    IF v_uid IS NULL THEN
        RAISE 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Only on the session the emailed code just created (amr otp within 10 minutes): a password sign-in cannot mark it.
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) e
                    WHERE e ->> 'method' = 'otp' AND (e ->> 'timestamp')::bigint >= extract(epoch FROM now())::bigint - 600)
      INTO v_fresh;
    IF NOT coalesce(v_fresh, false) THEN
        RAISE 'REAUTH_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO billing_internal.signup_completions (user_id) VALUES (v_uid) ON CONFLICT DO NOTHING;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.mark_signup_completed() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.mark_signup_completed() TO authenticated;
COMMENT ON FUNCTION public.mark_signup_completed() IS
    '13B-08a (adv M-3): records that the caller finished owner signup on the session its emailed code created (amr otp, <= 10 min): the entered password was set again and other sessions signed out. create_clinic_with_owner requires it for signup-created accounts.';

CREATE OR REPLACE FUNCTION private.clinic_creation_verdict(p_uid uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_uid IS NULL THEN 'not_allowed'
        WHEN NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid AND u.email_confirmed_at IS NOT NULL) THEN 'email_unverified'
        WHEN EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid AND u.confirmation_sent_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM billing_internal.signup_completions c WHERE c.user_id = p_uid) THEN 'email_unverified'
        WHEN EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = p_uid AND m.status = 'active')
             AND NOT EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = p_uid AND l.new_clinic_grant IS NOT NULL)
            THEN 'has_clinic'
        WHEN EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = p_uid AND l.new_clinic_grant IS NOT NULL)
            THEN 'allowed'
        WHEN EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l
                      WHERE l.owner_user_id = p_uid AND (l.trial_consumed_at IS NOT NULL OR l.first_charge_at IS NOT NULL))
            THEN 'not_allowed'
        -- Removed from a clinic, or owned one before (AUTH §3.3 neutral page): never pushed into a new clinic and a new trial.
        WHEN EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = p_uid) THEN 'not_allowed'
        ELSE 'allowed'
    END
$$;

CREATE OR REPLACE FUNCTION public.create_clinic_with_owner(p_name TEXT)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID;
    v_tenant_id UUID;
    v_verdict TEXT;
    v_grant TEXT;
    v_consumed BOOLEAN;
BEGIN
    v_user_id := auth.uid();
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF p_name IS NULL OR trim(p_name) = '' THEN
        RAISE EXCEPTION 'Clinic name cannot be empty';
    END IF;

    -- 13B-02 (D-8): one decision per user at a time.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('create_clinic:' || v_user_id::text, 0));

    v_verdict := private.clinic_creation_verdict(v_user_id);
    IF v_verdict = 'email_unverified' THEN
        RAISE EXCEPTION 'EMAIL_UNVERIFIED' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.memberships m JOIN public.tenant_subscriptions s ON s.tenant_id = m.tenant_id
                WHERE m.user_id = v_user_id AND m.status = 'active' AND m.role = 'owner' AND s.status = 'incomplete') THEN
        RAISE EXCEPTION 'INCOMPLETE_CLINIC_EXISTS' USING ERRCODE = 'P0001';
    END IF;
    IF v_verdict IN ('not_allowed', 'has_clinic') THEN
        RAISE EXCEPTION 'NEW_CLINIC_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    SELECT l.new_clinic_grant, (l.trial_consumed_at IS NOT NULL OR l.first_charge_at IS NOT NULL)
      INTO v_grant, v_consumed
      FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = v_user_id FOR UPDATE;

    -- Insert tenant (the tenants_create_subscription trigger adds the incomplete subscription row)
    INSERT INTO public.tenants (name)
    VALUES (trim(p_name))
    RETURNING id INTO v_tenant_id;

    -- Insert initial owner membership
    INSERT INTO public.memberships (user_id, tenant_id, role)
    VALUES (v_user_id, v_tenant_id, 'owner');

    IF v_grant IS NOT NULL THEN
        UPDATE billing_internal.billing_owner_ledger l
           SET new_clinic_grant = NULL, updated_at = now()
         WHERE l.owner_user_id = v_user_id;
    END IF;
    IF coalesce(v_grant, '') = 'charge' OR (coalesce(v_consumed, false) AND coalesce(v_grant, '') <> 'trial') THEN
        UPDATE public.tenant_subscriptions s SET trial_eligible = false WHERE s.tenant_id = v_tenant_id;
    END IF;

    RETURN v_tenant_id;
END;
$$;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.provider_next_state(p_state jsonb, p_snapshot jsonb, p_cfg jsonb, p_now timestamptz)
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
        IF v_from = 'incomplete' AND NOT coalesce(s.trial_eligible, true) THEN
            -- 13B-08a (adv M-2): no trial for a repeat owner; the clinic waits for its first charge (T2).
            v_t := NULL;
        ELSIF v_from = 'incomplete' THEN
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

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.subscriptions_to_cancel (
    provider_subscription_id text PRIMARY KEY CHECK (provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    tenant_id uuid,
    at_cycle_end boolean NOT NULL DEFAULT false,
    reason text NOT NULL CHECK (reason ~ '^[a-z_]{3,40}$'),
    queued_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    done_at timestamptz
);
ALTER TABLE billing_internal.subscriptions_to_cancel ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.subscriptions_to_cancel FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON billing_internal.subscriptions_to_cancel TO service_role;

CREATE FUNCTION billing_internal.queue_cancel(p_sub text, p_tenant uuid, p_at_cycle_end boolean, p_reason text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
    INSERT INTO billing_internal.subscriptions_to_cancel (provider_subscription_id, tenant_id, at_cycle_end, reason)
    SELECT p_sub, p_tenant, coalesce(p_at_cycle_end, false), p_reason WHERE p_sub IS NOT NULL
    ON CONFLICT (provider_subscription_id) DO NOTHING
$$;
REVOKE ALL ON FUNCTION billing_internal.queue_cancel(text, uuid, boolean, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.billing_cancel_queue_system(p_action text, p_sub text, p_now timestamptz)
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
    IF p_action = 'list' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('subscription_id', q.provider_subscription_id, 'at_cycle_end', q.at_cycle_end))
                           FROM (SELECT * FROM billing_internal.subscriptions_to_cancel x
                                  WHERE x.done_at IS NULL AND x.attempts < 50 ORDER BY x.queued_at LIMIT 200) q), '[]'::jsonb);
    ELSIF p_action = 'done' THEN
        UPDATE billing_internal.subscriptions_to_cancel x SET done_at = coalesce(p_now, now())
         WHERE x.provider_subscription_id = p_sub AND x.done_at IS NULL;
        RETURN to_jsonb(FOUND);
    ELSIF p_action = 'failed' THEN
        UPDATE billing_internal.subscriptions_to_cancel x SET attempts = x.attempts + 1
         WHERE x.provider_subscription_id = p_sub AND x.done_at IS NULL;
        RETURN to_jsonb(FOUND);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_cancel_queue_system(text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_cancel_queue_system(text, text, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_cancel_queue_system(text, text, timestamptz) IS
    '13B-08a (adv M-4): provider subscriptions to cancel (superseded checkouts, replaced mandates): list | done | failed. billing.housekeeping and the owner actions use it (service role).';

CREATE OR REPLACE FUNCTION billing_internal.begin_checkout(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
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
    s public.tenant_subscriptions;
    v_price record;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_plan_price_id IS NULL
       OR p_provider_subscription_id IS NULL OR p_provider_subscription_id !~ '^[A-Za-z0-9_]{1,64}$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.status <> 'incomplete' THEN
        RAISE EXCEPTION 'NOT_INCOMPLETE' USING ERRCODE = 'P0001';
    END IF;
    IF s.provider_subscription_id IS NOT NULL AND coalesce(s.provider_status, 'created') = 'created'
       AND s.checkout_started_at IS NOT NULL AND s.checkout_started_at > p_now - interval '60 minutes' THEN
        RAISE EXCEPTION 'CHECKOUT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions o
                WHERE o.provider_subscription_id = p_provider_subscription_id AND o.tenant_id <> p_tenant) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT pp.id, pp.provider_plan_id, p.purchasable, p.kind, p.status, pp.active_from, pp.active_until
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE pp.id = p_plan_price_id;
    IF NOT FOUND OR NOT v_price.purchasable OR v_price.kind <> 'base' OR v_price.status <> 'active'
       OR v_price.active_from > p_now OR (v_price.active_until IS NOT NULL AND v_price.active_until <= p_now)
       OR (v_price.provider_plan_id IS NULL AND NOT coalesce(p_allow_unlinked_price, false)) THEN
        RAISE EXCEPTION 'PRICE_NOT_PURCHASABLE' USING ERRCODE = 'P0001';
    END IF;

    -- 13B-08a (adv M-4): a superseded created subscription is cancelled by housekeeping, never forgotten.
    IF s.provider_subscription_id IS NOT NULL AND s.provider_subscription_id <> p_provider_subscription_id THEN
        PERFORM billing_internal.queue_cancel(s.provider_subscription_id, p_tenant, false, 'superseded_checkout');
    END IF;
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = p_provider_subscription_id, plan_price_id = p_plan_price_id, provider_status = 'created',
           checkout_started_at = p_now, version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', 'incomplete', 'incomplete', 'owner',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id, 'plan_price_id', p_plan_price_id,
                               'trial_eligible', s.trial_eligible), p_now);
    RETURN jsonb_build_object('tenant_id', p_tenant, 'provider_subscription_id', p_provider_subscription_id,
                              'trial_eligible', s.trial_eligible);
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.begin_replacement(p_tenant uuid, p_sub text, p_mode text, p_now timestamptz, p_expected_version integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_sub IS NULL OR p_sub !~ '^[A-Za-z0-9_]{1,64}$'
       OR p_mode NOT IN ('resume', 'change_method', 'repurchase') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_version IS NOT NULL AND s.version <> p_expected_version THEN
        RAISE 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    IF (p_mode = 'resume' AND NOT (s.status IN ('trialing', 'active') AND s.cancel_at_period_end))
       OR (p_mode = 'change_method' AND NOT (s.status IN ('trialing', 'active', 'past_due') AND NOT s.cancel_at_period_end))
       OR (p_mode = 'repurchase' AND s.status NOT IN ('expired', 'archived')) THEN
        RAISE 'MODE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    IF s.pending_provider_subscription_id IS NOT NULL AND s.pending_started_at > p_now - interval '60 minutes' THEN
        RAISE 'CHECKOUT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions o
                WHERE (o.provider_subscription_id = p_sub OR o.pending_provider_subscription_id = p_sub) AND o.tenant_id <> p_tenant) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF s.pending_provider_subscription_id IS NOT NULL AND s.pending_provider_subscription_id <> p_sub THEN
        PERFORM billing_internal.queue_cancel(s.pending_provider_subscription_id, p_tenant, false, 'superseded_replacement');
    END IF;
    UPDATE public.tenant_subscriptions t
       SET pending_provider_subscription_id = p_sub, pending_mode = p_mode, pending_started_at = p_now, version = t.version + 1,
           updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', s.status, s.status, 'owner',
            jsonb_build_object('provider_subscription_id', p_sub, 'mode', p_mode), p_now);
    RETURN jsonb_build_object('status', s.status, 'mode', p_mode, 'trial_end', s.trial_end, 'current_period_end', s.current_period_end,
                              'version', s.version + 1);
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.owner_cancel(p_tenant uuid, p_actor uuid, p_now timestamptz, p_expected_version integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_end timestamptz;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_version IS NOT NULL AND s.version <> p_expected_version THEN
        RAISE 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    IF s.status NOT IN ('trialing', 'active') OR s.cancel_at_period_end THEN
        RAISE 'NOT_CANCELLABLE' USING ERRCODE = 'P0001';
    END IF;
    v_end := CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END;
    UPDATE public.tenant_subscriptions t
       SET cancel_at_period_end = true, canceled_at = p_now, cancel_source = 'owner', access_ends_at = v_end,
           version = t.version + 1, updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    -- 13B-08a (iso #3, adv L-1): the clinic is marked first (version-checked); the provider cancel is queued in the same transaction
    -- (trial: at once; paid: at cycle end) and the action performs it at once, housekeeping retries a failure.
    PERFORM billing_internal.queue_cancel(s.provider_subscription_id, p_tenant, s.status = 'active', 'owner_cancel');
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, payload, occurred_at)
    VALUES (p_tenant, 'base', 'subscription.cancel_scheduled', s.status, s.status, 'owner', p_actor,
            jsonb_build_object('access_ends_at', v_end, 'in_trial', s.status = 'trialing'), p_now);
    RETURN jsonb_build_object('status', s.status, 'access_ends_at', v_end, 'in_trial', s.status = 'trialing',
                              'provider_subscription_id', s.provider_subscription_id, 'version', s.version + 1);
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.complete_replacement(p_tenant uuid, p_snapshot jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_old text;
    v_mode text;
    v_status text := p_snapshot ->> 'status';
    v_cfg jsonb;
    v_buffer interval;
    v_res jsonb;
BEGIN
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.pending_provider_subscription_id IS NULL OR s.pending_provider_subscription_id IS DISTINCT FROM (p_snapshot ->> 'subscription_id')
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL AND (p_snapshot ->> 'tenant_id') <> p_tenant::text) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    IF v_status NOT IN ('authenticated', 'active') THEN
        RETURN jsonb_build_object('outcome', 'pending', 'status', s.status);
    END IF;
    v_old := s.provider_subscription_id;
    v_mode := s.pending_mode;
    v_cfg := billing_internal.lifecycle_cfg(p_tenant);
    v_buffer := make_interval(hours => coalesce((v_cfg ->> 'buffer_hours')::integer, 24));

    -- The mapping moves to the new subscription; the owner's cancel is cleared (FF-4).
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = s.pending_provider_subscription_id, pending_provider_subscription_id = NULL, pending_mode = NULL,
           pending_started_at = NULL, provider_status = v_status, provider_paid_count = 0, provider_synced_at = NULL,
           cancel_at_period_end = false, canceled_at = NULL, cancel_source = NULL, mandate_revoked_at = NULL,
           mandate_authenticated_at = coalesce((p_snapshot ->> 'authenticated_at')::timestamptz, p_now),
           mandate_method = coalesce(p_snapshot -> 'mandate' ->> 'method', t.mandate_method),
           mandate_display = coalesce(p_snapshot -> 'mandate' ->> 'display', t.mandate_display),
           access_ends_at = CASE
               WHEN v_mode IN ('resume', 'change_method') AND t.status = 'trialing' THEN t.trial_end + v_buffer
               WHEN v_mode IN ('resume', 'change_method') AND t.status = 'active' THEN t.current_period_end + v_buffer
               ELSE t.access_ends_at END,
           version = t.version + 1, updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', CASE v_mode WHEN 'resume' THEN 'subscription.resumed' WHEN 'change_method' THEN 'mandate.replaced'
                                          ELSE 'subscription.repurchased' END,
            s.status, s.status, 'provider',
            jsonb_build_object('mode', v_mode, 'provider_subscription_id', p_snapshot ->> 'subscription_id'), p_now);

    -- 13B-08a (iso #3, adv M-4): the old subscription is queued for cancellation in this transaction (change method in a paid period:
    -- at cycle end, the old mandate covers the running cycle); the action tries at once and marks it done.
    PERFORM billing_internal.queue_cancel(v_old, p_tenant, v_mode = 'change_method' AND s.status = 'active', 'replaced_' || v_mode);
    v_res := jsonb_build_object('outcome', 'replaced', 'mode', v_mode, 'old_subscription_id', v_old,
                                'old_at_cycle_end', v_mode = 'change_method' AND s.status = 'active');
    IF v_mode = 'repurchase' THEN
        -- The new subscription's own facts (T8 when its first charge is in the snapshot).
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, NULL, p_now));
    END IF;
    RETURN v_res;
END;
$$;

-- 4. ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.record_payment(p_tenant uuid, p_payment jsonb, p_subscription_id text, p_method text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_id uuid;
    v_status text := p_payment ->> 'status';
    v_amount bigint := (p_payment ->> 'amount_paise')::bigint;
    v_at timestamptz := (p_payment ->> 'at')::timestamptz;
    v_invoice uuid;
    v_new boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_payment IS NULL OR (p_payment ->> 'id') !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('created', 'authorized', 'captured', 'failed', 'refunded') OR v_amount IS NULL OR v_amount < 0 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant AND t.provider_subscription_id = p_subscription_id) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.saas_payments AS sp (tenant_id, provider_payment_id, provider_subscription_id, amount_paise, status, method, captured_at)
    VALUES (p_tenant, p_payment ->> 'id', p_subscription_id, v_amount, v_status,
            CASE WHEN p_method IN ('upi', 'card', 'emandate', 'nach') THEN p_method ELSE 'other' END,
            CASE WHEN v_status IN ('captured', 'refunded') THEN v_at END)
    ON CONFLICT (provider_payment_id) DO UPDATE
       -- 13B-08a (iso #8): a status only moves forward (created < authorized < captured < refunded; failed is final).
       SET status = CASE WHEN sp.status IN ('refunded', 'failed') THEN sp.status
                         WHEN array_position(ARRAY['created', 'authorized', 'captured', 'refunded'], EXCLUDED.status)
                              > coalesce(array_position(ARRAY['created', 'authorized', 'captured', 'refunded'], sp.status), 0)
                              OR EXCLUDED.status = 'failed' AND sp.status IN ('created', 'authorized') THEN EXCLUDED.status
                         ELSE sp.status END,
           captured_at = coalesce(sp.captured_at, EXCLUDED.captured_at),
           updated_at = now()
     WHERE sp.tenant_id = EXCLUDED.tenant_id
    RETURNING sp.id INTO v_id;
    IF v_id IS NULL THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    -- The ₹5 mandate token (auto-refunded, SUB §5.1) is not a charge: the Fake and Razorpay report it `refunded`, never left `captured`; any captured amount from ₹1 is invoiced.
    -- 13B-08a (iso #6, adv L-3): the ₹5 mandate token (500 paise) is never invoiced, whatever its status at fetch time.
    IF v_status = 'captured' AND v_amount > 500 THEN
        v_new := NOT EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.payment_id = v_id AND i.doc_type = 'invoice');
        v_invoice := billing_internal.issue_invoice(v_id, p_now);
    END IF;
    RETURN jsonb_build_object('payment_id', v_id, 'invoice_id', v_invoice, 'invoice_new', v_new,
                              'invoice_number', (SELECT i.number FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'total_paise', (SELECT i.total_paise FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'notify_to', CASE WHEN v_new THEN coalesce(
                                  (SELECT b.billing_email FROM public.billing_profiles b WHERE b.tenant_id = p_tenant),
                                  (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                                    WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)) END);
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.issue_invoice(p_payment uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    pay public.saas_payments;
    s public.tenant_subscriptions;
    v_existing uuid;
    v_base bigint;
    v_rate integer;
    v_gross bigint;
    v_discount bigint := 0;
    v_taxable bigint;
    v_tax record;
    v_total bigint;
    v_supplier jsonb;
    v_buyer jsonb;
    v_pos text;
    v_intra boolean;
    v_fy text;
    v_seq integer;
    v_number text;
    v_id uuid := gen_random_uuid();
    v_hash text;
    v_sac text;
BEGIN
    SELECT * INTO pay FROM public.saas_payments p WHERE p.id = p_payment FOR UPDATE;
    IF NOT FOUND OR pay.status NOT IN ('captured', 'refunded') OR pay.captured_at IS NULL THEN
        RAISE 'PAYMENT_NOT_CAPTURED' USING ERRCODE = 'P0001';
    END IF;
    SELECT i.id INTO v_existing FROM public.saas_invoices i WHERE i.payment_id = p_payment AND i.doc_type = 'invoice';
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = pay.tenant_id;
    SELECT pp.base_amount_paise, pp.tax_rate_bp INTO v_base, v_rate
      FROM public.plan_prices pp WHERE pp.id = s.plan_price_id;
    v_rate := coalesce(v_rate, 1800);
    v_gross := coalesce(v_base, 149900);

    SELECT jsonb_build_object('legal_name', coalesce(ps.supplier_legal_name, 'ClinicOS'), 'gstin', ps.supplier_gstin, 'state_code', ps.supplier_state),
           coalesce(ps.sac, '998314')
      INTO v_supplier, v_sac
      FROM public.platform_settings ps LIMIT 1;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email),
           b.state_code
      INTO v_buyer, v_pos
      FROM public.billing_profiles b WHERE b.tenant_id = pay.tenant_id;
    v_buyer := coalesce(v_buyer, jsonb_build_object('legal_name', (SELECT t.name FROM public.tenants t WHERE t.id = pay.tenant_id)));
    v_pos := coalesce(v_pos, v_supplier ->> 'state_code', '97');
    v_intra := v_pos IS NOT DISTINCT FROM (v_supplier ->> 'state_code');

    v_taxable := v_gross - v_discount;
    SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
    v_total := v_taxable + v_tax.cgst + v_tax.sgst + v_tax.igst;
    IF v_total <> pay.amount_paise THEN
        -- SUB §14.5 step 5: the invoice follows the money; taxable back-calculated from the capture, the mismatch alerted.
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('invoice_mismatch', pay.tenant_id, p_now,
                jsonb_build_object('expected_paise', v_total, 'captured_paise', pay.amount_paise, 'payment', pay.provider_payment_id));
        -- The taxable value whose half-up tax makes the total exactly the capture (t0 - 1 .. t0 + 1), else t0 with the paisa absorbed.
        v_taxable := round(pay.amount_paise * 10000.0 / (10000 + v_rate))::bigint;
        SELECT c.t INTO v_gross
          FROM (VALUES (v_taxable - 1, 2), (v_taxable, 1), (v_taxable + 1, 3)) AS c(t, pref),
               LATERAL billing_internal.tax_split(c.t, v_rate, v_intra) x
         WHERE c.t >= 0 AND c.t + x.cgst + x.sgst + x.igst = pay.amount_paise
         ORDER BY c.pref LIMIT 1;
        v_taxable := coalesce(v_gross, v_taxable);
        SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
        -- 13B-08a (iso #7): no exact fit: the paisa goes to the taxable value, so CGST stays equal to SGST.
        v_taxable := pay.amount_paise - v_tax.cgst - v_tax.sgst - v_tax.igst;
        v_gross := v_taxable;
        v_discount := 0;
        v_total := pay.amount_paise;
    END IF;

    v_fy := private.indian_fy((pay.captured_at AT TIME ZONE 'Asia/Kolkata')::date);
    v_seq := billing_internal.next_invoice_number('INV', v_fy);
    v_number := 'CQ/' || v_fy || '/' || lpad(v_seq::text, 6, '0');
    v_hash := encode(pg_catalog.sha256(convert_to(jsonb_build_object(
        'number', v_number, 'issued_at', pay.captured_at, 'supplier', v_supplier, 'buyer', v_buyer, 'sac', v_sac,
        'place_of_supply', v_pos, 'gross', v_gross, 'discount', v_discount, 'taxable', v_taxable, 'cgst', v_tax.cgst,
        'sgst', v_tax.sgst, 'igst', v_tax.igst, 'total', v_total)::text, 'UTF8')), 'hex');

    INSERT INTO public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, payment_id, issued_at, period_start, period_end,
                                      sac, place_of_supply, supplier, buyer, gross_paise, discount_paise, taxable_paise, tax_rate_bp,
                                      cgst_paise, sgst_paise, igst_paise, total_paise, pdf_sha256)
    VALUES (v_id, pay.tenant_id, 'invoice', 'INV', v_fy, v_seq, v_number, pay.id, pay.captured_at, s.current_period_start,
            s.current_period_end, v_sac, v_pos, v_supplier, v_buyer, v_gross, v_discount, v_taxable, v_rate,
            v_tax.cgst, v_tax.sgst, v_tax.igst, v_total, v_hash);
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (pay.tenant_id, 'base', 'invoice.issued', s.status, s.status, 'system',
            jsonb_build_object('invoice_id', v_id, 'number', v_number, 'total_paise', v_total), p_now);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.billing_record_payment_system(p_snapshot jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF jsonb_typeof(p_snapshot -> 'latest_payment') IS DISTINCT FROM 'object' THEN
        RETURN jsonb_build_object('outcome', 'no_payment');
    END IF;
    SELECT t.tenant_id INTO v_tenant FROM public.tenant_subscriptions t WHERE t.provider_subscription_id = p_snapshot ->> 'subscription_id';
    IF v_tenant IS NULL THEN
        -- 13B-08a (adv M-4): money on a subscription no clinic maps is a divergence (alerted), never dropped silently.
        IF (p_snapshot -> 'latest_payment' ->> 'status') = 'captured' THEN
            INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
            VALUES ('divergence', NULL, p_now, jsonb_build_object('reason', 'unmapped_payment', 'subscription', p_snapshot ->> 'subscription_id'));
        END IF;
        RETURN jsonb_build_object('outcome', 'unknown_subscription');
    END IF;
    RETURN billing_internal.record_payment(v_tenant, p_snapshot -> 'latest_payment', p_snapshot ->> 'subscription_id',
                                           p_snapshot -> 'mandate' ->> 'method', p_now) || jsonb_build_object('outcome', 'recorded');
END;
$$;

-- 5. ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.notices_due(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, notice text, due_on date, at timestamptz, amount_paise bigint, owner_email text, billing_email text, clinic_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH today AS (SELECT (p_now AT TIME ZONE 'Asia/Kolkata')::date AS d),
    cand AS (
        -- debit reminders: the next scheduled charge (trial end or period end), not cancelling, no comp beyond it.
        SELECT s.tenant_id, 'debit_' || k.n || 'd' AS notice,
               CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END AS at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (3), (1)) k(n)
         WHERE s.status IN ('trialing', 'active') AND NOT s.cancel_at_period_end
        UNION ALL
        SELECT s.tenant_id, 'grace_' || k.n || 'd', s.grace_until, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (2), (1)) k(n)
         WHERE s.status = 'past_due' AND s.grace_until IS NOT NULL
        UNION ALL
        SELECT s.tenant_id, 'period_end_3d', s.access_ends_at, 3
          FROM public.tenant_subscriptions s
         WHERE s.status IN ('trialing', 'active') AND s.cancel_at_period_end
        UNION ALL
        SELECT s.tenant_id, 'archive_' || k.n || 'd', s.archive_at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (7), (1)) k(n)
         WHERE s.status = 'expired' AND s.archive_at IS NOT NULL
        UNION ALL
        SELECT s.tenant_id, 'purge_' || k.n || 'd', s.purge_at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (30), (7), (1)) k(n)
         WHERE s.status = 'archived' AND s.purge_at IS NOT NULL
    )
    SELECT c.tenant_id, c.notice, (SELECT d FROM today), c.at,
           (SELECT pp.charge_amount_paise FROM public.tenant_subscriptions s JOIN public.plan_prices pp ON pp.id = s.plan_price_id
             WHERE s.tenant_id = c.tenant_id),
           (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
             WHERE m.tenant_id = c.tenant_id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1),
           -- 13B-08a (adv L-2): the owner's verified address only; the billing email is unverified free text.
           NULL::text,
           (SELECT t.name FROM public.tenants t WHERE t.id = c.tenant_id)
      FROM cand c
     WHERE c.at IS NOT NULL
       AND (c.at AT TIME ZONE 'Asia/Kolkata')::date - c.n = (SELECT d FROM today)
       AND NOT EXISTS (SELECT 1 FROM billing_internal.billing_notices n
                        WHERE n.tenant_id = c.tenant_id AND n.notice = c.notice AND n.due_on = (SELECT d FROM today)
                          AND (n.sent_at IS NOT NULL OR n.claimed_at > p_now - interval '30 minutes'))
     ORDER BY c.tenant_id, c.notice
     LIMIT 500
$$;

CREATE OR REPLACE FUNCTION public.billing_notices_system(p_action text, p_tenant uuid, p_notice text, p_due_on date, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_claimed boolean;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'list' THEN
        RETURN coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM billing_internal.notices_due(p_now) x), '[]'::jsonb);
    ELSIF p_action = 'claim' THEN
        -- 13B-08a (iso #9): a claim left unsent for 30 minutes (a worker that died) is claimable again.
        INSERT INTO billing_internal.billing_notices AS n (tenant_id, notice, due_on, claimed_at)
        VALUES (p_tenant, p_notice, p_due_on, p_now)
        ON CONFLICT (tenant_id, notice, due_on) DO UPDATE SET claimed_at = EXCLUDED.claimed_at
         WHERE n.sent_at IS NULL AND n.claimed_at <= p_now - interval '30 minutes'
        RETURNING true INTO v_claimed;
        RETURN to_jsonb(coalesce(v_claimed, false));
    ELSIF p_action = 'sent' THEN
        UPDATE billing_internal.billing_notices n SET sent_at = p_now
         WHERE n.tenant_id = p_tenant AND n.notice = p_notice AND n.due_on = p_due_on AND n.sent_at IS NULL;
        RETURN to_jsonb(FOUND);
    ELSIF p_action = 'release' THEN
        DELETE FROM billing_internal.billing_notices n
         WHERE n.tenant_id = p_tenant AND n.notice = p_notice AND n.due_on = p_due_on AND n.sent_at IS NULL;
        RETURN to_jsonb(FOUND);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;

-- 7. (CI, R-27) the lock side effects no longer cancel queued messages themselves: the claim-time refusal cancels and redacts them.
CREATE OR REPLACE FUNCTION private.billing_lock_side_effects()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tokens integer := 0;
    v_queue integer := 0;
    v_reminders integer := 0;
BEGIN
    IF NEW.status = 'expired' AND OLD.status IS DISTINCT FROM 'expired' THEN
        WITH x AS (
            UPDATE public.document_share_tokens d SET revoked_at = now()
             WHERE d.tenant_id = NEW.tenant_id AND d.revoked_at IS NULL AND d.resource_type <> 'prescription'
            RETURNING 1)
        SELECT count(*) INTO v_tokens FROM x;
        -- 13B-08a (CI): queued patient messages are left to the claim-time refusal (R-27), which also redacts their document
        -- links; cancelling them here first skipped that redaction.
        WITH x AS (
            UPDATE public.appointment_reminders a SET status = 'cancelled', reason = 'CLINIC_LOCKED'
             WHERE a.tenant_id = NEW.tenant_id AND a.status = 'queued'
            RETURNING 1)
        SELECT count(*) INTO v_reminders FROM x;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload)
        VALUES (NEW.tenant_id, 'base', 'access.locked', OLD.status, NEW.status, 'system',
                jsonb_build_object('share_tokens_revoked', v_tokens, 'messages_cancelled', v_queue, 'reminders_cancelled', v_reminders));
    END IF;
    RETURN NULL;
END;
$$;

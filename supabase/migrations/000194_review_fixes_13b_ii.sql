-- V2-13b 13B-08b: review fixes for 13b-ii (isolated review ISO, adversarial review ADV; 13B-NOTES "13B-08b"). Every CREATE OR REPLACE
-- starts from the latest body (000192 / 000193 / 000181).
--
-- 1. (ADV-1 High, ISO-5) coupon_reserve: refused (`in_progress`) while a checkout is in progress; the code is resolved before anything is
--    released; a reservation linked to a provider subscription is never released here (only checkout_expired does); a code spends the
--    clinic's coupon.tenant budget (ADV-6). begin_checkout(…, p_redemption) links only that live, unlinked (or same-subscription)
--    reservation of the clinic (COUPON_RESERVATION_INVALID otherwise); the 5-argument form links none. coupon_release refuses linked
--    rows. apply_provider_state: a T1/T2 whose provider start_at lies beyond the natural trial anchor (or with funded_until set) and no
--    live redemption to apply records a `coupon_unbacked` finding (alert coupon_unbacked).
-- 2. (ADV-2) release_stale_reservations never releases a reservation of the clinic's current provider subscription.
-- 3. (ADV-3, ISO-4) resume carries a percent/amount offer only for `forever`, or before any discounted cycle was used; otherwise the
--    remaining cycles are forfeited (as a method change does).
-- 4. (ADV-4, ADV-8) settle_refund matches by provider id, then by our receipt only on the locked payment and only while the row has no
--    other provider id: a second refund under one receipt is imported with `refund_duplicate`, a receipt of another payment with
--    `refund_receipt_mismatch`. billing_refund_system gains `verify_payment` (provider amount_refunded ≠ our processed sum →
--    `refund_mismatch`) and `fail` (ISO-2, ADV-9: a refund the provider refused → failed, refund_failed, refund.failed, headroom freed);
--    its writes run in definer functions (refund_attempt, refund_fail, refund_verify_payment): the service role only reads saas_refunds.
-- 5. (ISO-8, ADV-7) record_payment: the automatic cancel_race refund never rolls the payment back: a refusal records
--    `cancel_race_manual` instead. billing_refund_attention counts the new refund findings.
-- 6. (ADV-5, ISO-10) D-10: while sign-up is closed a uat code must defer the first debit past its base start (free_until after it), in
--    preview, reserve and apply_coupon_to_tenant; apply_coupon_to_tenant applies the same gate to other kinds. CHECK free_until >=
--    valid_to on uat coupons.
-- 7. (ADV-11, ISO-7) UAT grants never shorten or replace a stronger existing override; a forfeit removes only the overrides the coupon
--    wrote (reason coupon:<name>, its free_until).
-- 8. (ISO-6) credit_note_reporting_due anchors on the original invoice's FY.
-- 1. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.coupon_reserve(p_tenant uuid, p_owner uuid, p_code text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    r billing_internal.coupon_redemptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_norm text := NULLIF(billing_internal.normalise_code(p_code), '');
    v_price uuid;
    v_reason text;
    v_terms jsonb;
    v_base timestamptz;
    v_allowed boolean;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND OR s.status <> 'incomplete' THEN
        RETURN jsonb_build_object('status', CASE WHEN v_norm IS NULL THEN 'none' ELSE 'invalid' END);
    END IF;
    -- 13B-08b (ADV-1): one Start at a time: while a created checkout is younger than 60 minutes nothing is reserved or released.
    IF s.provider_subscription_id IS NOT NULL AND coalesce(s.provider_status, 'created') = 'created'
       AND s.checkout_started_at IS NOT NULL AND s.checkout_started_at > p_now - interval '60 minutes' THEN
        RETURN jsonb_build_object('status', 'in_progress');
    END IF;
    v_price := billing_internal.standard_price(p_now);
    -- 13B-08b (ADV-1, ADV-6): the code is resolved (and the clinic's daily budget spent) before anything is released.
    IF v_norm IS NOT NULL THEN
        SELECT h.allowed INTO v_allowed FROM private.rate_limit_hit_key('coupon.tenant', p_tenant::text) h;
        IF NOT coalesce(v_allowed, false) THEN
            RETURN jsonb_build_object('status', 'limited');
        END IF;
        SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = v_norm;
        IF k.id IS NULL OR v_price IS NULL THEN
            RETURN jsonb_build_object('status', 'invalid');
        END IF;
    END IF;
    -- This clinic's earlier, unlinked checkout reservations: a stale one ends; a different code replaces an unused one. A reservation
    -- linked to a provider subscription is never released here (checkout_expired releases it after the provider cancel).
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'released', ends_at = p_now, version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.channel = 'checkout' AND x.provider_subscription_id IS NULL
       AND (x.reserved_until < p_now OR (v_norm IS NOT NULL AND x.coupon_code_id IS DISTINCT FROM k.id));
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied');

    IF v_norm IS NULL THEN
        IF r.id IS NULL OR r.status <> 'reserved' THEN
            RETURN jsonb_build_object('status', 'none');
        END IF;
        SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    ELSE
        IF r.id IS NOT NULL AND r.coupon_code_id IS DISTINCT FROM k.id THEN
            -- No stacking: an admin-attached coupon is the clinic's one coupon.
            RETURN jsonb_build_object('status', 'invalid');
        END IF;
        IF r.id IS NULL THEN
            -- The reservation lock (T-13B-08): concurrent redemptions of one coupon / code serialise here, so the caps below
            -- see every reservation committed before them.
            PERFORM 1 FROM billing_internal.coupons x WHERE x.id = k.coupon_id FOR UPDATE;
            PERFORM 1 FROM billing_internal.coupon_codes x WHERE x.id = k.id FOR UPDATE;
        END IF;
        SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    END IF;

    IF c.kind IN ('free_cycles', 'trial_extension', 'uat') AND NOT s.trial_eligible THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    -- D-10: without the supplier GSTIN and open signup only a `uat` code (no debit before free_until) starts a checkout.
    IF c.kind <> 'uat' AND NOT billing_internal.signup_open() THEN
        RETURN jsonb_build_object('status', 'signup_closed');
    END IF;
    IF r.id IS NULL THEN
        v_reason := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, p_owner, v_price, p_now);
        IF v_reason IS NOT NULL THEN
            RETURN jsonb_build_object('status', v_reason);
        END IF;
    END IF;

    v_base := billing_internal.checkout_base_start(p_tenant, v_price, p_now);
    v_terms := billing_internal.coupon_terms(c.id, v_price, billing_internal.supply_type(p_tenant), v_base);
    IF c.kind IN ('percent', 'amount') AND (v_terms ->> 'offer_id') IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    -- 13B-08b (ADV-5): with sign-up closed a uat code must defer the first debit (free_until after the base start).
    IF c.kind = 'uat' AND NOT billing_internal.signup_open() AND (v_terms ->> 'funded_until') IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;

    IF r.id IS NULL THEN
        INSERT INTO billing_internal.coupon_redemptions AS x (coupon_id, coupon_code_id, tenant_id, owner_user_id, channel, status,
                                                            reserved_until, reserved_at)
        VALUES (c.id, k.id, p_tenant, p_owner, 'checkout', 'reserved', p_now + interval '60 minutes', p_now)
        RETURNING x.* INTO r;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.reserved', s.status, s.status, 'owner', p_owner,
                jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'channel', 'checkout'), p_now);
    END IF;
    UPDATE billing_internal.coupon_redemptions x
       SET plan_price_id = v_price, supply_type = v_terms ->> 'supply_type', offer_id = v_terms ->> 'offer_id',
           discount_base_paise = (v_terms ->> 'discount_base')::bigint, cycles_total = (v_terms ->> 'cycles_total')::integer,
           start_at = (v_terms ->> 'start_at')::timestamptz, free_until = (v_terms ->> 'funded_until')::timestamptz,
           start_at_shift = (v_terms ->> 'start_at_shift')::interval,
           owner_user_id = coalesce(x.owner_user_id, p_owner),
           reserved_until = CASE WHEN x.channel = 'checkout' THEN p_now + interval '60 minutes' ELSE x.reserved_until END,
           version = x.version + 1
     WHERE x.id = r.id;
    RETURN jsonb_build_object('status', 'reserved', 'redemption_id', r.id) || v_terms;
END;
$$;
CREATE OR REPLACE FUNCTION billing_internal.coupon_preview(p_tenant uuid, p_owner uuid, p_code text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_price uuid;
    v_reason text;
    v_terms jsonb;
    v_allowed boolean;
BEGIN
    SELECT h.allowed INTO v_allowed FROM private.rate_limit_hit_key('coupon.tenant', p_tenant::text) h;
    IF NOT coalesce(v_allowed, false) THEN
        RETURN jsonb_build_object('status', 'limited');
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant;
    SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = billing_internal.normalise_code(p_code);
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    v_price := billing_internal.standard_price(p_now);
    IF s.tenant_id IS NULL OR s.status <> 'incomplete' OR k.id IS NULL OR v_price IS NULL
       OR (c.kind IN ('free_cycles', 'trial_extension', 'uat') AND NOT s.trial_eligible) THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    v_reason := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, p_owner, v_price, p_now);
    IF v_reason IS NOT NULL THEN
        RETURN jsonb_build_object('status', v_reason);
    END IF;
    IF c.kind <> 'uat' AND NOT billing_internal.signup_open() THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    v_terms := billing_internal.coupon_terms(c.id, v_price, billing_internal.supply_type(p_tenant),
                                             billing_internal.checkout_base_start(p_tenant, v_price, p_now));
    -- 13B-08b (ADV-5): with sign-up closed a uat code must defer the first debit.
    IF c.kind = 'uat' AND NOT billing_internal.signup_open() AND (v_terms ->> 'funded_until') IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    RETURN jsonb_build_object('status', 'ok') || (v_terms - 'coupon_id' - 'plan_price_id' - 'offer_id');
END;
$$;
CREATE OR REPLACE FUNCTION billing_internal.coupon_release(p_tenant uuid, p_redemption uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'released', ends_at = p_now, version = x.version + 1
     WHERE x.id = p_redemption AND x.tenant_id = p_tenant AND x.status = 'reserved' AND x.channel = 'checkout'
       AND x.provider_subscription_id IS NULL;
    RETURN FOUND;
END;
$$;
CREATE FUNCTION billing_internal.begin_checkout(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz,
    p_redemption uuid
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
    r billing_internal.coupon_redemptions;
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

    IF s.provider_subscription_id IS NOT NULL AND s.provider_subscription_id <> p_provider_subscription_id THEN
        PERFORM billing_internal.queue_cancel(s.provider_subscription_id, p_tenant, false, 'superseded_checkout');
    END IF;
    -- 13B-08b (ADV-1): only the reservation this Start took (still live, unlinked or already this subscription's) is linked.
    IF p_redemption IS NOT NULL THEN
        UPDATE billing_internal.coupon_redemptions x
           SET provider_subscription_id = p_provider_subscription_id,
               reserved_until = CASE WHEN x.channel = 'checkout' THEN p_now + interval '60 minutes' ELSE x.reserved_until END,
               version = x.version + 1
         WHERE x.id = p_redemption AND x.tenant_id = p_tenant AND x.status = 'reserved'
           AND (x.provider_subscription_id IS NULL OR x.provider_subscription_id = p_provider_subscription_id)
        RETURNING x.* INTO r;
        IF r.id IS NULL THEN
            RAISE EXCEPTION 'COUPON_RESERVATION_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = p_provider_subscription_id, plan_price_id = p_plan_price_id, provider_status = 'created',
           checkout_started_at = p_now, funded_until = r.free_until, version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', 'incomplete', 'incomplete', 'owner',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id, 'plan_price_id', p_plan_price_id,
                               'trial_eligible', s.trial_eligible, 'redemption_id', r.id), p_now);
    RETURN jsonb_build_object('tenant_id', p_tenant, 'provider_subscription_id', p_provider_subscription_id,
                              'trial_eligible', s.trial_eligible, 'redemption_id', r.id);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz, uuid) TO service_role;
COMMENT ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz, uuid) IS
    '13B-08b (ADV-1): begin_checkout (000192) linking only the given live reservation of the clinic (COUPON_RESERVATION_INVALID otherwise); NULL links none.';

CREATE OR REPLACE FUNCTION billing_internal.begin_checkout(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
    -- 13B-08b: the coupon-less form (no reservation is linked).
    SELECT billing_internal.begin_checkout(p_tenant, p_provider_subscription_id, p_plan_price_id, p_allow_unlinked_price, p_now, NULL::uuid)
$$;

CREATE FUNCTION public.billing_begin_checkout_system(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz,
    p_redemption uuid
)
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
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN billing_internal.begin_checkout(p_tenant, p_provider_subscription_id, p_plan_price_id, p_allow_unlinked_price, p_now, p_redemption);
END;
$$;
REVOKE ALL ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz, uuid) TO service_role;
COMMENT ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz, uuid) IS
    '13B-08b: the owner checkout action''s entry with the reservation its Start took (service role): billing_internal.begin_checkout at the billing clock.';

CREATE OR REPLACE FUNCTION billing_internal.apply_provider_state(p_tenant uuid, p_snapshot jsonb, p_event_id text, p_now timestamptz)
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
    v_applied uuid;
    v_anchor timestamptz;
BEGIN
    IF p_now IS NULL OR p_tenant IS NULL OR (p_event_id IS NOT NULL AND p_event_id !~ '^[A-Za-z0-9_-]{1,64}$') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    v_fetched := (p_snapshot ->> 'fetched_at')::timestamptz;
    v_paid := (p_snapshot ->> 'paid_count')::integer;

    SELECT * INTO v_sub FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_sub.provider_subscription_id IS NULL
       OR v_sub.provider_subscription_id IS DISTINCT FROM (p_snapshot ->> 'subscription_id')
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL AND (p_snapshot ->> 'tenant_id') <> p_tenant::text) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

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
           funded_by = v_new.funded_by,
           version = s.version + 1,
           updated_at = p_now
     WHERE s.tenant_id = p_tenant
    RETURNING s.version INTO v_version;

    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, provider_event_id,
                                            payload, occurred_at)
    VALUES (p_tenant, 'base', v_res ->> 'event_type', v_sub.status, v_new.status, 'provider', p_event_id,
            jsonb_build_object('transition', v_t, 'provider_status', p_snapshot ->> 'status', 'paid_count', v_paid),
            p_now);

    -- 13B-06 (SUB §14.5 step 4): the coupon reserved for this subscription is applied with the mandate (T1, or T2 without a trial).
    IF v_sub.status = 'incomplete' AND v_t IN ('T1', 'T2') THEN
        v_applied := billing_internal.coupon_apply(p_tenant, p_snapshot ->> 'subscription_id', p_now);
        -- 13B-08b (ADV-1): fail closed: a deferred first debit (or a stored funded_until) with no live redemption behind it is free
        -- time nobody granted: recorded and alerted (coupon_unbacked) for the admin to correct.
        v_anchor := ((((coalesce((p_snapshot ->> 'authenticated_at')::timestamptz, p_now) AT TIME ZONE 'Asia/Kolkata')::date
                       + coalesce((v_cfg ->> 'trial_days')::integer, 14)) + time '10:00') AT TIME ZONE 'Asia/Kolkata');
        IF v_applied IS NULL AND (v_sub.funded_until IS NOT NULL OR (p_snapshot ->> 'start_at')::timestamptz > v_anchor) THEN
            INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
            VALUES ('coupon_unbacked', p_tenant, p_now, jsonb_build_object('subscription', p_snapshot ->> 'subscription_id',
                    'start_at', p_snapshot ->> 'start_at', 'funded_until', v_sub.funded_until));
        END IF;
    END IF;

    PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
    RETURN jsonb_build_object('outcome', 'applied', 'transition', v_t, 'from_status', v_sub.status, 'status', v_new.status,
                              'version', v_version);
END;
$$;

CREATE FUNCTION ops.alert_rule_coupon_unbacked(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH f AS (
        SELECT count(*) AS n FROM billing_internal.reconcile_findings r
         WHERE r.kind = 'coupon_unbacked' AND r.found_at > now() - make_interval(hours => coalesce((p_params ->> 'window_hours')::int, 24)))
    SELECT f.n > 0, jsonb_build_object('unbacked', f.n) FROM f
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_coupon_unbacked(jsonb) FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO ops.alert_rules (rule, severity, fn, cooldown_minutes, params, description) VALUES
    ('coupon_unbacked', 'warn', 'ops.alert_rule_coupon_unbacked', 1440, '{"window_hours": 24}',
     'A mandate started with a deferred first debit but no live coupon redemption behind it (13B-08b ADV-1): check the clinic and correct the debit date.');

-- 2. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.release_stale_reservations(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_n integer;
BEGIN
    WITH x AS (
        UPDATE billing_internal.coupon_redemptions r
           SET status = 'released', ends_at = p_now, version = r.version + 1
         WHERE r.status = 'reserved' AND r.channel = 'checkout' AND r.reserved_until < p_now
           -- 13B-08b (ADV-2): never a reservation of the clinic's current provider subscription (checkout_expired releases those).
           AND NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions s
                            WHERE s.tenant_id = r.tenant_id AND s.provider_subscription_id = r.provider_subscription_id)
        RETURNING r.tenant_id)
    SELECT count(*) INTO v_n FROM x;
    RETURN v_n;
END;
$$;

-- 3. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.replacement_terms(p_tenant uuid, p_mode text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    v_anchor timestamptz;
    v_terms jsonb;
BEGIN
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied');
    v_anchor := CASE WHEN p_mode = 'repurchase' OR s.status = 'past_due' THEN NULL
                     WHEN s.status = 'trialing' THEN greatest(s.trial_end, coalesce(s.funded_until, s.trial_end))
                     ELSE s.current_period_end END;
    IF p_mode = 'reconfirm' THEN
        IF r.id IS NULL OR r.status <> 'reserved' OR NOT r.reconfirm OR s.status NOT IN ('trialing', 'active') THEN
            RETURN jsonb_build_object('allowed', false);
        END IF;
        v_anchor := CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END;
        v_terms := billing_internal.coupon_terms(r.coupon_id, coalesce(r.plan_price_id, s.plan_price_id), billing_internal.supply_type(p_tenant),
                                                 v_anchor);
        IF (v_terms ->> 'kind') IN ('percent', 'amount') AND (v_terms ->> 'offer_id') IS NULL THEN
            RETURN jsonb_build_object('allowed', false);
        END IF;
        RETURN jsonb_build_object('allowed', true, 'start_at', v_terms ->> 'start_at', 'offer_id', v_terms ->> 'offer_id');
    END IF;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    RETURN jsonb_build_object(
        'allowed', true,
        'start_at', CASE WHEN v_anchor > p_now THEN v_anchor END,
        -- §14.6 (13B-08b ADV-3): a `forever` offer always carries; resume carries another only before its first discounted cycle (a
        -- new subscription restarts the offer's cycle count); otherwise the remaining cycles are forfeited.
        'offer_id', CASE WHEN r.status = 'applied' AND c.kind IN ('percent', 'amount')
                              AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total)
                              AND (c.duration = 'forever' OR (p_mode = 'resume' AND r.cycles_used = 0)) THEN r.offer_id END);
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
    v_start timestamptz := (p_snapshot ->> 'start_at')::timestamptz;
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    v_funded timestamptz;
    v_trial_end timestamptz;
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
    v_funded := s.funded_until;
    v_trial_end := s.trial_end;
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied') FOR UPDATE;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;

    IF v_mode = 'reconfirm' AND r.id IS NOT NULL AND r.status = 'reserved' AND r.reconfirm THEN
        -- §14.5 step 6: the attached coupon now belongs to the new subscription; its first debit is the snapshot's start_at.
        IF c.kind IN ('free_cycles', 'uat') AND v_start IS NOT NULL
           AND v_start > (CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END) THEN
            v_funded := v_start;
        ELSIF c.kind = 'trial_extension' AND s.status = 'trialing' AND v_start IS NOT NULL AND v_start > s.trial_end THEN
            v_trial_end := v_start;
        END IF;
        UPDATE billing_internal.coupon_redemptions x
           SET status = 'applied', applied_at = p_now, reconfirm = false, provider_subscription_id = p_snapshot ->> 'subscription_id',
               start_at = v_start, free_until = CASE WHEN c.kind IN ('free_cycles', 'uat') THEN v_funded END,
               supply_type = coalesce(x.supply_type, billing_internal.supply_type(p_tenant)),
               offer_id = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   (SELECT o.provider_offer_id FROM billing_internal.coupon_provider_offers o
                     WHERE o.coupon_id = c.id AND o.plan_price_id = coalesce(x.plan_price_id, s.plan_price_id)
                       AND o.supply_type = billing_internal.supply_type(p_tenant)) END,
               discount_base_paise = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   (SELECT (billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                            pp.charge_amount_paise) ->> 'discount_base')::bigint
                      FROM public.plan_prices pp WHERE pp.id = coalesce(x.plan_price_id, s.plan_price_id)) ELSE 0 END,
               cycles_total = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   CASE c.duration WHEN 'once' THEN 1 WHEN 'repeating' THEN c.duration_cycles END
                   WHEN c.kind = 'free_cycles' THEN c.free_cycles ELSE 1 END,
               version = x.version + 1
         WHERE x.id = r.id;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.applied', s.status, s.status, 'owner',
                jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'channel', 'admin', 'free_until', v_funded), p_now);
    ELSIF r.id IS NOT NULL AND r.status = 'applied' AND c.kind IN ('percent', 'amount') AND c.duration <> 'forever'
          AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total)
          AND (v_mode = 'change_method' OR (v_mode = 'resume' AND r.cycles_used > 0)) THEN
        -- §14.6: a repeating/once offer does not carry to a new mandate; the remaining discounted cycles are forfeited.
        UPDATE billing_internal.coupon_redemptions x SET status = 'forfeited', ends_at = p_now, version = x.version + 1 WHERE x.id = r.id;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.forfeited', s.status, s.status, 'owner',
                jsonb_build_object('redemption_id', r.id, 'reason', v_mode), p_now);
    ELSIF r.id IS NOT NULL AND r.status = 'applied' THEN
        UPDATE billing_internal.coupon_redemptions x SET provider_subscription_id = p_snapshot ->> 'subscription_id', version = x.version + 1
         WHERE x.id = r.id;
    END IF;

    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = s.pending_provider_subscription_id, pending_provider_subscription_id = NULL, pending_mode = NULL,
           pending_started_at = NULL, provider_status = v_status, provider_paid_count = 0, provider_synced_at = NULL,
           cancel_at_period_end = false, canceled_at = NULL, cancel_source = NULL, mandate_revoked_at = NULL,
           mandate_authenticated_at = coalesce((p_snapshot ->> 'authenticated_at')::timestamptz, p_now),
           mandate_method = coalesce(p_snapshot -> 'mandate' ->> 'method', t.mandate_method),
           mandate_display = coalesce(p_snapshot -> 'mandate' ->> 'display', t.mandate_display),
           trial_end = CASE WHEN t.status = 'trialing' THEN v_trial_end ELSE t.trial_end END,
           funded_until = CASE WHEN v_mode = 'repurchase' THEN NULL ELSE v_funded END,
           access_ends_at = CASE
               WHEN v_mode IN ('resume', 'change_method', 'reconfirm') AND t.status = 'trialing'
                   THEN greatest(v_trial_end, coalesce(v_funded, v_trial_end)) + v_buffer
               WHEN v_mode IN ('resume', 'change_method', 'reconfirm') AND t.status = 'active'
                   THEN greatest(t.current_period_end, coalesce(v_funded, t.current_period_end)) + v_buffer
               ELSE t.access_ends_at END,
           version = t.version + 1, updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', CASE v_mode WHEN 'resume' THEN 'subscription.resumed' WHEN 'change_method' THEN 'mandate.replaced'
                                          WHEN 'reconfirm' THEN 'mandate.reconfirmed' ELSE 'subscription.repurchased' END,
            s.status, s.status, 'provider',
            jsonb_build_object('mode', v_mode, 'provider_subscription_id', p_snapshot ->> 'subscription_id'), p_now);

    -- The old subscription: at cycle end when its mandate covers a running paid cycle (method change, re-confirm), else now.
    PERFORM billing_internal.queue_cancel(v_old, p_tenant, v_mode IN ('change_method', 'reconfirm') AND s.status = 'active',
                                          'replaced_' || v_mode);
    v_res := jsonb_build_object('outcome', 'replaced', 'mode', v_mode, 'old_subscription_id', v_old,
                                'old_at_cycle_end', v_mode IN ('change_method', 'reconfirm') AND s.status = 'active');
    IF v_mode = 'repurchase' THEN
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, NULL, p_now));
    END IF;
    RETURN v_res;
END;
$$;

-- 4. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.settle_refund(p_refund jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_rid text := p_refund ->> 'id';
    v_pid text := p_refund ->> 'payment_id';
    v_status text := p_refund ->> 'status';
    v_amount bigint;
    v_receipt text := p_refund ->> 'receipt';
    pay public.saas_payments;
    rf billing_internal.saas_refunds;
    v_new_status text;
    v_note uuid;
    v_imported boolean := false;
    v_finding text := 'refund_imported';
    v_sub text;
BEGIN
    IF v_rid IS NULL OR v_rid !~ '^[A-Za-z0-9_]{1,64}$' OR v_pid IS NULL OR v_pid !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('pending', 'processed', 'failed', 'created') OR (p_refund ->> 'amount') !~ '^[0-9]{1,12}$'
       OR (v_receipt IS NOT NULL AND v_receipt !~ '^[A-Za-z0-9_]{1,40}$') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_amount := (p_refund ->> 'amount')::bigint;
    SELECT * INTO pay FROM public.saas_payments p WHERE p.provider_payment_id = v_pid FOR UPDATE;
    IF NOT FOUND THEN
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_unknown_payment', NULL, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid));
        RETURN jsonb_build_object('outcome', 'unknown_payment');
    END IF;
    -- 13B-08b (ADV-4, ADV-8): by provider id; else by our receipt, on THIS payment and only while that row has no other provider id.
    SELECT * INTO rf FROM billing_internal.saas_refunds r WHERE r.provider_refund_id = v_rid FOR UPDATE;
    IF rf.id IS NOT NULL AND rf.saas_payment_id <> pay.id THEN
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_receipt_mismatch', pay.tenant_id, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid));
        RETURN jsonb_build_object('outcome', 'mismatch');
    END IF;
    IF rf.id IS NULL AND v_receipt IS NOT NULL THEN
        SELECT * INTO rf FROM billing_internal.saas_refunds r WHERE r.idempotency_key = v_receipt FOR UPDATE;
        IF rf.id IS NOT NULL AND rf.saas_payment_id <> pay.id THEN
            v_finding := 'refund_receipt_mismatch';
            rf := NULL;
        ELSIF rf.id IS NOT NULL AND rf.provider_refund_id IS NOT NULL AND rf.provider_refund_id <> v_rid THEN
            -- A second provider refund under one receipt: a separate refund (money moved twice), imported and alerted.
            v_finding := 'refund_duplicate';
            rf := NULL;
        END IF;
    END IF;
    IF rf.id IS NULL THEN
        -- A refund made outside the app (the Razorpay Dashboard): imported so the ledger stays complete, and alerted (§14.7).
        IF v_amount <= 0 OR v_amount > pay.amount_paise THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        INSERT INTO billing_internal.saas_refunds AS r (tenant_id, saas_payment_id, provider_refund_id, amount_paise, status, reason_code,
                                                        reason, channel, idempotency_key, created_at)
        VALUES (pay.tenant_id, pay.id, v_rid, v_amount, 'requested', 'other', 'Imported: a refund made outside the app', 'provider',
                'imp_' || left(regexp_replace(v_rid, '[^A-Za-z0-9]', '', 'g'), 36), p_now)
        RETURNING r.* INTO rf;
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES (v_finding, pay.tenant_id, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid, 'amount_paise', v_amount));
        v_imported := true;
    END IF;
    IF rf.provider_refund_id IS NULL THEN
        UPDATE billing_internal.saas_refunds r SET provider_refund_id = v_rid WHERE r.id = rf.id;
    END IF;
    v_new_status := CASE v_status WHEN 'processed' THEN 'processed' WHEN 'failed' THEN 'failed' ELSE 'requested' END;
    SELECT s.status INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = pay.tenant_id;
    IF rf.status = 'requested' AND v_new_status = 'processed' THEN
        UPDATE billing_internal.saas_refunds r
           SET status = 'processed', processed_at = p_now, amount_paise = v_amount,
               speed_processed = CASE WHEN p_refund ->> 'speed_processed' IN ('normal', 'instant', 'optimum') THEN p_refund ->> 'speed_processed' END
         WHERE r.id = rf.id;
        UPDATE public.saas_payments p
           SET refunded_paise = least(p.amount_paise, (SELECT coalesce(sum(r.amount_paise), 0) FROM billing_internal.saas_refunds r
                                                        WHERE r.saas_payment_id = p.id AND r.status = 'processed')),
               updated_at = now()
         WHERE p.id = pay.id;
        UPDATE public.saas_payments p SET status = 'refunded' WHERE p.id = pay.id AND p.refunded_paise >= p.amount_paise;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (pay.tenant_id, 'base', 'refund.processed', v_sub, v_sub, 'provider',
                jsonb_build_object('refund_id', rf.id, 'amount_paise', v_amount, 'imported', v_imported), p_now);
        v_note := billing_internal.issue_credit_note(rf.id, p_now);
        RETURN jsonb_build_object('outcome', 'processed', 'refund_id', rf.id, 'credit_note_id', v_note, 'imported', v_imported);
    ELSIF rf.status = 'requested' AND v_new_status = 'failed' THEN
        UPDATE billing_internal.saas_refunds r SET status = 'failed', failed_at = p_now WHERE r.id = rf.id;
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_failed', pay.tenant_id, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid, 'amount_paise', v_amount));
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (pay.tenant_id, 'base', 'refund.failed', v_sub, v_sub, 'provider', jsonb_build_object('refund_id', rf.id, 'amount_paise', v_amount),
                p_now);
        RETURN jsonb_build_object('outcome', 'failed', 'refund_id', rf.id, 'imported', v_imported);
    END IF;
    RETURN jsonb_build_object('outcome', CASE WHEN rf.status = v_new_status OR rf.status <> 'requested' THEN 'unchanged' ELSE 'pending' END,
                              'refund_id', rf.id, 'imported', v_imported);
END;
$$;

-- 13B-08b: the refund entry's writes run in definer functions (the service role holds only SELECT on saas_refunds; the 000193 `attempt`
-- update was refused for it and ignored by the job).
CREATE FUNCTION billing_internal.refund_attempt(p_refund uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE billing_internal.saas_refunds r SET attempts = r.attempts + 1 WHERE r.id = p_refund AND r.status = 'requested';
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.refund_attempt(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.refund_attempt(uuid) TO service_role;

-- (ISO-2, ADV-9) the provider refused the refund for good: the row fails (its headroom is free again), alerted, an event.
CREATE FUNCTION billing_internal.refund_fail(p_refund uuid, p_code text, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    rf billing_internal.saas_refunds;
    v_sub text;
BEGIN
    UPDATE billing_internal.saas_refunds r SET status = 'failed', failed_at = p_now
     WHERE r.id = p_refund AND r.status = 'requested'
    RETURNING r.* INTO rf;
    IF rf.id IS NULL THEN
        RETURN false;
    END IF;
    SELECT s.status INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = rf.tenant_id;
    INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
    VALUES ('refund_failed', rf.tenant_id, p_now, jsonb_build_object('refund_id', rf.id, 'amount_paise', rf.amount_paise,
            'code', CASE WHEN p_code ~ '^[a-z_]{1,40}$' THEN p_code END));
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (rf.tenant_id, 'base', 'refund.failed', v_sub, v_sub, 'provider', jsonb_build_object('refund_id', rf.id, 'amount_paise', rf.amount_paise),
            p_now);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.refund_fail(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.refund_fail(uuid, text, timestamptz) TO service_role;

-- (ADV-4) after settling a payment's refunds the provider's refunded sum must equal our processed sum: else a refund_mismatch finding
-- (once a day per payment). Nothing to compare while one of ours is still requested.
CREATE FUNCTION billing_internal.refund_verify_payment(p_payment_id text, p_amount_refunded bigint, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    pay public.saas_payments;
    v_processed bigint;
BEGIN
    SELECT * INTO pay FROM public.saas_payments p WHERE p.provider_payment_id = p_payment_id;
    IF pay.id IS NULL OR EXISTS (SELECT 1 FROM billing_internal.saas_refunds r WHERE r.saas_payment_id = pay.id AND r.status = 'requested') THEN
        RETURN false;
    END IF;
    SELECT coalesce(sum(r.amount_paise), 0) INTO v_processed FROM billing_internal.saas_refunds r
     WHERE r.saas_payment_id = pay.id AND r.status = 'processed';
    IF coalesce(p_amount_refunded, 0) = v_processed THEN
        RETURN false;
    END IF;
    INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
    SELECT 'refund_mismatch', pay.tenant_id, p_now,
           jsonb_build_object('payment', pay.provider_payment_id, 'provider_refunded', p_amount_refunded, 'ours', v_processed)
     WHERE NOT EXISTS (SELECT 1 FROM billing_internal.reconcile_findings f
                        WHERE f.kind = 'refund_mismatch' AND f.tenant_id = pay.tenant_id AND f.found_at > p_now - interval '1 day'
                          AND f.details ->> 'payment' = pay.provider_payment_id);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.refund_verify_payment(text, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.refund_verify_payment(text, bigint, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.billing_refund_system(p_action text, p_refund uuid, p_args jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_out jsonb;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'get' THEN
        SELECT jsonb_build_object('refund_id', r.id, 'status', r.status, 'amount_paise', r.amount_paise, 'speed', r.speed_requested,
                                  'idempotency_key', r.idempotency_key, 'payment_id', p.provider_payment_id,
                                  'provider_refund_id', r.provider_refund_id)
          INTO v_out
          FROM billing_internal.saas_refunds r JOIN public.saas_payments p ON p.id = r.saas_payment_id
         WHERE r.id = p_refund;
        RETURN v_out;
    ELSIF p_action = 'attempt' THEN
        RETURN to_jsonb(billing_internal.refund_attempt(p_refund));
    ELSIF p_action = 'settle' THEN
        RETURN billing_internal.settle_refund(p_args, p_now);
    ELSIF p_action = 'fail' THEN
        RETURN to_jsonb(billing_internal.refund_fail(p_refund, p_args ->> 'code', p_now));
    ELSIF p_action = 'verify_payment' THEN
        RETURN jsonb_build_object('mismatch', billing_internal.refund_verify_payment(p_args ->> 'payment_id',
                                                                                     (p_args ->> 'amount_refunded')::bigint, p_now));
    ELSIF p_action = 'finish_event' THEN
        PERFORM billing_internal.webhook_event_finish(p_args ->> 'event_id', p_args ->> 'error', p_now);
        RETURN 'true'::jsonb;
    ELSIF p_action = 'check_payment' THEN
        RETURN (SELECT jsonb_build_object(
                    'known', true,
                    'fetch', coalesce((p_args ->> 'amount_refunded')::bigint, 0)
                                 <> coalesce((SELECT sum(r.amount_paise) FROM billing_internal.saas_refunds r
                                               WHERE r.saas_payment_id = p.id AND r.status = 'processed'), 0)
                             OR EXISTS (SELECT 1 FROM billing_internal.saas_refunds r WHERE r.saas_payment_id = p.id AND r.status = 'requested'))
                  FROM public.saas_payments p WHERE p.provider_payment_id = p_args ->> 'payment_id');
    ELSIF p_action = 'pending' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('refund_id', r.id, 'payment_id', p.provider_payment_id) ORDER BY r.created_at)
                           FROM (SELECT * FROM billing_internal.saas_refunds x WHERE x.status = 'requested' ORDER BY x.created_at LIMIT 200) r
                           JOIN public.saas_payments p ON p.id = r.saas_payment_id), '[]'::jsonb);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
COMMENT ON FUNCTION public.billing_refund_system(text, uuid, jsonb, timestamptz) IS
    '13B-07/13B-08b: the refund jobs'' entry (service role): get | attempt | settle (a fetched provider refund) | fail (refused by the provider) | verify_payment | finish_event | check_payment (reconcile) | pending.';

CREATE OR REPLACE FUNCTION ops.alert_rule_billing_refund_attention(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH f AS (
        SELECT count(*) FILTER (WHERE r.kind = 'refund_imported') AS imported, count(*) FILTER (WHERE r.kind = 'refund_failed') AS failed,
               count(*) FILTER (WHERE r.kind NOT IN ('refund_imported', 'refund_failed')) AS other
          FROM billing_internal.reconcile_findings r
         WHERE r.kind IN ('refund_imported', 'refund_failed', 'refund_unknown_payment', 'refund_duplicate', 'refund_receipt_mismatch',
                          'refund_mismatch', 'cancel_race_manual')
           AND r.found_at > now() - make_interval(hours => coalesce((p_params ->> 'window_hours')::int, 24)))
    SELECT f.imported + f.failed + f.other > 0, jsonb_build_object('imported', f.imported, 'failed', f.failed, 'other', f.other) FROM f
$$;

-- 5. ----------------------------------------------------------------------------------------------------------------------------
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
    s public.tenant_subscriptions;
    v_refund jsonb;
BEGIN
    IF p_tenant IS NULL OR p_payment IS NULL OR (p_payment ->> 'id') !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('created', 'authorized', 'captured', 'failed', 'refunded') OR v_amount IS NULL OR v_amount < 0 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant AND t.provider_subscription_id = p_subscription_id;
    IF NOT FOUND THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.saas_payments AS sp (tenant_id, provider_payment_id, provider_subscription_id, amount_paise, status, method, captured_at)
    VALUES (p_tenant, p_payment ->> 'id', p_subscription_id, v_amount, v_status,
            CASE WHEN p_method IN ('upi', 'card', 'emandate', 'nach') THEN p_method ELSE 'other' END,
            CASE WHEN v_status IN ('captured', 'refunded') THEN v_at END)
    ON CONFLICT (provider_payment_id) DO UPDATE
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
    IF v_status = 'captured' AND v_amount > 500 THEN
        v_new := NOT EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.payment_id = v_id AND i.doc_type = 'invoice');
        v_invoice := billing_internal.issue_invoice(v_id, p_now);
        -- 13B-07 (D-16, SUB §6.3): a charge captured after the owner cancelled raced the cancellation: refunded automatically in full
        -- (once per payment), with its credit note when the refund is processed. Access does not change.
        IF s.cancel_source = 'owner' AND s.canceled_at IS NOT NULL AND v_at > s.canceled_at
           AND NOT EXISTS (SELECT 1 FROM billing_internal.saas_refunds r WHERE r.saas_payment_id = v_id AND r.reason_code = 'cancel_race') THEN
            -- 13B-08b (ISO-8, ADV-7): a refused refund (too old, no headroom) never rolls the payment back: a manual task instead.
            BEGIN
                v_refund := billing_internal.refund_request(v_id, v_amount, 'normal', 'cancel_race',
                                                            'A charge after the owner cancelled (automatic)', NULL, 'system', p_now);
            EXCEPTION WHEN sqlstate 'P0001' OR sqlstate 'P0002' THEN
                INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
                VALUES ('cancel_race_manual', p_tenant, p_now, jsonb_build_object('payment', p_payment ->> 'id', 'reason', left(SQLERRM, 64)));
            END;
        END IF;
    END IF;
    RETURN jsonb_build_object('payment_id', v_id, 'invoice_id', v_invoice, 'invoice_new', v_new,
                              'invoice_number', (SELECT i.number FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'total_paise', (SELECT i.total_paise FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'cancel_race_refund', v_refund ->> 'refund_id',
                              'notify_to', CASE WHEN v_new THEN coalesce(
                                  (SELECT b.billing_email FROM public.billing_profiles b WHERE b.tenant_id = p_tenant),
                                  (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                                    WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)) END);
END;
$$;

-- 6. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION platform.apply_coupon_to_tenant(p_tenant uuid, p_code text, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    s public.tenant_subscriptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_owner uuid;
    v_price uuid;
    v_check text;
    v_reconfirm boolean;
    v_id uuid;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.status = 'incomplete' THEN
        v_reconfirm := false;
    ELSIF s.status IN ('trialing', 'active') AND NOT s.cancel_at_period_end AND s.pending_provider_subscription_id IS NULL THEN
        -- §14.5 step 6: after the mandate the provider subscription cannot take a new start or (UPI) an offer: the owner re-confirms.
        v_reconfirm := true;
    ELSE
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied')) THEN
        RAISE 'COUPON_STACKING' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = billing_internal.normalise_code(p_code);
    IF k.id IS NULL THEN
        RAISE 'COUPON_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM 1 FROM billing_internal.coupons x WHERE x.id = k.coupon_id FOR UPDATE;
    PERFORM 1 FROM billing_internal.coupon_codes x WHERE x.id = k.id FOR UPDATE;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    SELECT m.user_id INTO v_owner FROM public.memberships m
     WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1;
    v_price := coalesce(s.plan_price_id, billing_internal.standard_price(now()));
    v_check := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, v_owner, v_price, now());
    IF v_check IS NOT NULL
       OR (c.kind = 'trial_extension' AND s.status <> 'trialing' AND NOT (s.status = 'incomplete' AND s.trial_eligible))
       OR (s.status = 'incomplete' AND c.kind IN ('free_cycles', 'uat') AND NOT s.trial_eligible) THEN
        RAISE 'COUPON_%', upper(coalesce(v_check, 'invalid')) USING ERRCODE = 'P0001';
    END IF;
    -- 13B-08b (ISO-10, ADV-5): the checkout's D-10 gate: without open sign-up and a GSTIN only a uat code that defers the next debit.
    IF NOT billing_internal.signup_open() AND (c.kind <> 'uat' OR c.free_until <= coalesce(
           CASE s.status WHEN 'trialing' THEN s.trial_end WHEN 'active' THEN s.current_period_end END,
           billing_internal.checkout_base_start(p_tenant, v_price, now()))) THEN
        RAISE 'COUPON_SIGNUP_CLOSED' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO billing_internal.coupon_redemptions AS x (coupon_id, coupon_code_id, tenant_id, owner_user_id, plan_price_id, channel,
                                                        applied_by, status, reserved_until, reconfirm, reason)
    VALUES (c.id, k.id, p_tenant, v_owner, v_price, 'admin', v_actor, 'reserved', NULL, v_reconfirm, v_reason)
    RETURNING x.id INTO v_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (p_tenant, 'base', 'coupon.reserved', s.status, s.status, 'platform_admin', v_actor, v_reason,
            jsonb_build_object('redemption_id', v_id, 'kind', c.kind, 'channel', 'admin', 'reconfirm', v_reconfirm));
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.applied_to_tenant', p_tenant,
            jsonb_build_object('redemption_id', v_id, 'coupon_id', c.id, 'reconfirm', v_reconfirm, 'reason', v_reason));
    RETURN jsonb_build_object('redemption_id', v_id, 'reconfirm', v_reconfirm);
END;
$$;

ALTER TABLE billing_internal.coupons ADD CONSTRAINT coupons_uat_free_after_window CHECK (kind <> 'uat' OR free_until >= valid_to) NOT VALID;
ALTER TABLE billing_internal.coupons VALIDATE CONSTRAINT coupons_uat_free_after_window;

-- 7. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.coupon_apply(p_tenant uuid, p_subscription_id text, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    g jsonb;
    v_status text;
BEGIN
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'applied', applied_at = p_now, reserved_until = NULL, reconfirm = false, version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.provider_subscription_id = p_subscription_id
    RETURNING x.* INTO r;
    IF r.id IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;
    IF c.kind = 'uat' AND c.free_until > p_now THEN
        FOR g IN SELECT * FROM jsonb_array_elements(c.grant_entitlements) LOOP
            INSERT INTO public.tenant_entitlement_overrides AS o (tenant_id, key, enabled, limit_value, expires_at, reason, granted_by)
            VALUES (p_tenant, g ->> 'key', coalesce((g ->> 'enabled')::boolean, true), (g ->> 'limit_value')::bigint, c.free_until,
                    'coupon:' || c.name, r.applied_by)
            -- 13B-08b (ADV-11, ISO-7): an existing override is replaced only by a grant that dominates it (this coupon's own, or an
            -- earlier expiry with no stronger value); a longer or stronger grant is never shortened.
            ON CONFLICT (tenant_id, key) DO UPDATE
               SET enabled = excluded.enabled, limit_value = excluded.limit_value, expires_at = excluded.expires_at,
                   reason = excluded.reason, granted_by = excluded.granted_by, created_at = now()
             WHERE o.reason = excluded.reason
                OR (o.expires_at IS NOT NULL AND o.expires_at < excluded.expires_at
                    AND (excluded.enabled OR NOT o.enabled)
                    AND coalesce(excluded.limit_value, 0) >= coalesce(o.limit_value, 0));
        END LOOP;
    END IF;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'coupon.applied', v_status, v_status, 'provider',
            jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'free_until', r.free_until, 'cycles_total', r.cycles_total),
            p_now);
    RETURN r.id;
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.coupon_forfeit_on_expiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    IF NEW.status = 'expired' AND OLD.status IS DISTINCT FROM 'expired' THEN
        UPDATE billing_internal.coupon_redemptions x
           SET status = CASE WHEN x.status = 'reserved' THEN 'released' ELSE 'forfeited' END, ends_at = now(), version = x.version + 1
         WHERE x.tenant_id = NEW.tenant_id AND x.status IN ('reserved', 'applied')
        RETURNING x.id INTO v_id;
        IF v_id IS NOT NULL THEN
            -- 13B-08b (ADV-11): the UAT grants this coupon wrote (and still holds) end with it.
            DELETE FROM public.tenant_entitlement_overrides o
             USING billing_internal.coupon_redemptions x JOIN billing_internal.coupons c ON c.id = x.coupon_id
             WHERE x.id = v_id AND o.tenant_id = NEW.tenant_id AND c.kind = 'uat'
               AND o.reason = 'coupon:' || c.name AND o.expires_at IS NOT DISTINCT FROM c.free_until;
            INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload)
            VALUES (NEW.tenant_id, 'base', 'coupon.forfeited', OLD.status, NEW.status, 'system', jsonb_build_object('redemption_id', v_id));
        END IF;
        UPDATE public.tenant_subscriptions t SET funded_by = NULL WHERE t.tenant_id = NEW.tenant_id AND t.funded_by IS NOT NULL;
    END IF;
    RETURN NULL;
END;
$$;

-- 8. ----------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.alert_rule_credit_note_reporting_due(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    -- GST (CGST Act s.34): a credit note is declared by 30 November after the FY ends; warn from `days_before` (30) days earlier.
    WITH due AS (
        -- 13B-08b (ISO-6): the deadline follows the FY of the ORIGINAL invoice (s.34), not the credit note's own FY.
        SELECT o.fy, count(*) AS n
          FROM public.saas_invoices i JOIN public.saas_invoices o ON o.id = i.credit_note_of
         WHERE i.doc_type = 'credit_note'
           AND o.fy > coalesce((SELECT ps.credit_notes_reported_through_fy FROM public.platform_settings ps WHERE ps.id), '')
           AND now() >= make_timestamptz(substr(o.fy, 1, 4)::int + 1, 11, 30, 23, 59, 59, 'Asia/Kolkata')
                        - make_interval(days => coalesce((p_params ->> 'days_before')::int, 30))
         GROUP BY o.fy)
    SELECT coalesce(sum(due.n), 0) > 0, jsonb_build_object('credit_notes', coalesce(sum(due.n), 0), 'fys', coalesce(jsonb_agg(due.fy), '[]'::jsonb))
      FROM due
$$;

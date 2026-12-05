-- Migration: 000195_platform_coupon_reads.sql
-- V2-13c plan 13C-05 (SUB-COUPON-06: the admin Coupons screen and the Refund action; SUB §14.3, §14.7; T-13C-01, T-13C-02, T-13C-06).
--
-- 1. Reads (actor rule, closed keys): platform.coupon_list() (campaigns with their terms and counts) and platform.coupon_detail(coupon)
--    (terms, code counts by status, provider offers, redemptions with the clinic name). A code itself is NEVER returned by a read: it is
--    shown once, by platform.generate_codes, and exported to CSV in the browser (13B-06).
--    Capped at 500 campaigns / 500 redemptions (with the totals). coupon_detail is audited (coupon.detail), as tenant.detail is.
-- 2. platform.refund_payment_once(tenant, payment, amount, speed, reason_code, reason, request): platform.refund_payment (13B-07) behind
--    a client request id: a repeated request (a double click, a retried submit) answers the first result and requests nothing new
--    (private.platform_refund_requests, postgres only); the same id with other terms, another payment or another admin is refused.
--    The payment must belong to the named clinic. A ui caller (portal) needs a recent TOTP step-up on its JWT
--    (private.assert_recent_auth('sensitive'), D-11): the portal's Refund asks for a code every time, and a direct PostgREST call
--    with an old aal2 session is refused (RECENT_AUTH_REQUIRED).
-- 3. Caller-bound portal entries (SECURITY INVOKER, authenticated only, as 000187/000188) for the reads and for the 13b-ii platform
--    writes the screens call: create_coupon, generate_codes, register_provider_offer, set_coupon_status, revoke_redemption,
--    apply_coupon_to_tenant, refund_payment_once.
-- 4. public.my_saas_refunds() (13b-ii FF-17): the clinic's refunds for its owner/admin (authz.billing_tenant_ids, as my_billing_overview):
--    amount, status, speed asked and used, dates and the credit note number; no ids, no admin reason, no provider ids. Newest 24.

-- 1. ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.coupon_list(p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'name', c.name, 'purpose', c.purpose, 'kind', c.kind, 'status', c.status,
        'percent_bp', c.percent_bp, 'amount_off_paise', c.amount_off_paise, 'free_cycles', c.free_cycles,
        'trial_extra_days', c.trial_extra_days, 'free_until', c.free_until, 'duration', c.duration,
        'valid_from', c.valid_from, 'valid_to', c.valid_to, 'max_redemptions', c.max_redemptions, 'created_at', c.created_at,
        'codes', (SELECT count(*) FROM billing_internal.coupon_codes k WHERE k.coupon_id = c.id),
        'redemptions', (SELECT count(*) FROM billing_internal.coupon_redemptions r WHERE r.coupon_id = c.id))
        ORDER BY c.created_at DESC) FROM (SELECT * FROM billing_internal.coupons x ORDER BY x.created_at DESC LIMIT 500) c), '[]'::jsonb);
END;
$$;

CREATE FUNCTION platform.coupon_detail(p_coupon uuid, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    c billing_internal.coupons;
    v_total bigint;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon;
    IF NOT FOUND THEN
        RAISE 'COUPON_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT count(*) INTO v_total FROM billing_internal.coupon_redemptions r WHERE r.coupon_id = c.id;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, payload)
    VALUES (v_actor, v_channel, 'coupon.detail', jsonb_build_object('coupon_id', c.id, 'redemptions', v_total));
    RETURN jsonb_build_object(
        'coupon', jsonb_build_object(
            'id', c.id, 'name', c.name, 'purpose', c.purpose, 'kind', c.kind, 'status', c.status,
            'percent_bp', c.percent_bp, 'amount_off_paise', c.amount_off_paise, 'free_cycles', c.free_cycles,
            'trial_extra_days', c.trial_extra_days, 'free_until', c.free_until, 'duration', c.duration,
            'duration_cycles', c.duration_cycles, 'valid_from', c.valid_from, 'valid_to', c.valid_to,
            'max_redemptions', c.max_redemptions, 'max_per_owner', c.max_per_owner, 'max_per_tenant', c.max_per_tenant,
            'first_subscription_only', c.first_subscription_only, 'min_base_amount_paise', c.min_base_amount_paise,
            'grant_entitlements', c.grant_entitlements, 'created_at', c.created_at),
        -- Counts only: a code is shown once, at generation.
        'codes', coalesce((SELECT jsonb_object_agg(s.status, s.n) FROM (
            SELECT k.status, count(*) AS n FROM billing_internal.coupon_codes k WHERE k.coupon_id = c.id GROUP BY k.status) s), '{}'::jsonb),
        'assigned_codes', (SELECT count(*) FROM billing_internal.coupon_codes k WHERE k.coupon_id = c.id AND k.assigned_email IS NOT NULL),
        'offers', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id', o.id, 'supply_type', o.supply_type, 'provider', o.provider, 'provider_offer_id', o.provider_offer_id,
            'offer_amount_paise', o.offer_amount_paise, 'redemption_type', o.redemption_type, 'cycles', o.cycles,
            'registered_at', o.registered_at, 'verified_at', o.verified_at) ORDER BY o.registered_at)
            FROM billing_internal.coupon_provider_offers o WHERE o.coupon_id = c.id), '[]'::jsonb),
        'redemptions_total', v_total,
        'redemptions', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id', r.id, 'tenant_id', r.tenant_id, 'clinic_name', t.name, 'status', r.status, 'channel', r.channel,
            'applied_at', r.applied_at, 'start_at', r.start_at, 'free_until', r.free_until, 'ends_at', r.ends_at,
            'cycles_total', r.cycles_total, 'cycles_used', r.cycles_used) ORDER BY r.reserved_at DESC)
            FROM (SELECT * FROM billing_internal.coupon_redemptions y WHERE y.coupon_id = c.id ORDER BY y.reserved_at DESC LIMIT 500) r
            JOIN public.tenants t ON t.id = r.tenant_id), '[]'::jsonb));
END;
$$;

-- 2. ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE private.platform_refund_requests (
    request_id uuid PRIMARY KEY,
    payment_id uuid NOT NULL REFERENCES public.saas_payments (id) ON DELETE CASCADE,
    actor_id uuid NOT NULL,
    amount_paise bigint NOT NULL,
    speed text NOT NULL,
    reason_code text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_platform_refund_requests_payment ON private.platform_refund_requests (payment_id);
ALTER TABLE private.platform_refund_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.platform_refund_requests FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.platform_refund_requests IS
    'V2-13c 13C-05: the first result of each portal refund request id with its terms (a repeated submit answers it again). postgres only; RLS on, no policy.';

CREATE FUNCTION platform.refund_payment_once(p_tenant uuid, p_payment uuid, p_amount_paise bigint, p_speed text, p_reason_code text,
                                             p_reason text, p_request uuid, p_actor uuid DEFAULT NULL)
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
    v_prior private.platform_refund_requests;
    v_res jsonb;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    IF v_channel = 'ui' THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;
    IF p_request IS NULL OR p_tenant IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.saas_payments sp WHERE sp.id = p_payment AND sp.tenant_id = p_tenant) THEN
        RAISE 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('platform.refund:' || p_request::text, 0));
    SELECT * INTO v_prior FROM private.platform_refund_requests x WHERE x.request_id = p_request;
    IF FOUND THEN
        IF v_prior.payment_id IS DISTINCT FROM p_payment OR v_prior.actor_id IS DISTINCT FROM v_actor
           OR v_prior.amount_paise IS DISTINCT FROM p_amount_paise OR v_prior.speed IS DISTINCT FROM p_speed
           OR v_prior.reason_code IS DISTINCT FROM p_reason_code THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        RETURN v_prior.result || jsonb_build_object('replayed', true);
    END IF;
    v_res := platform.refund_payment(p_payment, p_amount_paise, p_speed, p_reason_code, p_reason, p_actor);
    INSERT INTO private.platform_refund_requests (request_id, payment_id, actor_id, amount_paise, speed, reason_code, result)
    VALUES (p_request, p_payment, v_actor, p_amount_paise, p_speed, p_reason_code, v_res);
    RETURN v_res || jsonb_build_object('replayed', false);
END;
$$;

DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY['platform.coupon_list(uuid)', 'platform.coupon_detail(uuid, uuid)',
                                 'platform.refund_payment_once(uuid, uuid, bigint, text, text, text, uuid, uuid)']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_sig);
    END LOOP;
END;
$$;

-- 3. ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.platform_coupon_list() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select platform.coupon_list() $$;
CREATE FUNCTION public.platform_coupon_detail(p_coupon uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.coupon_detail(p_coupon) $$;
CREATE FUNCTION public.platform_create_coupon(p_spec jsonb) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.create_coupon(p_spec)) $$;
CREATE FUNCTION public.platform_generate_codes(p_coupon uuid, p_count integer, p_prefix text, p_single_use boolean, p_assigned_emails text[])
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select platform.generate_codes(p_coupon, p_count, p_prefix, p_single_use, p_assigned_emails) $$;
CREATE FUNCTION public.platform_register_provider_offer(p_coupon uuid, p_plan_price uuid, p_supply_type text, p_provider_offer_id text,
                                                        p_offer_amount_paise bigint, p_redemption_type text, p_cycles integer)
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.register_provider_offer(p_coupon, p_plan_price, p_supply_type, p_provider_offer_id, p_offer_amount_paise,
                                                   p_redemption_type, p_cycles)) $$;
CREATE FUNCTION public.platform_set_coupon_status(p_coupon uuid, p_status text, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.set_coupon_status(p_coupon, p_status, p_reason)) $$;
CREATE FUNCTION public.platform_revoke_redemption(p_redemption uuid, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.revoke_redemption(p_redemption, p_reason)) $$;
CREATE FUNCTION public.platform_apply_coupon_to_tenant(p_tenant uuid, p_code text, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.apply_coupon_to_tenant(p_tenant, p_code, p_reason)) $$;
CREATE FUNCTION public.platform_refund_payment_once(p_tenant uuid, p_payment uuid, p_amount_paise bigint, p_speed text, p_reason_code text,
                                                    p_reason text, p_request uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select platform.refund_payment_once(p_tenant, p_payment, p_amount_paise, p_speed, p_reason_code, p_reason, p_request) $$;

DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY['public.platform_coupon_list()', 'public.platform_coupon_detail(uuid)', 'public.platform_create_coupon(jsonb)',
                                 'public.platform_generate_codes(uuid, integer, text, boolean, text[])',
                                 'public.platform_register_provider_offer(uuid, uuid, text, text, bigint, text, integer)',
                                 'public.platform_set_coupon_status(uuid, text, text)', 'public.platform_revoke_redemption(uuid, text)',
                                 'public.platform_apply_coupon_to_tenant(uuid, text, text)',
                                 'public.platform_refund_payment_once(uuid, uuid, bigint, text, text, text, uuid)']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END LOOP;
END;
$$;

-- 4. ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.my_saas_refunds()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.billing_tenant_ids() LIMIT 1);
BEGIN
    IF auth.uid() IS NULL OR v_tenant IS NULL THEN
        RETURN '[]'::jsonb;
    END IF;
    RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
        'amount_paise', r.amount_paise, 'status', r.status, 'speed_requested', r.speed_requested, 'speed_processed', r.speed_processed,
        'created_at', r.created_at, 'processed_at', r.processed_at, 'credit_note_number', i.number) ORDER BY r.created_at DESC)
        FROM (SELECT * FROM billing_internal.saas_refunds x WHERE x.tenant_id = v_tenant ORDER BY x.created_at DESC LIMIT 24) r
        LEFT JOIN public.saas_invoices i ON i.id = r.credit_note_id AND i.tenant_id = r.tenant_id), '[]'::jsonb);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.my_saas_refunds() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_saas_refunds() TO authenticated;
COMMENT ON FUNCTION public.my_saas_refunds() IS
    'V2-13c 13C-05 (13b-ii FF-17): the active billing clinic''s refunds for its owner/admin (newest 24): amount, status, speeds, dates, credit note number.';

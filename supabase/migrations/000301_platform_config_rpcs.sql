-- Migration: 000301_platform_config_rpcs.sql (provisional number; renumbered above feature/v2's highest at merge)
-- V2-13c plan 13C-02 (SUB-09: tenant detail and actions, Plans & prices, ops panels; SUB §8.1, §9.3; PO-21; decisions D-2,
-- D-12, D-13, D-14; threats T-13C-01, T-13C-02, T-13C-06). Every function: SECURITY DEFINER, search_path '', the actor rule first
-- (`private.platform_actor`), EXECUTE for authenticated and service_role only, one platform_audit_log row per write (and per
-- read that reveals owner contact data) in the same transaction. Each has a caller-bound `public.platform_<name>` entry
-- (SECURITY INVOKER, authenticated only) for the portal, as in 000300.
--
--   tenant_detail(tenant)                 closed jsonb: clinic, subscription (masked mandate), owner contact, counts (members,
--                                         patients, visits, storage objects/bytes), the last 50 subscription events, payments,
--                                         invoices, overrides, provider webhook events by type and time (no payload). Audited.
--   revoke_override(tenant, key, reason)  deletes a clinic's entitlement override (05-09b inherited item); event + audit.
--   update_settings(patch, reason)        platform_settings by a CLOSED key list: lock_window_days, purge_after_days,
--                                         pending_charge_buffer_hours, public_signup_open, supplier_gstin (format + checksum,
--                                         billing_internal.gstin_valid), supplier_state (GST state code), supplier_legal_name, sac.
--   set_plan_terms(plan, trial_days, first_charge_grace_days, renewal_grace_days, reason)
--                                         a plan's trial length and grace (applies to the next transition that reads them).
--   set_plan_entitlement(plan, key, enabled, limit, reason)
--                                         a plan's entitlement row; `ai.*` keys may be enabled only on a trial or `ai` plan (PO-21:
--                                         AI reaches a paying clinic only through an AI product or a per-clinic override).
--   request_reconcile(tenant, reason)     enqueues `billing.sync_subscription` for the clinic's provider subscription ("Reconcile
--                                         now": the provider is fetched and applied by the job, SUB §10.1).
--   replay_dead_letter(job, reason)       `ops.replay_job` behind the actor rule (D-13); audited.
--   dead_letters()                        the dead jobs (id, kind, attempts, last error code, dates; no payload).
--   rum_report(days)                      `ops.rum_report` behind the actor rule (D-13).
--   open_alerts()                         open ops alerts (rule, severity, counts, dates; no details).
--   reset_member_mfa_record(user, reason) D-14: records the assisted TOTP reset of a clinic user (identity checked by the admin
--                                         out of band) and answers the user's verified TOTP factor ids; the portal's
--                                         features/platform/system.ts then deletes them through the Auth admin API. Refused for a
--                                         platform admin (break-glass runbook instead) and for a user with no clinic membership.

-- 1. tenant_detail -------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.tenant_detail(p_tenant uuid, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_out jsonb;
    v_sub public.tenant_subscriptions;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    IF p_tenant IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
        RAISE 'TENANT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;

    SELECT jsonb_build_object(
        'tenant', (SELECT jsonb_build_object('id', t.id, 'name', t.name, 'created_at', t.created_at)
                     FROM public.tenants t WHERE t.id = p_tenant),
        'subscription', CASE WHEN v_sub.tenant_id IS NULL THEN NULL ELSE jsonb_build_object(
            'status', v_sub.status, 'version', v_sub.version,
            'plan_code', (SELECT p.code FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id WHERE pp.id = v_sub.plan_price_id),
            'charge_amount_paise', (SELECT pp.charge_amount_paise FROM public.plan_prices pp WHERE pp.id = v_sub.plan_price_id),
            'trial_start', v_sub.trial_start, 'trial_end', v_sub.trial_end,
            'current_period_start', v_sub.current_period_start, 'current_period_end', v_sub.current_period_end,
            'access_ends_at', v_sub.access_ends_at, 'cancel_at_period_end', v_sub.cancel_at_period_end,
            'canceled_at', v_sub.canceled_at, 'cancel_source', v_sub.cancel_source,
            'past_due_since', v_sub.past_due_since, 'grace_until', v_sub.grace_until, 'halted_at', v_sub.halted_at,
            'expired_at', v_sub.expired_at, 'archive_at', v_sub.archive_at, 'archived_at', v_sub.archived_at,
            'purge_at', v_sub.purge_at, 'purged_at', v_sub.purged_at, 'comp_until', v_sub.comp_until,
            'provider', v_sub.provider, 'provider_status', v_sub.provider_status,
            'provider_synced_at', v_sub.provider_synced_at,
            'has_provider_subscription', v_sub.provider_subscription_id IS NOT NULL,
            'mandate_method', v_sub.mandate_method, 'mandate_display', v_sub.mandate_display,
            'mandate_authenticated_at', v_sub.mandate_authenticated_at, 'mandate_revoked_at', v_sub.mandate_revoked_at,
            'access_level', billing_internal.tenant_access_level(p_tenant, now())) END,
        'owner', (SELECT jsonb_build_object('name', m.full_name, 'email', u.email::text)
                    FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                   WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active'
                   ORDER BY m.created_at LIMIT 1),
        'members', coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', m.full_name, 'role', m.role,
                                                                 'status', m.status) ORDER BY m.created_at)
                               FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.status <> 'removed'), '[]'::jsonb),
        'counts', jsonb_build_object(
            'members', (SELECT count(*) FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.status = 'active'),
            'patients', (SELECT count(*) FROM public.patients x WHERE x.tenant_id = p_tenant),
            'visits', (SELECT count(*) FROM public.visits x WHERE x.tenant_id = p_tenant),
            'storage_objects', (SELECT count(*) FROM storage.objects o WHERE o.name LIKE p_tenant::text || '/%'),
            'storage_bytes', (SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) FROM storage.objects o
                               WHERE o.name LIKE p_tenant::text || '/%')),
        'events', coalesce((SELECT jsonb_agg(e ORDER BY e.occurred_at DESC) FROM (
            SELECT se.type, se.from_status, se.to_status, se.actor_type, se.reason, se.occurred_at
              FROM public.subscription_events se WHERE se.tenant_id = p_tenant
             ORDER BY se.occurred_at DESC LIMIT 50) e), '[]'::jsonb),
        'payments', coalesce((SELECT jsonb_agg(x ORDER BY x.created_at DESC) FROM (
            SELECT sp.id, sp.amount_paise, sp.status, sp.method, sp.captured_at, sp.refunded_paise, sp.created_at
              FROM public.saas_payments sp WHERE sp.tenant_id = p_tenant ORDER BY sp.created_at DESC LIMIT 50) x), '[]'::jsonb),
        'invoices', coalesce((SELECT jsonb_agg(x ORDER BY x.issued_at DESC) FROM (
            SELECT si.id, si.number, si.doc_type, si.issued_at, si.total_paise
              FROM public.saas_invoices si WHERE si.tenant_id = p_tenant ORDER BY si.issued_at DESC LIMIT 50) x), '[]'::jsonb),
        'overrides', coalesce((SELECT jsonb_agg(jsonb_build_object('key', o.key, 'enabled', o.enabled, 'limit_value', o.limit_value,
                                                                   'expires_at', o.expires_at, 'reason', o.reason) ORDER BY o.key)
                                 FROM public.tenant_entitlement_overrides o WHERE o.tenant_id = p_tenant), '[]'::jsonb),
        'webhook_events', coalesce((SELECT jsonb_agg(x ORDER BY x.received_at DESC) FROM (
            SELECT w.event_type, w.received_at, w.processed_at, w.last_error
              FROM billing_internal.provider_webhook_events w
             WHERE v_sub.provider_subscription_id IS NOT NULL AND w.provider_subscription_id = v_sub.provider_subscription_id
             ORDER BY w.received_at DESC LIMIT 50) x), '[]'::jsonb)
    ) INTO v_out;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'tenant.detail', p_tenant, '{}'::jsonb);
    RETURN v_out;
END;
$$;

-- 2. revoke_override ------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.revoke_override(p_tenant uuid, p_key text, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_sub public.tenant_subscriptions;
    v_before public.tenant_entitlement_overrides;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_tenant IS NULL OR p_key IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    DELETE FROM public.tenant_entitlement_overrides o WHERE o.tenant_id = p_tenant AND o.key = p_key
    RETURNING o.* INTO v_before;
    IF v_before.id IS NULL THEN
        RAISE 'OVERRIDE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    UPDATE public.tenant_subscriptions s SET version = s.version + 1, updated_at = now() WHERE s.tenant_id = p_tenant;
    INSERT INTO public.subscription_events
        (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (p_tenant, 'base', 'entitlement.override_revoked', v_sub.status, v_sub.status, 'platform_admin', v_actor, v_reason,
            jsonb_build_object('channel', v_channel, 'key', p_key));
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'entitlement.revoke_override', p_tenant,
            jsonb_build_object('reason', v_reason, 'key', p_key,
                               'before', jsonb_build_object('enabled', v_before.enabled, 'limit_value', v_before.limit_value,
                                                            'expires_at', v_before.expires_at),
                               'after', NULL));
END;
$$;

-- 3. update_settings ------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.update_settings(p_patch jsonb, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS public.platform_settings
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_before public.platform_settings;
    v_after public.platform_settings;
    v_int_keys constant text[] := ARRAY['lock_window_days', 'purge_after_days', 'pending_charge_buffer_hours'];
    v_keys constant text[] := ARRAY['lock_window_days', 'purge_after_days', 'pending_charge_buffer_hours', 'public_signup_open',
                                    'supplier_gstin', 'supplier_state', 'supplier_legal_name', 'sac'];
    v_key text;
    v_gstin text;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_patch) LOOP
        IF NOT v_key = ANY (v_keys) THEN
            RAISE 'SETTING_UNKNOWN' USING ERRCODE = 'P0001';
        END IF;
        IF v_key = ANY (v_int_keys) AND (jsonb_typeof(p_patch -> v_key) <> 'number'
                                        OR (p_patch ->> v_key) !~ '^[0-9]{1,4}$') THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF v_key = 'public_signup_open' AND jsonb_typeof(p_patch -> v_key) <> 'boolean' THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF v_key IN ('supplier_gstin', 'supplier_state', 'supplier_legal_name', 'sac')
           AND jsonb_typeof(p_patch -> v_key) NOT IN ('string', 'null') THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;
    IF p_patch ? 'supplier_gstin' AND jsonb_typeof(p_patch -> 'supplier_gstin') = 'string' THEN
        v_gstin := upper(btrim(p_patch ->> 'supplier_gstin'));
        IF NOT coalesce(billing_internal.gstin_valid(v_gstin), false) THEN
            RAISE 'GSTIN_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    IF p_patch ? 'supplier_state' AND jsonb_typeof(p_patch -> 'supplier_state') = 'string'
       AND NOT coalesce(billing_internal.gst_state_code_valid(btrim(p_patch ->> 'supplier_state')), false) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_before FROM public.platform_settings s WHERE s.id FOR UPDATE;
    BEGIN
        UPDATE public.platform_settings s SET
            lock_window_days = CASE WHEN p_patch ? 'lock_window_days' THEN (p_patch ->> 'lock_window_days')::int ELSE s.lock_window_days END,
            purge_after_days = CASE WHEN p_patch ? 'purge_after_days' THEN (p_patch ->> 'purge_after_days')::int ELSE s.purge_after_days END,
            pending_charge_buffer_hours = CASE WHEN p_patch ? 'pending_charge_buffer_hours'
                                               THEN (p_patch ->> 'pending_charge_buffer_hours')::int ELSE s.pending_charge_buffer_hours END,
            public_signup_open = CASE WHEN p_patch ? 'public_signup_open' THEN (p_patch ->> 'public_signup_open')::boolean ELSE s.public_signup_open END,
            supplier_gstin = CASE WHEN p_patch ? 'supplier_gstin' THEN v_gstin ELSE s.supplier_gstin END,
            supplier_state = CASE WHEN p_patch ? 'supplier_state' THEN nullif(btrim(p_patch ->> 'supplier_state'), '') ELSE s.supplier_state END,
            supplier_legal_name = CASE WHEN p_patch ? 'supplier_legal_name' THEN nullif(btrim(p_patch ->> 'supplier_legal_name'), '') ELSE s.supplier_legal_name END,
            sac = CASE WHEN p_patch ? 'sac' THEN btrim(p_patch ->> 'sac') ELSE s.sac END,
            updated_at = now()
         WHERE s.id
        RETURNING s.* INTO v_after;
    EXCEPTION WHEN check_violation OR not_null_violation THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'settings.update', NULL,
            jsonb_build_object('reason', v_reason, 'keys', (SELECT jsonb_agg(k ORDER BY k) FROM jsonb_object_keys(p_patch) k),
                               'before', (SELECT jsonb_object_agg(k, to_jsonb(v_before) -> k) FROM jsonb_object_keys(p_patch) k),
                               'after', (SELECT jsonb_object_agg(k, to_jsonb(v_after) -> k) FROM jsonb_object_keys(p_patch) k)));
    RETURN v_after;
END;
$$;

-- 4. set_plan_terms / set_plan_entitlement --------------------------------------------------------------------------------
CREATE FUNCTION platform.set_plan_terms(
    p_plan_code text,
    p_trial_days integer,
    p_first_charge_grace_days integer,
    p_renewal_grace_days integer,
    p_reason text,
    p_actor uuid DEFAULT NULL
)
RETURNS public.plans
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_before public.plans;
    v_after public.plans;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_plan_code IS NULL
       OR (p_trial_days IS NOT NULL AND p_trial_days NOT BETWEEN 0 AND 90)
       OR (p_first_charge_grace_days IS NOT NULL AND p_first_charge_grace_days NOT BETWEEN 0 AND 30)
       OR (p_renewal_grace_days IS NOT NULL AND p_renewal_grace_days NOT BETWEEN 0 AND 30)
       OR (p_trial_days IS NULL AND p_first_charge_grace_days IS NULL AND p_renewal_grace_days IS NULL) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_before FROM public.plans p WHERE p.code = p_plan_code FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'PLAN_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    UPDATE public.plans p
       SET trial_days = coalesce(p_trial_days, p.trial_days),
           first_charge_grace_days = coalesce(p_first_charge_grace_days, p.first_charge_grace_days),
           renewal_grace_days = coalesce(p_renewal_grace_days, p.renewal_grace_days),
           updated_at = now()
     WHERE p.id = v_before.id
    RETURNING p.* INTO v_after;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'catalogue.set_plan_terms', NULL,
            jsonb_build_object('reason', v_reason, 'plan_code', v_after.code,
                               'before', jsonb_build_object('trial_days', v_before.trial_days,
                                                            'first_charge_grace_days', v_before.first_charge_grace_days,
                                                            'renewal_grace_days', v_before.renewal_grace_days),
                               'after', jsonb_build_object('trial_days', v_after.trial_days,
                                                           'first_charge_grace_days', v_after.first_charge_grace_days,
                                                           'renewal_grace_days', v_after.renewal_grace_days)));
    RETURN v_after;
END;
$$;

CREATE FUNCTION platform.set_plan_entitlement(
    p_plan_code text,
    p_key text,
    p_enabled boolean,
    p_limit bigint,
    p_reason text,
    p_actor uuid DEFAULT NULL
)
RETURNS public.plan_entitlements
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_plan public.plans;
    v_kind text;
    v_limit bigint;
    v_before public.plan_entitlements;
    v_after public.plan_entitlements;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_plan_code IS NULL OR p_key IS NULL OR p_enabled IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_plan FROM public.plans p WHERE p.code = p_plan_code FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'PLAN_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT k.kind INTO v_kind FROM public.entitlement_keys k WHERE k.key = p_key;
    IF NOT FOUND THEN
        RAISE 'ENTITLEMENT_KEY_UNKNOWN' USING ERRCODE = 'P0001';
    END IF;
    IF v_kind = 'boolean' THEN
        IF p_limit IS NOT NULL THEN RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001'; END IF;
        v_limit := NULL;
    ELSE
        IF p_limit IS NULL OR p_limit < 0 THEN RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001'; END IF;
        v_limit := p_limit;
    END IF;
    -- PO-21: AI reaches a paying clinic only through an AI product or a per-clinic override, never by switching it on for the
    -- base plan; `core.*` is never switched off from the portal.
    IF (p_key LIKE 'ai.%' AND p_enabled AND v_plan.kind <> 'trial' AND v_plan.category <> 'ai')
       OR (p_key = 'core.*' AND NOT p_enabled) THEN
        RAISE 'ENTITLEMENT_CHANGE_REFUSED' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_before FROM public.plan_entitlements e WHERE e.plan_id = v_plan.id AND e.key = p_key FOR UPDATE;
    INSERT INTO public.plan_entitlements AS e (plan_id, key, enabled, limit_value)
    VALUES (v_plan.id, p_key, p_enabled, v_limit)
    ON CONFLICT (plan_id, key) DO UPDATE SET enabled = excluded.enabled, limit_value = excluded.limit_value
    RETURNING e.* INTO v_after;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'catalogue.set_plan_entitlement', NULL,
            jsonb_build_object('reason', v_reason, 'plan_code', v_plan.code, 'key', p_key,
                               'before', CASE WHEN v_before.plan_id IS NULL THEN NULL
                                              ELSE jsonb_build_object('enabled', v_before.enabled, 'limit_value', v_before.limit_value) END,
                               'after', jsonb_build_object('enabled', v_after.enabled, 'limit_value', v_after.limit_value)));
    RETURN v_after;
END;
$$;

-- 5. request_reconcile ----------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.request_reconcile(p_tenant uuid, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_sub public.tenant_subscriptions;
    v_job uuid;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_reason := private.platform_reason(p_reason);
    IF p_tenant IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_sub.provider_subscription_id IS NULL OR v_sub.status = 'purged' THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Tenant-less like the webhook's job (13B E-8); a fresh dedupe key per request (the key is unique for ever).
    v_job := ops.enqueue_job('billing.sync_subscription', NULL,
                             jsonb_build_object('subscription_id', v_sub.provider_subscription_id),
                             'billing.sync:' || v_sub.provider_subscription_id || ':admin_' || replace(gen_random_uuid()::text, '-', ''),
                             now(), 8);
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'subscription.request_reconcile', p_tenant, jsonb_build_object('reason', v_reason, 'job_id', v_job));
    RETURN v_job;
END;
$$;

-- 6. ops panels (D-13) ----------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.dead_letters(p_actor uuid DEFAULT NULL)
RETURNS TABLE (job_id uuid, kind text, attempts integer, last_error_code text, created_at timestamptz, finished_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    RETURN QUERY
    SELECT j.id, j.kind, j.attempts, left(split_part(coalesce(j.last_error, ''), ':', 1), 64), j.created_at, j.finished_at
      FROM ops.jobs j WHERE j.status = 'dead' ORDER BY j.finished_at DESC NULLS LAST, j.id LIMIT 200;
END;
$$;

CREATE FUNCTION platform.replay_dead_letter(p_job uuid, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_kind text;
    v_tenant uuid;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_reason := private.platform_reason(p_reason);
    IF p_job IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT j.kind, j.tenant_id INTO v_kind, v_tenant FROM ops.jobs j WHERE j.id = p_job;
    PERFORM ops.replay_job(p_job);
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'ops.replay_dead_letter', v_tenant, jsonb_build_object('reason', v_reason, 'job_id', p_job, 'kind', v_kind));
END;
$$;

CREATE FUNCTION platform.rum_report(p_days integer DEFAULT 7, p_actor uuid DEFAULT NULL)
RETURNS TABLE (environment text, screen text, metric text, device text, samples bigint, p50 numeric, p75 numeric, p95 numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 90 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN QUERY SELECT * FROM ops.rum_report(p_days);
END;
$$;

CREATE FUNCTION platform.open_alerts(p_actor uuid DEFAULT NULL)
RETURNS TABLE (alert_id uuid, rule text, severity text, alert_count integer, first_seen timestamptz, last_seen timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    RETURN QUERY
    SELECT a.id, a.rule, a.severity, a.count::int, a.first_seen, a.last_seen
      FROM ops.alerts a WHERE a.status = 'open' ORDER BY a.last_seen DESC LIMIT 200;
END;
$$;

-- 7. reset_member_mfa_record (D-14) ---------------------------------------------------------------------------------------
CREATE FUNCTION platform.reset_member_mfa_record(p_user uuid, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS uuid[]
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_factors uuid[];
    v_tenant uuid;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_reason := private.platform_reason(p_reason);
    IF p_user IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- A platform admin's factors are reset only by the break-glass runbook, never from the portal (no admin resets another).
    IF EXISTS (SELECT 1 FROM public.platform_admins a WHERE a.user_id = p_user) THEN
        RAISE 'MFA_RESET_REFUSED' USING ERRCODE = 'P0001';
    END IF;
    SELECT m.tenant_id INTO v_tenant FROM public.memberships m
     WHERE m.user_id = p_user AND m.status <> 'removed' ORDER BY (m.role = 'owner') DESC, m.created_at LIMIT 1;
    IF v_tenant IS NULL THEN
        RAISE 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT coalesce(array_agg(f.id ORDER BY f.created_at), '{}') INTO v_factors
      FROM auth.mfa_factors f WHERE f.user_id = p_user AND f.factor_type = 'totp';
    IF cardinality(v_factors) = 0 THEN
        RAISE 'MFA_NOT_ENROLLED' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'member.reset_mfa', v_tenant,
            jsonb_build_object('reason', v_reason, 'user_id', p_user, 'factors', cardinality(v_factors)));
    RETURN v_factors;
END;
$$;

-- 8. Grants and the portal entries ----------------------------------------------------------------------------------------
DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY[
        'platform.tenant_detail(uuid, uuid)', 'platform.revoke_override(uuid, text, text, uuid)',
        'platform.update_settings(jsonb, text, uuid)', 'platform.set_plan_terms(text, integer, integer, integer, text, uuid)',
        'platform.set_plan_entitlement(text, text, boolean, bigint, text, uuid)', 'platform.request_reconcile(uuid, text, uuid)',
        'platform.dead_letters(uuid)', 'platform.replay_dead_letter(uuid, text, uuid)', 'platform.rum_report(integer, uuid)',
        'platform.open_alerts(uuid)', 'platform.reset_member_mfa_record(uuid, text, uuid)']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_sig);
    END LOOP;
END;
$$;

CREATE FUNCTION public.platform_tenant_detail(p_tenant uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.tenant_detail(p_tenant) $$;
CREATE FUNCTION public.platform_revoke_override(p_tenant uuid, p_key text, p_reason text) RETURNS void
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.revoke_override(p_tenant, p_key, p_reason) $$;
CREATE FUNCTION public.platform_update_settings(p_patch jsonb, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.update_settings(p_patch, p_reason)) $$;
CREATE FUNCTION public.platform_set_plan_terms(p_plan_code text, p_trial_days integer, p_first_charge_grace_days integer,
                                               p_renewal_grace_days integer, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.set_plan_terms(p_plan_code, p_trial_days, p_first_charge_grace_days, p_renewal_grace_days, p_reason)) $$;
CREATE FUNCTION public.platform_set_plan_entitlement(p_plan_code text, p_key text, p_enabled boolean, p_limit bigint, p_reason text)
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.set_plan_entitlement(p_plan_code, p_key, p_enabled, p_limit, p_reason)) $$;
CREATE FUNCTION public.platform_request_reconcile(p_tenant uuid, p_reason text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.request_reconcile(p_tenant, p_reason) $$;
CREATE FUNCTION public.platform_dead_letters() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(d) from platform.dead_letters() d $$;
CREATE FUNCTION public.platform_replay_dead_letter(p_job uuid, p_reason text) RETURNS void
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.replay_dead_letter(p_job, p_reason) $$;
CREATE FUNCTION public.platform_rum_report(p_days integer) RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(r) from platform.rum_report(p_days) r $$;
CREATE FUNCTION public.platform_open_alerts() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(a) from platform.open_alerts() a $$;
CREATE FUNCTION public.platform_reset_member_mfa_record(p_user uuid, p_reason text) RETURNS uuid[]
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.reset_member_mfa_record(p_user, p_reason) $$;
-- Writes already in 000085 that the portal calls (extend_trial, set_comp, grant_override, create_plan_price,
-- set_product_availability) get their entries too.
CREATE FUNCTION public.platform_extend_trial(p_tenant uuid, p_days integer, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.extend_trial(p_tenant, make_interval(days => p_days), p_reason)) $$;
CREATE FUNCTION public.platform_set_comp(p_tenant uuid, p_until timestamptz, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select to_jsonb(platform.set_comp(p_tenant, p_until, p_reason)) $$;
CREATE FUNCTION public.platform_grant_override(p_tenant uuid, p_key text, p_enabled boolean, p_limit bigint, p_expires_at timestamptz,
                                               p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.grant_override(p_tenant, p_key, p_enabled, p_limit, p_expires_at, p_reason)) $$;
CREATE FUNCTION public.platform_create_plan_price(p_plan_code text, p_base_amount_paise bigint, p_tax_rate_bp integer,
                                                  p_provider_plan_id text, p_active_from timestamptz) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.create_plan_price(p_plan_code, 'flat_recurring', p_base_amount_paise, p_tax_rate_bp, false,
                                             p_provider_plan_id, p_active_from)) $$;
CREATE FUNCTION public.platform_set_product_availability(p_plan_code text, p_purchasable boolean, p_visibility text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  select to_jsonb(platform.set_product_availability(p_plan_code, p_purchasable, p_visibility)) $$;

-- Plans & prices read (closed columns: catalogue data only).
CREATE FUNCTION platform.plans_catalogue(p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    RETURN jsonb_build_object(
        'plans', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'code', p.code, 'name', p.name, 'kind', p.kind, 'category', p.category, 'status', p.status,
            'purchasable', p.purchasable, 'visibility', p.visibility, 'trial_days', p.trial_days,
            'first_charge_grace_days', p.first_charge_grace_days, 'renewal_grace_days', p.renewal_grace_days,
            'prices', coalesce((SELECT jsonb_agg(jsonb_build_object(
                'id', pp.id, 'billing_model', pp.billing_model, 'base_amount_paise', pp.base_amount_paise,
                'tax_rate_bp', pp.tax_rate_bp, 'charge_amount_paise', pp.charge_amount_paise, 'interval', pp."interval",
                'interval_count', pp.interval_count, 'has_provider_plan', pp.provider_plan_id IS NOT NULL,
                'active_from', pp.active_from, 'active_until', pp.active_until) ORDER BY pp.active_from)
                FROM public.plan_prices pp WHERE pp.plan_id = p.id), '[]'::jsonb),
            'entitlements', coalesce((SELECT jsonb_agg(jsonb_build_object('key', e.key, 'enabled', e.enabled, 'limit_value', e.limit_value)
                                                       ORDER BY e.key)
                                        FROM public.plan_entitlements e WHERE e.plan_id = p.id), '[]'::jsonb))
            ORDER BY p.kind, p.code) FROM public.plans p), '[]'::jsonb),
        'settings', (SELECT jsonb_build_object('lock_window_days', s.lock_window_days, 'purge_after_days', s.purge_after_days,
                                               'pending_charge_buffer_hours', s.pending_charge_buffer_hours,
                                               'public_signup_open', s.public_signup_open, 'supplier_gstin', s.supplier_gstin,
                                               'supplier_state', s.supplier_state, 'supplier_legal_name', s.supplier_legal_name,
                                               'sac', s.sac)
                       FROM public.platform_settings s WHERE s.id),
        'entitlement_keys', coalesce((SELECT jsonb_agg(jsonb_build_object('key', k.key, 'kind', k.kind) ORDER BY k.key)
                                        FROM public.entitlement_keys k), '[]'::jsonb));
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.plans_catalogue(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.plans_catalogue(uuid) TO authenticated, service_role;
CREATE FUNCTION public.platform_plans_catalogue() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select platform.plans_catalogue() $$;

DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY[
        'public.platform_tenant_detail(uuid)', 'public.platform_revoke_override(uuid, text, text)',
        'public.platform_update_settings(jsonb, text)', 'public.platform_set_plan_terms(text, integer, integer, integer, text)',
        'public.platform_set_plan_entitlement(text, text, boolean, bigint, text)', 'public.platform_request_reconcile(uuid, text)',
        'public.platform_dead_letters()', 'public.platform_replay_dead_letter(uuid, text)', 'public.platform_rum_report(integer)',
        'public.platform_open_alerts()', 'public.platform_reset_member_mfa_record(uuid, text)',
        'public.platform_extend_trial(uuid, integer, text)', 'public.platform_set_comp(uuid, timestamptz, text)',
        'public.platform_grant_override(uuid, text, boolean, bigint, timestamptz, text)',
        'public.platform_create_plan_price(text, bigint, integer, text, timestamptz)',
        'public.platform_set_product_availability(text, boolean, text)', 'public.platform_plans_catalogue()']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END LOOP;
END;
$$;

-- V2-13b 13B-05 (SUB §5.3, §6.3, §8.2; plan D-4, 13B-01 FF-4, E-12): the owner's billing commands after checkout. Plan 13B-05 said
-- "no migration"; the cancel and the subscription replacement need definer commands (13B-NOTES E-41).
--
-- 1. billing_internal.owner_cancel(p_tenant, p_actor, p_now, p_expected_version): the owner cancels. Trial: access to trial_end
--    exactly (the provider subscription is cancelled at once by the action, SUB §5.3); paid: access to current_period_end (no
--    buffer; the provider cancels at cycle end). cancel_source = owner, canceled_at, version + 1 (ROW_CHANGED on a stale version),
--    event subscription.cancel_scheduled (actor owner). NOT_CANCELLABLE for any other state or an existing cancel.
-- 2. tenant_subscriptions.pending_provider_subscription_id / pending_mode / pending_started_at: a replacement subscription created
--    for checkout (resume, change method, re-purchase; SUB §5.3, §8.2), stored BEFORE checkout opens like begin_checkout.
--    billing_internal.begin_replacement(p_tenant, p_sub, p_mode, p_now, p_expected_version) refuses a mode that does not fit the
--    state and a second pending replacement younger than 60 minutes.
-- 3. billing_internal.complete_replacement(p_tenant, p_snapshot, p_now): only for a provider snapshot of the pending subscription in
--    authenticated/active (provider truth, fetched by the action): the mapping moves to the new subscription, the owner's cancel is
--    cleared (FF-4, so the provider's later `active` is applied again), and the state continues: resume in trial → trialing to the
--    same trial_end; resume or change method in a paid period → access to period end + buffer; re-purchase → the snapshot is applied
--    through provider_next_state (T8 when the first charge is in it, else the clinic stays expired until the charge webhook).
--    Returns the old provider subscription id so the action cancels it (change method: at cycle end).
-- 4. public.billing_owner_command_system: the actions' entry (service role, after the session/role/clinic checks).

-- 1. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_subscriptions
    ADD COLUMN pending_provider_subscription_id text
        CHECK (pending_provider_subscription_id IS NULL OR pending_provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    ADD COLUMN pending_mode text CHECK (pending_mode IS NULL OR pending_mode IN ('resume', 'change_method', 'repurchase')),
    ADD COLUMN pending_started_at timestamptz;
COMMENT ON COLUMN public.tenant_subscriptions.pending_provider_subscription_id IS
    '13B-05: a replacement provider subscription (resume, change method, re-purchase) awaiting its mandate; becomes provider_subscription_id in complete_replacement.';

CREATE FUNCTION billing_internal.owner_cancel(p_tenant uuid, p_actor uuid, p_now timestamptz, p_expected_version integer DEFAULT NULL)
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
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, payload, occurred_at)
    VALUES (p_tenant, 'base', 'subscription.cancel_scheduled', s.status, s.status, 'owner', p_actor,
            jsonb_build_object('access_ends_at', v_end, 'in_trial', s.status = 'trialing'), p_now);
    RETURN jsonb_build_object('status', s.status, 'access_ends_at', v_end, 'in_trial', s.status = 'trialing',
                              'provider_subscription_id', s.provider_subscription_id, 'version', s.version + 1);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.owner_cancel(uuid, uuid, timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.owner_cancel(uuid, uuid, timestamptz, integer) TO service_role;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.begin_replacement(p_tenant uuid, p_sub text, p_mode text, p_now timestamptz, p_expected_version integer DEFAULT NULL)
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
REVOKE ALL ON FUNCTION billing_internal.begin_replacement(uuid, text, text, timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.begin_replacement(uuid, text, text, timestamptz, integer) TO service_role;

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.complete_replacement(p_tenant uuid, p_snapshot jsonb, p_now timestamptz)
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

    v_res := jsonb_build_object('outcome', 'replaced', 'mode', v_mode, 'old_subscription_id', v_old);
    IF v_mode = 'repurchase' THEN
        -- The new subscription's own facts (T8 when its first charge is in the snapshot).
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, NULL, p_now));
    END IF;
    RETURN v_res;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.complete_replacement(uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.complete_replacement(uuid, jsonb, timestamptz) TO service_role;

-- 4. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.billing_owner_command_system(p_action text, p_tenant uuid, p_actor uuid, p_args jsonb, p_now timestamptz)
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
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' OR p_tenant IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'cancel' THEN
        RETURN billing_internal.owner_cancel(p_tenant, p_actor, p_now, (p_args ->> 'expected_version')::integer);
    ELSIF p_action = 'begin_replacement' THEN
        RETURN billing_internal.begin_replacement(p_tenant, p_args ->> 'subscription_id', p_args ->> 'mode', p_now,
                                                  (p_args ->> 'expected_version')::integer);
    ELSIF p_action = 'complete_replacement' THEN
        RETURN billing_internal.complete_replacement(p_tenant, p_args -> 'snapshot', p_now);
    ELSIF p_action = 'pending' THEN
        RETURN (SELECT jsonb_build_object('pending_subscription_id', t.pending_provider_subscription_id, 'mode', t.pending_mode,
                                          'subscription_id', t.provider_subscription_id, 'version', t.version)
                  FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_owner_command_system(text, uuid, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_owner_command_system(text, uuid, uuid, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_owner_command_system(text, uuid, uuid, jsonb, timestamptz) IS
    '13B-05: the owner billing actions'' entry (service role; features/subscriptions/system.ts after the session, owner and clinic checks): cancel | begin_replacement | complete_replacement (provider snapshot of the pending subscription) | pending.';

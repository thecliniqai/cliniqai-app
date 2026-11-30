-- V2-13b 13B-03 (SUB §6.2, §6.3, §10.2; plan D-16, D-17, A13, FF-2): time rules, locking side effects, notices, reconcile, alerts.
--
-- 1. billing_internal.lifecycle_cfg(p_tenant): the clinic's lifecycle settings (platform_settings + its plan), as apply_provider_state
--    builds them. billing_internal.tick_next_state(p_state, p_cfg, p_now): the SQL twin of lib/billing/lifecycle.ts `tickEvent`
--    (T3 time rule, T5 grace/halt end, T6, T7, T9), pure; tests/billing/lifecycle-tick-db.spec.ts runs every tick row of the case
--    table against it.
-- 2. billing_internal.lifecycle_tick(p_now): every subscription whose time rule is due, row-locked (SKIP LOCKED) and re-checked,
--    moves through tick_next_state (T3, T5, T6, T7; T9 archive is 13C-04 and is not applied here), version + 1, one
--    subscription_events row (actor system). Idempotent: a second tick at the same instant finds nothing due. The access rule never
--    depends on it (tenant_access_level reads timestamps). D-17: a comped trial still moves at trial_end (comp only keeps access).
-- 3. A13: CHECK trial_start IS NOT NULL while trialing.
-- 4. Locking side effects (SUB §6.3), in the transaction that stores `expired` (lifecycle_tick or apply_provider_state alike, via a
--    row trigger): the clinic's patient share links are revoked except prescription verification links (SUB-D6: metadata only while
--    expired), queued patient messages and reminders are cancelled. API keys and outbound webhooks need no stored flag: the API
--    answers CLINIC_LOCKED and the job claim skips jobs of a clinic that is not full (R-27), so both resume by themselves on T8.
-- 5. billing_internal.billing_notices(tenant_id, notice, due_on, channel, claimed_at, sent_at): one row per notice and IST day =
--    the dedupe; billing_internal.notices_due(p_now) lists the owner notices due today (debit −3/−1, grace −2/−1, period end −3,
--    archive −7/−1, purge −30/−7/−1; SUB §6.3); notice_claim / notice_sent / notice_release (claim before send, release on a failed
--    send). public.billing_notices_system is the job's entry (service role).
-- 6. Reconcile (SUB §10.2): billing_internal.reconcile_candidates(p_now) lists non-terminal subscriptions with a provider id;
--    billing_internal.reconcile_findings records a correction (`divergence`); public.billing_reconcile_system is the job's entry.
-- 7. Alert rules: billing_divergence (warn: a reconcile correction in 24 h), debit_without_gstin (critical, D-10 corollary: a debit
--    due within 5 days while platform_settings.supplier_gstin is NULL), payment_after_cancel (warn, D-16: a charge after the
--    owner's cancel in 7 days; 13B-07 refunds it automatically).
-- 8. Jobs: billing.tick (every 15 min), billing.reconcile (03:00 IST), billing.notify (09:00 IST): ops.enqueue_billing_job(kind,
--    slot) with a per-slot dedupe key; pg_cron billing-tick, billing-reconcile, billing-notify. ops.ensure_schedules learns them after
--    V2-13 merges (13B-NOTES E-30).

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.lifecycle_cfg(p_tenant uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT jsonb_build_object(
               'buffer_hours', coalesce(ps.pending_charge_buffer_hours, 24),
               'lock_window_days', coalesce(ps.lock_window_days, 30),
               'purge_after_days', coalesce(ps.purge_after_days, 180),
               'first_charge_grace_days', coalesce(pl.first_charge_grace_days, 4),
               'renewal_grace_days', coalesce(pl.renewal_grace_days, 7),
               'trial_days', coalesce(nullif(pl.trial_days, 0), 14))
      FROM (SELECT 1) one
      LEFT JOIN public.platform_settings ps ON ps.id
      LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = p_tenant
      LEFT JOIN public.plan_prices pp ON pp.id = s.plan_price_id
      LEFT JOIN public.plans pl ON pl.id = pp.plan_id
$$;
REVOKE ALL ON FUNCTION billing_internal.lifecycle_cfg(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.lifecycle_cfg(uuid) TO service_role;

CREATE FUNCTION billing_internal.tick_next_state(p_state jsonb, p_cfg jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_buffer interval := make_interval(hours => coalesce((p_cfg ->> 'buffer_hours')::integer, 24));
    v_first integer := coalesce((p_cfg ->> 'first_charge_grace_days')::integer, 4);
    v_renewal integer := coalesce((p_cfg ->> 'renewal_grace_days')::integer, 7);
    v_lock integer := coalesce((p_cfg ->> 'lock_window_days')::integer, 30);
    v_purge integer := coalesce((p_cfg ->> 'purge_after_days')::integer, 180);
    v_end timestamptz;
    v_t text;
    v_archive timestamptz;
BEGIN
    s := jsonb_populate_record(NULL::public.tenant_subscriptions, p_state);
    s.cancel_at_period_end := coalesce(s.cancel_at_period_end, false);

    IF s.status IN ('trialing', 'active') THEN
        v_end := CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END;
        IF v_end IS NULL THEN
            RETURN jsonb_build_object('state', to_jsonb(s), 'transition', NULL, 'event_type', NULL);
        END IF;
        IF s.cancel_at_period_end THEN
            IF p_now >= v_end THEN
                v_t := CASE WHEN s.status = 'trialing' THEN 'T7' ELSE 'T6' END;
                s.status := 'expired';
                s.expired_at := v_end;
                s.access_ends_at := v_end;
                s.archive_at := v_end + make_interval(days => v_lock);
                s.purge_at := v_end + make_interval(days => v_purge);
            END IF;
        ELSIF p_now >= v_end + v_buffer THEN
            -- T3 time rule: no charge by the anchor + buffer.
            v_t := 'T3';
            s.past_due_since := v_end;
            s.grace_until := v_end + make_interval(days => CASE WHEN s.status = 'trialing' THEN v_first ELSE v_renewal END);
            s.halted_at := NULL;
            s.status := 'past_due';
            s.access_ends_at := s.grace_until;
        END IF;
    ELSIF s.status = 'past_due' THEN
        v_end := CASE WHEN s.grace_until IS NULL THEN s.halted_at
                      WHEN s.halted_at IS NULL THEN s.grace_until
                      ELSE least(s.grace_until, s.halted_at) END;
        IF v_end IS NOT NULL AND p_now >= v_end THEN
            v_t := 'T5';
            s.status := 'expired';
            s.expired_at := v_end;
            s.access_ends_at := v_end;
            s.archive_at := v_end + make_interval(days => v_lock);
            s.purge_at := v_end + make_interval(days => v_purge);
        END IF;
    ELSIF s.status = 'expired' THEN
        v_archive := coalesce(s.archive_at, coalesce(s.expired_at, p_now) + make_interval(days => v_lock));
        IF p_now >= v_archive THEN
            v_t := 'T9';
            s.status := 'archived';
            s.archived_at := p_now;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'state', to_jsonb(s),
        'transition', v_t,
        'event_type', CASE v_t WHEN 'T3' THEN 'payment.failed' WHEN 'T5' THEN 'subscription.halted'
                               WHEN 'T6' THEN 'subscription.ended' WHEN 'T7' THEN 'trial.ended'
                               WHEN 'T9' THEN 'subscription.archived' END);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.tick_next_state(jsonb, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.tick_next_state(jsonb, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.tick_next_state(jsonb, jsonb, timestamptz) IS
    '13B-03 (D-6): the SQL twin of lib/billing/lifecycle.ts tickEvent (T3 time rule, T5, T6, T7, T9); pure. lifecycle_tick applies T3/T5/T6/T7.';

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.lifecycle_tick(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    r record;
    s public.tenant_subscriptions;
    v_res jsonb;
    v_new public.tenant_subscriptions;
    v_t text;
    v_out jsonb := '[]'::jsonb;
BEGIN
    IF p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR r IN
        SELECT t.tenant_id
          FROM public.tenant_subscriptions t
         WHERE (t.status = 'trialing' AND t.trial_end IS NOT NULL AND t.trial_end <= p_now)
            OR (t.status = 'active' AND t.current_period_end IS NOT NULL AND t.current_period_end <= p_now)
            OR (t.status = 'past_due' AND coalesce(least(t.grace_until, t.halted_at), t.grace_until, t.halted_at) <= p_now)
         ORDER BY t.tenant_id
         LIMIT 500
    LOOP
        SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = r.tenant_id FOR UPDATE SKIP LOCKED;
        CONTINUE WHEN NOT FOUND;
        v_res := billing_internal.tick_next_state(to_jsonb(s), billing_internal.lifecycle_cfg(s.tenant_id), p_now);
        v_t := v_res ->> 'transition';
        CONTINUE WHEN v_t IS NULL OR v_t NOT IN ('T3', 'T5', 'T6', 'T7');
        v_new := jsonb_populate_record(NULL::public.tenant_subscriptions, v_res -> 'state');
        UPDATE public.tenant_subscriptions t
           SET status = v_new.status, past_due_since = v_new.past_due_since, grace_until = v_new.grace_until,
               halted_at = v_new.halted_at, expired_at = v_new.expired_at, access_ends_at = v_new.access_ends_at,
               archive_at = v_new.archive_at, purge_at = v_new.purge_at, version = t.version + 1, updated_at = p_now
         WHERE t.tenant_id = s.tenant_id AND t.status = s.status AND t.version = s.version;
        CONTINUE WHEN NOT FOUND;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (s.tenant_id, 'base', v_res ->> 'event_type', s.status, v_new.status, 'system',
                jsonb_build_object('transition', v_t, 'rule', 'time', 'comp', s.comp_until IS NOT NULL AND s.comp_until > p_now), p_now);
        v_out := v_out || jsonb_build_object('tenant_id', s.tenant_id, 'transition', v_t, 'from', s.status, 'to', v_new.status);
    END LOOP;
    RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.lifecycle_tick(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.lifecycle_tick(timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.lifecycle_tick(timestamptz) IS
    '13B-03 (D-5, SUB §10.2): applies the due time rules (T3, T5, T6, T7) at p_now under row locks (SKIP LOCKED), guarded by status and version; one subscription_events row each (actor system). Returns the transitions. Idempotent. D-17: comp does not stop T7/T3 (comp only keeps access).';

-- 3. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_subscriptions
    ADD CONSTRAINT tenant_subscriptions_trialing_has_start CHECK (status <> 'trialing' OR trial_start IS NOT NULL) NOT VALID;
ALTER TABLE public.tenant_subscriptions VALIDATE CONSTRAINT tenant_subscriptions_trialing_has_start;

-- 4. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.billing_lock_side_effects()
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
        WITH x AS (
            UPDATE public.communication_queue q SET status = 'cancelled', error_message = 'governance:CLINIC_LOCKED'
             WHERE q.tenant_id = NEW.tenant_id AND q.status = 'pending'
            RETURNING 1)
        SELECT count(*) INTO v_queue FROM x;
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
REVOKE ALL ON FUNCTION private.billing_lock_side_effects() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.billing_lock_side_effects() IS
    '13B-03 (SUB §6.3): row trigger: a subscription entering expired revokes the clinic''s share links (prescription verification links kept, SUB-D6), cancels queued patient messages and reminders, and records access.locked with the counts.';
CREATE TRIGGER tenant_subscriptions_lock_side_effects AFTER UPDATE OF status ON public.tenant_subscriptions
    FOR EACH ROW EXECUTE FUNCTION private.billing_lock_side_effects();

-- 5. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.billing_notices (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    notice text NOT NULL CHECK (notice ~ '^[a-z][a-z0-9_]{1,40}$'),
    due_on date NOT NULL,
    channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'whatsapp')),
    claimed_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz,
    PRIMARY KEY (tenant_id, notice, due_on)
);
ALTER TABLE billing_internal.billing_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.billing_notices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON billing_internal.billing_notices TO service_role;
COMMENT ON TABLE billing_internal.billing_notices IS
    '13B-03 (SUB §6.3): one owner billing notice per clinic, notice and IST day (the dedupe). Written only by the notice functions.';

CREATE FUNCTION billing_internal.notices_due(p_now timestamptz)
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
           (SELECT b.billing_email FROM public.billing_profiles b WHERE b.tenant_id = c.tenant_id),
           (SELECT t.name FROM public.tenants t WHERE t.id = c.tenant_id)
      FROM cand c
     WHERE c.at IS NOT NULL
       AND (c.at AT TIME ZONE 'Asia/Kolkata')::date - c.n = (SELECT d FROM today)
       AND NOT EXISTS (SELECT 1 FROM billing_internal.billing_notices n
                        WHERE n.tenant_id = c.tenant_id AND n.notice = c.notice AND n.due_on = (SELECT d FROM today))
     ORDER BY c.tenant_id, c.notice
     LIMIT 500
$$;
REVOKE ALL ON FUNCTION billing_internal.notices_due(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.notices_due(timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.notices_due(timestamptz) IS
    '13B-03 (SUB §6.3): owner billing notices due on the IST day of p_now and not yet claimed: debit_3d/1d, grace_2d/1d, period_end_3d, archive_7d/1d, purge_30d/7d/1d. Owner and billing email, clinic name, the charge amount; no link, no code.';

CREATE FUNCTION public.billing_notices_system(p_action text, p_tenant uuid, p_notice text, p_due_on date, p_now timestamptz)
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
        INSERT INTO billing_internal.billing_notices (tenant_id, notice, due_on, claimed_at)
        VALUES (p_tenant, p_notice, p_due_on, p_now)
        ON CONFLICT DO NOTHING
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
REVOKE ALL ON FUNCTION public.billing_notices_system(text, uuid, text, date, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_notices_system(text, uuid, text, date, timestamptz) TO service_role;
GRANT INSERT, UPDATE, DELETE ON billing_internal.billing_notices TO service_role;
COMMENT ON FUNCTION public.billing_notices_system(text, uuid, text, date, timestamptz) IS
    '13B-03: the billing.notify job''s entry (service role): list (due today) | claim (insert, false when already claimed: the dedupe) | sent | release (an unsent claim, so a retry sends it).';

-- 6. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.reconcile_findings (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{1,40}$'),
    tenant_id uuid,
    found_at timestamptz NOT NULL DEFAULT now(),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 2048)
);
CREATE INDEX idx_reconcile_findings_found ON billing_internal.reconcile_findings (found_at);
ALTER TABLE billing_internal.reconcile_findings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.reconcile_findings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON billing_internal.reconcile_findings TO service_role;

CREATE FUNCTION public.billing_reconcile_system(p_action text, p_tenant uuid, p_details jsonb, p_now timestamptz)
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
    IF p_action = 'list' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('tenant_id', s.tenant_id, 'subscription_id', s.provider_subscription_id,
                                                             'status', s.status, 'version', s.version) ORDER BY s.tenant_id)
                           FROM public.tenant_subscriptions s
                          WHERE s.provider_subscription_id IS NOT NULL
                            AND s.status IN ('trialing', 'active', 'past_due', 'expired')), '[]'::jsonb);
    ELSIF p_action = 'divergence' THEN
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('divergence', p_tenant, p_now, coalesce(p_details, '{}'::jsonb));
        RETURN 'true'::jsonb;
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_reconcile_system(text, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_reconcile_system(text, uuid, jsonb, timestamptz) TO service_role;
GRANT INSERT ON billing_internal.reconcile_findings TO service_role;
COMMENT ON FUNCTION public.billing_reconcile_system(text, uuid, jsonb, timestamptz) IS
    '13B-03 (SUB §10.2): the billing.reconcile job''s entry (service role): list (non-terminal subscriptions with a provider id) | divergence (record a correction the reconcile applied: the billing_divergence alert).';

CREATE FUNCTION public.billing_tick_system(p_now timestamptz)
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
    RETURN billing_internal.lifecycle_tick(p_now);
END;
$$;
REVOKE ALL ON FUNCTION public.billing_tick_system(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_tick_system(timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_tick_system(timestamptz) IS
    '13B-03: the billing.tick job''s entry (service role): billing_internal.lifecycle_tick at the billing clock.';

-- 7. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.alert_rule_billing_divergence(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH f AS (
        SELECT count(*) AS n, max(r.found_at) AS last_at FROM billing_internal.reconcile_findings r
         WHERE r.kind = 'divergence' AND r.found_at > now() - make_interval(hours => coalesce((p_params ->> 'window_hours')::int, 24)))
    SELECT f.n > 0, jsonb_build_object('corrections', f.n, 'last_at', ops.utc_text(f.last_at)) FROM f
$$;
CREATE FUNCTION ops.alert_rule_debit_without_gstin(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH due AS (
        SELECT count(*) AS n FROM public.tenant_subscriptions s
         WHERE NOT s.cancel_at_period_end AND s.provider_subscription_id IS NOT NULL
           AND ((s.status = 'trialing' AND s.trial_end <= now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5)))
             OR (s.status = 'active' AND s.current_period_end <= now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5))))
           AND NOT (s.comp_until IS NOT NULL AND s.comp_until > now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5))))
    SELECT due.n > 0 AND (SELECT ps.supplier_gstin FROM public.platform_settings ps LIMIT 1) IS NULL,
           jsonb_build_object('debits_due', due.n, 'days', coalesce((p_params ->> 'days')::int, 5),
                              'runbook', 'docs/runbooks/subscriptions-sql.md#gstin-slip')
      FROM due
$$;
CREATE FUNCTION ops.alert_rule_payment_after_cancel(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH e AS (
        SELECT count(*) AS n FROM public.subscription_events ev
         WHERE ev.type = 'payment.after_cancel' AND ev.occurred_at > now() - make_interval(days => coalesce((p_params ->> 'window_days')::int, 7)))
    SELECT e.n > 0, jsonb_build_object('charges_after_cancel', e.n) FROM e
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_billing_divergence(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.alert_rule_debit_without_gstin(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.alert_rule_payment_after_cancel(jsonb) FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO ops.alert_rules (rule, severity, fn, cooldown_minutes, params, description) VALUES
    ('billing_divergence', 'warn', 'ops.alert_rule_billing_divergence', 1440, '{"window_hours": 24}',
     'The daily billing reconcile corrected a subscription from the provider in the last 24 h (a missed or failed webhook).'),
    ('debit_without_gstin', 'critical', 'ops.alert_rule_debit_without_gstin', 360, '{"days": 5}',
     'A subscription debit is due within 5 days while the supplier GSTIN is not set: no debit without a GSTIN (runbook: GSTIN slip, 15-04).'),
    ('payment_after_cancel', 'warn', 'ops.alert_rule_payment_after_cancel', 1440, '{"window_days": 7}',
     'A charge landed after the owner cancelled (D-16): refund it (13B-07 automates the cancel_race refund).');

-- 8. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.enqueue_billing_job(p_kind text, p_slot interval)
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT ops.enqueue_job(
        p_kind, NULL, '{}'::jsonb,
        p_kind || ':' || to_char(date_bin(p_slot, now(), timestamptz '2000-01-01 00:00+00') AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MI'),
        now(), 3
    );
$$;
REVOKE ALL ON FUNCTION ops.enqueue_billing_job(text, interval) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_billing_job(text, interval) IS
    '13B-03: enqueues a tenant-less billing job (billing.tick | billing.reconcile | billing.notify) once per slot (dedupe <kind>:<slot start UTC>). pg_cron only.';
SELECT cron.schedule('billing-tick', '*/15 * * * *', $c$select ops.enqueue_billing_job('billing.tick', interval '15 minutes')$c$);
-- 03:00 IST = 21:30 UTC; 09:00 IST = 03:30 UTC.
SELECT cron.schedule('billing-reconcile', '30 21 * * *', $c$select ops.enqueue_billing_job('billing.reconcile', interval '1 day')$c$);
SELECT cron.schedule('billing-notify', '30 3 * * *', $c$select ops.enqueue_billing_job('billing.notify', interval '1 day')$c$);

-- 9. ops.ensure_schedules (000165 body) knows the four billing schedules (billing-housekeeping of 000191 and the three above).
CREATE OR REPLACE FUNCTION ops.ensure_schedules(p_activate_kick BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    r RECORD;
    v_job RECORD;
    v_id BIGINT;
    v_expected TEXT[] := '{}';
    v_created TEXT[] := '{}';
    v_updated TEXT[] := '{}';
    v_inactive TEXT[] := '{}';
    v_activated TEXT[] := '{}';
BEGIN
    IF pg_catalog.to_regclass('cron.job') IS NULL THEN
        RAISE EXCEPTION 'pg_cron_missing' USING ERRCODE = '55000';
    END IF;

    -- The schedules of migrations 000033, 000035, 000039, 000040, 000162, 000165, 000191 and 000192, verbatim (name-keyed: cron.schedule with an
    -- existing name updates that row instead of adding one).
    FOR r IN
        SELECT s.name, s.schedule, s.command
          FROM (VALUES
              ('jobs-kick', '* * * * *', 'select ops.kick_job_runner()'),
              ('jobs-reap', '* * * * *', 'select ops.reap_jobs()'),
              ('cron-history-cleanup', '15 0 * * *',
               $c$delete from cron.job_run_details where end_time < now() - interval '7 days'$c$),
              ('delivery-reap', '* * * * *', 'select ops.reap_delivery_rows()'),
              ('ops-evaluate-alerts', '*/5 * * * *', 'select ops.evaluate_alerts()'),
              ('ops-heartbeat', '0 */6 * * *', 'select ops.heartbeat()'),
              ('ops-quota-snapshot', '30 21 * * *', 'select ops.quota_snapshot()'),
              ('ops-quota-weekly-summary', '30 3 * * 1', 'select ops.enqueue_quota_weekly_summary()'),
              ('ops-cleanup', '45 21 * * *', 'select ops.cleanup()'),
              ('reminder-scan', '*/5 * * * *', 'select ops.enqueue_reminder_scan()'),
              ('ai-housekeeping', '*/10 * * * *', 'select ops.ai_housekeeping()'),
              -- V2-13b 13B-02/13B-03 (000191, 000192): the billing jobs.
              ('billing-housekeeping', '7 * * * *', 'select ops.enqueue_billing_housekeeping()'),
              ('billing-tick', '*/15 * * * *', $c$select ops.enqueue_billing_job('billing.tick', interval '15 minutes')$c$),
              ('billing-reconcile', '30 21 * * *', $c$select ops.enqueue_billing_job('billing.reconcile', interval '1 day')$c$),
              ('billing-notify', '30 3 * * *', $c$select ops.enqueue_billing_job('billing.notify', interval '1 day')$c$)
          ) AS s(name, schedule, command)
    LOOP
        v_expected := v_expected || r.name;
        SELECT j.jobid, j.schedule, j.command, j.active
          INTO v_job
          FROM cron.job j
         WHERE j.jobname = r.name AND j.username = current_user;

        IF NOT FOUND THEN
            v_id := cron.schedule(r.name, r.schedule, r.command);
            v_created := v_created || r.name;
            -- Never start sending on a restored project before its pending jobs were reviewed (runbook §8).
            IF r.name = 'jobs-kick' AND NOT p_activate_kick THEN
                PERFORM cron.alter_job(v_id, active => false);
                v_inactive := v_inactive || r.name;
            END IF;
        ELSE
            IF v_job.schedule IS DISTINCT FROM r.schedule OR v_job.command IS DISTINCT FROM r.command THEN
                PERFORM cron.schedule(r.name, r.schedule, r.command);
                v_updated := v_updated || r.name;
            END IF;
            IF r.name = 'jobs-kick' AND p_activate_kick AND NOT v_job.active THEN
                PERFORM cron.alter_job(v_job.jobid, active => true);
                v_activated := v_activated || r.name;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'expected', to_jsonb(v_expected),
        'created', to_jsonb(v_created),
        'updated', to_jsonb(v_updated),
        'inactive', to_jsonb(v_inactive),
        'activated', to_jsonb(v_activated)
    );
END;
$$;
COMMENT ON FUNCTION ops.ensure_schedules(BOOLEAN) IS
    'V2-04 04-07c (M-RESTORE), 12B-01: idempotently (re-)creates the fifteen pg_cron schedules of the migrations (reminder-scan since 000162, ai-housekeeping since 000165, the four billing schedules since 000191/000192), e.g. after a '
    'restore (cron.job is not in the dump). A newly created jobs-kick stays inactive unless p_activate_kick; '
    'ensure_schedules(true) activates it after the pending-jobs review. Returns the names expected/created/updated/'
    'inactive/activated. postgres only (SQL editor, restore runbook §8).';
REVOKE ALL ON FUNCTION ops.ensure_schedules(BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

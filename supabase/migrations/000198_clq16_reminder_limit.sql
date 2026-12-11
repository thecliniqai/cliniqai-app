-- Migration: 000198_clq16_reminder_limit.sql
-- Jira CLQ-16 (PO decisions 2026-12-11): the monthly appointment-reminder limit. Expand-only: new columns, functions, a table in ops,
-- an index; one data step (section 1) and CREATE OR REPLACE of private.message_governance (same signature, same order of checks).
--
--   1. Default limit 300 per clinic. tenant_messaging_config.monthly_quota DEFAULT 200 -> 300; existing rows still at exactly 200 (the
--      old default: no screen or RPC could ever set the column, 000164 M-4) move to 300; any other value was set by SQL on purpose and is
--      kept. The no-row fallback of the sending rule moves from 200 to 300 too. quota_warning_threshold / quota_warning_sent_at
--      (000014) stay unused: the warnings below compute 80 % of the live limit and are claimed per month in ops.reminder_limit_warnings.
--   2. What counts: automated appointment reminders the provider accepted (or that are claimed and in flight) this calendar month in the clinic's zone
--      (private.reminders_sent_this_month), so the number matches its label. Confirmations, receipts, Rx/lab links and other
--      staff-initiated messages neither count nor stop (they never stopped: D-8). private.messages_sent_this_month stays (unused).
--   3. Platform-admin control: reminder_credits + reminder_credits_month (extra reminders for one calendar month, clinic zone) on
--      tenant_messaging_config. The month's limit is monthly_quota + the credits when reminder_credits_month is that month
--      (private.reminder_month_limit). Members read both through the table's existing SELECT (RLS) and write neither (the column
--      grants of 000164 M-4 list only the clinic's own settings). platform.set_reminder_limit (the clinic's monthly limit, 1..100000)
--      and platform.add_reminder_credits (1..10000 more this month) follow the 000085 actor rule, need a reason, lock the row and write
--      one platform_audit_log row with before/after; platform.reminder_usage reads the month's figures. public.platform_* entries are
--      SECURITY INVOKER, authenticated only (000188 pattern). No purchase, no plan tier, nothing clinic-facing.
--   4. Warnings at 80 % and 100 %: public.reminder_limit_warnings_system (service role, no session; the reminder.scan job's entry)
--      lists the clinics that crossed a threshold this month with the active owner's address, claims (tenant, month, threshold)
--      atomically in ops.reminder_limit_warnings (the dedupe: once per month per threshold; an unsent claim older than 30 min is
--      claimable again), marks it sent or releases it after a failed send.
--   5. idx_communication_queue_reminders_sent and idx_communication_queue_reminders_processing: the count's partial indexes (the count
--      includes reminders claimed and in flight, so two concurrent sends cannot both pass the last free place after a claim).
--
-- Nothing here reads or writes clinical content; the warning list carries counts, the clinic name and the owner's own address.

-- 1. ------------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_messaging_config ALTER COLUMN monthly_quota SET DEFAULT 300;
UPDATE public.tenant_messaging_config SET monthly_quota = 300, updated_at = now() WHERE monthly_quota = 200;
COMMENT ON COLUMN public.tenant_messaging_config.monthly_quota IS
    'CLQ-16: the clinic''s monthly limit of automated appointment reminders (default 300, PO 2026-12-11). Set by platform.set_reminder_limit (audited); members cannot write it (000164 M-4).';
COMMENT ON COLUMN public.tenant_messaging_config.quota_warning_threshold IS
    'Unused (000014). CLQ-16: the 80 % / 100 % warnings are computed from the live limit and claimed in ops.reminder_limit_warnings.';
COMMENT ON COLUMN public.tenant_messaging_config.quota_warning_sent_at IS
    'Unused (000014). CLQ-16: see ops.reminder_limit_warnings.';

-- 3. (columns first: the functions below read them) ------------------------------------------------------------------------------------
ALTER TABLE public.tenant_messaging_config
    ADD COLUMN reminder_credits integer NOT NULL DEFAULT 0 CHECK (reminder_credits BETWEEN 0 AND 100000),
    ADD COLUMN reminder_credits_month date CHECK (reminder_credits_month IS NULL OR extract(day FROM reminder_credits_month) = 1);
COMMENT ON COLUMN public.tenant_messaging_config.reminder_credits IS
    'CLQ-16: extra appointment reminders a platform admin granted for reminder_credits_month only (platform.add_reminder_credits, audited).';
COMMENT ON COLUMN public.tenant_messaging_config.reminder_credits_month IS
    'CLQ-16: the calendar month (its first day, clinic zone) reminder_credits apply to; in any other month they count as 0.';

-- 5. ------------------------------------------------------------------------------------------------------------------------------------
CREATE INDEX idx_communication_queue_reminders_sent ON public.communication_queue (tenant_id, sent_at)
    WHERE message_type = 'appointment_reminder' AND status IN ('sent', 'delivered', 'read');
CREATE INDEX idx_communication_queue_reminders_processing ON public.communication_queue (tenant_id, updated_at)
    WHERE message_type = 'appointment_reminder' AND status = 'processing';

-- 2. ------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.reminders_sent_this_month(p_tenant uuid, p_at timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    -- Accepted this month, plus the ones claimed and in flight (processing: claimed this month, not answered yet), so concurrent sends
    -- cannot pass the limit between a claim and the provider's answer. Pending, failed and cancelled rows do not count.
    SELECT (
        SELECT count(*)
          FROM public.communication_queue q
         WHERE q.tenant_id = p_tenant
           AND q.message_type = 'appointment_reminder'
           AND q.status IN ('sent', 'delivered', 'read')
           AND q.sent_at >= date_trunc('month', p_at AT TIME ZONE p_tz) AT TIME ZONE p_tz
    )::integer + (
        SELECT count(*)
          FROM public.communication_queue q
         WHERE q.tenant_id = p_tenant
           AND q.message_type = 'appointment_reminder'
           AND q.status = 'processing'
           AND q.updated_at >= date_trunc('month', p_at AT TIME ZONE p_tz) AT TIME ZONE p_tz
    )::integer;
$$;
REVOKE ALL ON FUNCTION private.reminders_sent_this_month(uuid, timestamptz, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.reminders_sent_this_month(uuid, timestamptz, text) IS
    'CLQ-16: automated appointment reminders the provider accepted (sent, delivered, read) since the start of the calendar month of p_at in the clinic zone p_tz, plus those claimed this month and still in flight (processing), so concurrent sends cannot pass the limit. Pending, failed and cancelled rows do not count. The count the limit and the settings page use.';

CREATE FUNCTION private.reminder_month_limit(p_tenant uuid, p_at timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT c.monthly_quota
               + CASE WHEN c.reminder_credits_month = date_trunc('month', p_at AT TIME ZONE p_tz)::date THEN c.reminder_credits ELSE 0 END
          FROM public.tenant_messaging_config c
         WHERE c.tenant_id = p_tenant
    ), 300);
$$;
REVOKE ALL ON FUNCTION private.reminder_month_limit(uuid, timestamptz, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.reminder_month_limit(uuid, timestamptz, text) IS
    'CLQ-16: the clinic''s reminder limit for the calendar month of p_at (zone p_tz): monthly_quota plus reminder_credits when reminder_credits_month is that month; 300 when the clinic has no config row.';

-- The 000161 rule with step 5 changed (CLQ-16): the limit is private.reminder_month_limit and the count private.reminders_sent_this_month.
CREATE OR REPLACE FUNCTION private.message_governance(
    p_tenant uuid,
    p_patient uuid,
    p_purpose text,
    p_message_type text,
    p_channel text,
    p_at timestamptz
)
RETURNS TABLE (decision text, reason text, send_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_at timestamptz := coalesce(p_at, now());
    v_policy ops.message_type_policies;
    v_purpose text;
    v_tz text;
    v_cfg record;
    v_state text;
    v_local timestamp;
    v_time time;
    v_end timestamp;
BEGIN
    -- An in-app message goes to a member of the clinic, not to the patient: nothing here applies to it.
    IF p_channel = 'in_app' THEN
        RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
        RETURN;
    END IF;

    SELECT * INTO v_policy FROM ops.message_type_policies mp WHERE mp.message_type = p_message_type;
    IF NOT FOUND OR p_channel IS NULL OR p_channel NOT IN ('whatsapp', 'sms') THEN
        RETURN QUERY SELECT 'block'::text, 'TYPE_UNKNOWN'::text, NULL::timestamptz;
        RETURN;
    END IF;
    v_purpose := coalesce(p_purpose, v_policy.purpose);

    -- 1. The clinic: only a full-access clinic messages its patients (SUB-02).
    IF billing_internal.tenant_access_level(p_tenant, now()) IS DISTINCT FROM 'full' THEN
        RETURN QUERY SELECT 'block'::text, 'CLINIC_LOCKED'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 2. The patient: not restricted or erased (V2-13 hook).
    IF private.patient_is_restricted(p_tenant, p_patient) THEN
        RETURN QUERY SELECT 'block'::text, 'PATIENT_RESTRICTED'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 3. WhatsApp opt-out (the patient's STOP, or the desk's switch).
    IF p_channel = 'whatsapp' AND EXISTS (
        SELECT 1 FROM public.patients p WHERE p.id = p_patient AND p.tenant_id = p_tenant AND p.whatsapp_opt_out
    ) THEN
        RETURN QUERY SELECT 'block'::text, 'OPTED_OUT'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 4. Consent for the purpose: a withdrawal always blocks; an opt-in purpose needs a grant (D-5).
    v_state := private.consent_state(p_tenant, p_patient, v_purpose);
    IF v_state = 'withdrawn' THEN
        RETURN QUERY SELECT 'block'::text, 'CONSENT_WITHDRAWN'::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF v_policy.consent_required AND v_state <> 'granted' THEN
        RETURN QUERY SELECT 'block'::text, 'CONSENT_MISSING'::text, NULL::timestamptz;
        RETURN;
    END IF;

    IF NOT v_policy.automated THEN
        -- D-6 / D-8: a staff-initiated message goes now, whatever the hour or the limit; it does not count toward the limit either.
        RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
        RETURN;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant;
    v_tz := coalesce(v_tz, 'Asia/Kolkata');
    SELECT c.quiet_hours_enabled, c.quiet_hours_start, c.quiet_hours_end INTO v_cfg
      FROM public.tenant_messaging_config c WHERE c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        SELECT true AS quiet_hours_enabled, time '21:00' AS quiet_hours_start, time '08:00' AS quiet_hours_end INTO v_cfg;
    END IF;

    -- 5. D-8 / CLQ-16: at the month's reminder limit, automated messages stop (skipped with QUOTA_EXCEEDED, never sent later).
    IF private.reminders_sent_this_month(p_tenant, v_at, v_tz) >= private.reminder_month_limit(p_tenant, v_at, v_tz) THEN
        RETURN QUERY SELECT 'block'::text, 'QUOTA_EXCEEDED'::text, NULL::timestamptz;
        RETURN;
    END IF;

    -- 6. D-6: quiet hours in the clinic's zone; a window may cross midnight (21:00-08:00). Deferred to the end of quiet hours.
    IF v_cfg.quiet_hours_enabled AND v_cfg.quiet_hours_start IS DISTINCT FROM v_cfg.quiet_hours_end THEN
        v_local := v_at AT TIME ZONE v_tz;
        v_time := v_local::time;
        IF v_cfg.quiet_hours_start < v_cfg.quiet_hours_end THEN
            IF v_time >= v_cfg.quiet_hours_start AND v_time < v_cfg.quiet_hours_end THEN
                v_end := v_local::date + v_cfg.quiet_hours_end;
            END IF;
        ELSIF v_time >= v_cfg.quiet_hours_start THEN
            v_end := (v_local::date + 1) + v_cfg.quiet_hours_end;
        ELSIF v_time < v_cfg.quiet_hours_end THEN
            v_end := v_local::date + v_cfg.quiet_hours_end;
        END IF;
        IF v_end IS NOT NULL THEN
            RETURN QUERY SELECT 'defer'::text, 'QUIET_HOURS'::text, (v_end AT TIME ZONE v_tz);
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
END;
$$;
REVOKE ALL ON FUNCTION private.message_governance(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.message_governance(uuid, uuid, text, text, text, timestamptz) IS
    $c$V2-12A 12A-03 (P1-13, D-3, D-5, D-6, D-8) + CLQ-16: the one rule for a patient message at p_at. Returns (decision allow|defer|block, reason, send_at). Order: in_app -> allow; unknown type or channel -> block TYPE_UNKNOWN; clinic access not full -> CLINIC_LOCKED; private.patient_is_restricted -> PATIENT_RESTRICTED; WhatsApp and whatsapp_opt_out -> OPTED_OUT; latest consent for the purpose withdrawn -> CONSENT_WITHDRAWN; consent_required and not granted -> CONSENT_MISSING; staff-initiated -> allow now; automated: appointment reminders sent this month (private.reminders_sent_this_month) >= the month's limit (private.reminder_month_limit) -> QUOTA_EXCEEDED; inside quiet hours in public.tenants.timezone -> defer QUIET_HOURS with send_at = the end of quiet hours. p_purpose NULL = the type's purpose. Called by enqueue_message_internal and message_claim_check.$c$;

-- 3. Platform-admin control --------------------------------------------------------------------------------------------------------------
-- The month's figures of one clinic (no clinical content): the read behind the tenant page's "Appointment reminders" section.
CREATE FUNCTION platform.reminder_usage(p_tenant uuid, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tz text;
    v_now timestamptz := now();
    v_cfg record;
    v_month date;
BEGIN
    PERFORM private.platform_actor(p_actor);
    SELECT coalesce(NULLIF(btrim(t.timezone), ''), 'Asia/Kolkata') INTO v_tz FROM public.tenants t WHERE t.id = p_tenant;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    v_month := date_trunc('month', v_now AT TIME ZONE v_tz)::date;
    SELECT c.monthly_quota, c.reminder_credits, c.reminder_credits_month INTO v_cfg
      FROM public.tenant_messaging_config c WHERE c.tenant_id = p_tenant;
    RETURN jsonb_build_object(
        'month', v_month,
        'sent', private.reminders_sent_this_month(p_tenant, v_now, v_tz),
        'monthly_limit', coalesce(v_cfg.monthly_quota, 300),
        'credits', CASE WHEN v_cfg.reminder_credits_month = v_month THEN v_cfg.reminder_credits ELSE 0 END,
        'limit', private.reminder_month_limit(p_tenant, v_now, v_tz));
END;
$$;

CREATE FUNCTION platform.set_reminder_limit(p_tenant uuid, p_limit integer, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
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
    v_before integer;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_tenant IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_sub.status = 'purged' THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- One row per clinic: create it with the defaults when the clinic never saved its messaging settings, then lock it.
    INSERT INTO public.tenant_messaging_config (tenant_id) VALUES (p_tenant) ON CONFLICT (tenant_id) DO NOTHING;
    SELECT c.monthly_quota INTO v_before FROM public.tenant_messaging_config c WHERE c.tenant_id = p_tenant FOR UPDATE;
    UPDATE public.tenant_messaging_config c SET monthly_quota = p_limit, updated_at = now() WHERE c.tenant_id = p_tenant;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'messaging.set_reminder_limit', p_tenant,
            jsonb_build_object('reason', v_reason,
                               'before', jsonb_build_object('monthly_limit', v_before),
                               'after', jsonb_build_object('monthly_limit', p_limit)));
    RETURN jsonb_build_object('monthly_limit', p_limit);
END;
$$;

CREATE FUNCTION platform.add_reminder_credits(p_tenant uuid, p_extra integer, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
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
    v_tz text;
    v_month date;
    v_before record;
    v_after integer;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_tenant IS NULL OR p_extra IS NULL OR p_extra NOT BETWEEN 1 AND 10000 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_sub.status = 'purged' THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT coalesce(NULLIF(btrim(t.timezone), ''), 'Asia/Kolkata') INTO v_tz FROM public.tenants t WHERE t.id = p_tenant;
    v_month := date_trunc('month', now() AT TIME ZONE v_tz)::date;

    INSERT INTO public.tenant_messaging_config (tenant_id) VALUES (p_tenant) ON CONFLICT (tenant_id) DO NOTHING;
    SELECT c.reminder_credits, c.reminder_credits_month INTO v_before
      FROM public.tenant_messaging_config c WHERE c.tenant_id = p_tenant FOR UPDATE;
    -- Credits are for this month only: added to this month's credits, or replacing an earlier month's.
    v_after := CASE WHEN v_before.reminder_credits_month = v_month THEN v_before.reminder_credits ELSE 0 END + p_extra;
    IF v_after > 100000 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.tenant_messaging_config c
       SET reminder_credits = v_after, reminder_credits_month = v_month, updated_at = now()
     WHERE c.tenant_id = p_tenant;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'messaging.add_reminder_credits', p_tenant,
            jsonb_build_object('reason', v_reason, 'added', p_extra, 'month', v_month,
                               'before', jsonb_build_object('credits', v_before.reminder_credits, 'month', v_before.reminder_credits_month),
                               'after', jsonb_build_object('credits', v_after, 'month', v_month)));
    RETURN jsonb_build_object('credits', v_after, 'month', v_month);
END;
$$;

REVOKE EXECUTE ON FUNCTION platform.reminder_usage(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION platform.set_reminder_limit(uuid, integer, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION platform.add_reminder_credits(uuid, integer, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.reminder_usage(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.set_reminder_limit(uuid, integer, text, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.add_reminder_credits(uuid, integer, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.reminder_usage(uuid, uuid) IS
    'CLQ-16: one clinic''s appointment reminders this calendar month (clinic zone): month, sent, monthly_limit, credits (this month), limit. Actor rule of 000085; counts only.';
COMMENT ON FUNCTION platform.set_reminder_limit(uuid, integer, text, uuid) IS
    'CLQ-16: sets the clinic''s monthly appointment-reminder limit (1..100000); reason required; one platform_audit_log row messaging.set_reminder_limit with before/after. Refused for a purged clinic.';
COMMENT ON FUNCTION platform.add_reminder_credits(uuid, integer, text, uuid) IS
    'CLQ-16: adds 1..10000 extra appointment reminders for the clinic''s current calendar month (clinic zone; an earlier month''s credits are replaced, total at most 100000); reason required; one platform_audit_log row messaging.add_reminder_credits with before/after.';

CREATE FUNCTION public.platform_reminder_usage(p_tenant uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select platform.reminder_usage(p_tenant) $$;
CREATE FUNCTION public.platform_set_reminder_limit(p_tenant uuid, p_limit integer, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.set_reminder_limit(p_tenant, p_limit, p_reason) $$;
CREATE FUNCTION public.platform_add_reminder_credits(p_tenant uuid, p_extra integer, p_reason text) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.add_reminder_credits(p_tenant, p_extra, p_reason) $$;
REVOKE EXECUTE ON FUNCTION public.platform_reminder_usage(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.platform_set_reminder_limit(uuid, integer, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.platform_add_reminder_credits(uuid, integer, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_reminder_usage(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_set_reminder_limit(uuid, integer, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_add_reminder_credits(uuid, integer, text) TO authenticated;

-- 4. Warnings ----------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.reminder_limit_warnings (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    month date NOT NULL CHECK (extract(day FROM month) = 1),
    threshold smallint NOT NULL CHECK (threshold IN (80, 100)),
    claimed_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz,
    PRIMARY KEY (tenant_id, month, threshold)
);
ALTER TABLE ops.reminder_limit_warnings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops.reminder_limit_warnings FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.reminder_limit_warnings IS
    'CLQ-16: one owner email per clinic, calendar month (clinic zone) and threshold (80, 100): the claim row is the dedupe. Written only by public.reminder_limit_warnings_system. No API grant.';

CREATE FUNCTION public.reminder_limit_warnings_system(p_action text, p_tenant uuid, p_month date, p_threshold integer, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_claimed boolean;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The runner's clock (tests travel up to a few days ahead); never an arbitrary instant.
    IF p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '3 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF p_action = 'list' THEN
        RETURN coalesce((
            SELECT jsonb_agg(to_jsonb(x) ORDER BY x.tenant_id, x.threshold)
              FROM (
                SELECT u.tenant_id, k.threshold, u.month, u.sent, u.lim AS "limit",
                       (SELECT au.email FROM public.memberships m JOIN auth.users au ON au.id = m.user_id
                         WHERE m.tenant_id = u.tenant_id AND m.role = 'owner' AND m.status = 'active'
                         ORDER BY m.created_at LIMIT 1) AS owner_email,
                       u.clinic_name
                  FROM (
                    SELECT t.id AS tenant_id, t.name AS clinic_name, z.tz,
                           date_trunc('month', p_now AT TIME ZONE z.tz)::date AS month,
                           private.reminders_sent_this_month(t.id, p_now, z.tz) AS sent,
                           private.reminder_month_limit(t.id, p_now, z.tz) AS lim
                      FROM public.tenants t
                     CROSS JOIN LATERAL (SELECT coalesce(NULLIF(btrim(t.timezone), ''), 'Asia/Kolkata') AS tz) z
                     -- Only clinics with a reminder sent in the last 32 days can be near their limit.
                     WHERE t.id IN (SELECT DISTINCT q.tenant_id FROM public.communication_queue q
                                     WHERE q.message_type = 'appointment_reminder' AND q.status IN ('sent', 'delivered', 'read')
                                       AND q.sent_at >= p_now - INTERVAL '32 days')
                  ) u
                 CROSS JOIN (VALUES (80), (100)) k(threshold)
                 -- 80: from 80 % up to (not at) the limit; 100: at or over it. A clinic that jumps past both gets the 100 email only.
                 WHERE CASE k.threshold WHEN 80 THEN u.sent * 100 >= u.lim * 80 AND u.sent < u.lim ELSE u.sent >= u.lim END
                   AND NOT EXISTS (SELECT 1 FROM ops.reminder_limit_warnings w
                                    WHERE w.tenant_id = u.tenant_id AND w.month = u.month AND w.threshold = k.threshold
                                      AND (w.sent_at IS NOT NULL OR w.claimed_at > p_now - INTERVAL '30 minutes'))
                 LIMIT 500
              ) x
        ), '[]'::jsonb);
    END IF;

    IF p_tenant IS NULL OR p_month IS NULL OR extract(day FROM p_month) <> 1 OR p_threshold IS NULL OR p_threshold NOT IN (80, 100) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'claim' THEN
        -- The dedupe: the first claim wins; an unsent claim left for 30 minutes (a worker that died) is claimable again.
        INSERT INTO ops.reminder_limit_warnings AS w (tenant_id, month, threshold, claimed_at)
        VALUES (p_tenant, p_month, p_threshold, p_now)
        ON CONFLICT (tenant_id, month, threshold) DO UPDATE SET claimed_at = EXCLUDED.claimed_at
         WHERE w.sent_at IS NULL AND w.claimed_at <= p_now - INTERVAL '30 minutes'
        RETURNING true INTO v_claimed;
        RETURN to_jsonb(coalesce(v_claimed, false));
    ELSIF p_action = 'sent' THEN
        UPDATE ops.reminder_limit_warnings w SET sent_at = p_now
         WHERE w.tenant_id = p_tenant AND w.month = p_month AND w.threshold = p_threshold AND w.sent_at IS NULL;
        RETURN to_jsonb(FOUND);
    ELSIF p_action = 'release' THEN
        DELETE FROM ops.reminder_limit_warnings w
         WHERE w.tenant_id = p_tenant AND w.month = p_month AND w.threshold = p_threshold AND w.sent_at IS NULL;
        RETURN to_jsonb(FOUND);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.reminder_limit_warnings_system(text, uuid, date, integer, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reminder_limit_warnings_system(text, uuid, date, integer, timestamptz) TO service_role;
COMMENT ON FUNCTION public.reminder_limit_warnings_system(text, uuid, date, integer, timestamptz) IS
    'CLQ-16: the reminder.scan job''s owner-warning entry (service role, no session; p_now within -1 day..+3 days of now()): list (clinics at 80 % (below the limit) or 100 % of this month''s reminder limit, not yet sent or freshly claimed: tenant, threshold, month, sent, limit, the active owner''s address, clinic name) | claim (insert; false when already claimed: the dedupe) | sent | release (an unsent claim, so the next scan sends it).';

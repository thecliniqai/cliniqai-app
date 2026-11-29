-- Migration: 000162_appointment_reminders.sql
-- V2-12A plan 12A-04 (P1-14, PO-8; decisions D-5..D-8). Booked appointments get WhatsApp reminders at the clinic's windows, at most one
-- per window per appointment time.
--
--   1. public.appointment_reminders: one row per (visit, window, appointment time) the producer handled: queued (a queue row exists),
--      skipped (governance or the recipient refused it, with the reason), sent, failed or cancelled (followed from the queue row).
--      UNIQUE (visit_id, window_h, scheduled_at) is the duplicate-reminder control (threat register "Duplicate reminder").
--      RLS: read for members with appointments:view in the active clinic; no tenant writes (the producer is the only writer).
--   2. ops.message_templates row `appointment_reminder` (five parameters, every one from a structured source; system template, no
--      member may request it).
--   3. private.reminder_due_at (D-7): the window's send time, moved to the end of quiet hours in the clinic zone, or NULL (dropped) when
--      that is not before the next window or is less than 30 min before the appointment.
--   4. private.produce_appointment_reminders(p_now, p_limit): booked/confirmed visits whose scheduled_at > p_now + 30 min, windows due in
--      the last 30 min, full-access clinics with reminders on; inserts the reminder row (ON CONFLICT DO NOTHING) and enqueues through
--      private.enqueue_message_internal (appointment_reminder, purpose appointment_communications via ops.message_type_policies). A blocked
--      message leaves a skipped row with the reason. public.reminder_scan_system is its service-role entry for the reminder.scan job.
--   5. Job kind `reminder.scan`: ops.enqueue_reminder_scan() every 5 min (pg_cron `reminder-scan`), dedupe key reminder-scan:<5-min slot>;
--      ops.ensure_schedules() knows the tenth schedule.
--   6. private.message_claim_check (the 12A-03 extension point, same signature): an appointment_reminder whose visit is no longer
--      booked/confirmed at the reminder's scheduled_at is blocked VISIT_CHANGED (reschedule, cancel, no-show); with the clinic's reminders
--      switched off, REMINDERS_OFF. The claim cancels the queue row; a trigger on communication_queue mirrors the outcome on the reminder.
--
-- Access: appointment_reminders SELECT for authenticated (RLS); every function here runs as postgres, only reminder_scan_system is
-- granted (service_role).

-- 1. The reminders table -----------------------------------------------------------------------------------------------------------------
CREATE TABLE public.appointment_reminders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    visit_id uuid NOT NULL,
    window_h integer NOT NULL CHECK (window_h BETWEEN 1 AND 48),
    scheduled_at timestamptz NOT NULL,
    due_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped', 'cancelled')),
    reason text CHECK (reason ~ '^[A-Z][A-Z_]{0,39}$'),
    queue_id uuid REFERENCES public.communication_queue (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT appointment_reminders_tenant_visit_fkey FOREIGN KEY (tenant_id, visit_id)
        REFERENCES public.visits (tenant_id, id) ON DELETE RESTRICT,  -- P1-08: no CASCADE of history (a reminder is a record of what was sent)
    -- The duplicate-reminder control: one row per window per appointment time (a reschedule is a new time, so a new row).
    CONSTRAINT appointment_reminders_once UNIQUE (visit_id, window_h, scheduled_at)
);
CREATE INDEX appointment_reminders_tenant_visit ON public.appointment_reminders (tenant_id, visit_id);
CREATE INDEX appointment_reminders_queue ON public.appointment_reminders (queue_id);

ALTER TABLE public.appointment_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.appointment_reminders FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.appointment_reminders TO authenticated;
CREATE POLICY appointment_reminders_select ON public.appointment_reminders
    FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.tenant_ids_with('appointments:view')));
COMMENT ON TABLE public.appointment_reminders IS
    'V2-12A 12A-04 (P1-14, PO-8, D-7): the reminders the producer handled, one per (visit, window, appointment time): queued | sent | failed | skipped (reason) | cancelled (reason). Written only by private.produce_appointment_reminders and the communication_queue follow trigger; members with appointments:view read it.';

-- The producer's range scan: booked/confirmed visits by appointment time.
CREATE INDEX visits_reminder_scan ON public.visits (scheduled_at)
    WHERE status IN ('booked', 'confirmed') AND scheduled_at IS NOT NULL;

-- 2. The template ------------------------------------------------------------------------------------------------------------------------
-- System template (request_roles '{}'): only the producer queues it. Positional order for MSG91 (lib/messaging/templates/mapping.ts):
-- patient first name, clinic name, local date, local time, doctor display name.
INSERT INTO ops.message_templates (template_id, channel, unmatched_ok, params, request_roles, param_rules)
VALUES ('appointment_reminder', 'whatsapp', false,
        '{patient_name,clinic_name,appointment_date,appointment_time,doctor_name}', '{}',
        '{"patient_name": {"source": "patient_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "appointment_date": {"source": "datetime", "max": 40}, "appointment_time": {"source": "datetime", "max": 40}, "doctor_name": {"source": "doctor_name", "max": 200}}')
ON CONFLICT (template_id) DO UPDATE
    SET channel = EXCLUDED.channel, unmatched_ok = EXCLUDED.unmatched_ok, params = EXCLUDED.params,
        request_roles = EXCLUDED.request_roles, param_rules = EXCLUDED.param_rules;

-- 3. D-7: when a window is sent -------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.reminder_due_at(
    p_scheduled_at timestamptz,
    p_window_h integer,
    p_next_window_h integer,
    p_tz text,
    p_quiet_enabled boolean,
    p_quiet_start time,
    p_quiet_end time
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_nominal timestamptz := p_scheduled_at - make_interval(hours => p_window_h);
    v_local timestamp;
    v_time time;
    v_end timestamp;
    v_due timestamptz;
BEGIN
    v_due := v_nominal;
    -- Quiet hours in the clinic zone, possibly across midnight (the rule of private.message_governance).
    IF p_quiet_enabled AND p_quiet_start IS DISTINCT FROM p_quiet_end THEN
        v_local := v_nominal AT TIME ZONE p_tz;
        v_time := v_local::time;
        IF p_quiet_start < p_quiet_end THEN
            IF v_time >= p_quiet_start AND v_time < p_quiet_end THEN
                v_end := v_local::date + p_quiet_end;
            END IF;
        ELSIF v_time >= p_quiet_start THEN
            v_end := (v_local::date + 1) + p_quiet_end;
        ELSIF v_time < p_quiet_end THEN
            v_end := v_local::date + p_quiet_end;
        END IF;
        IF v_end IS NOT NULL THEN
            v_due := v_end AT TIME ZONE p_tz;
        END IF;
    END IF;
    -- Dropped: less than 30 min before the appointment, or not before the next (smaller) window.
    IF v_due > p_scheduled_at - INTERVAL '30 minutes' THEN
        RETURN NULL;
    END IF;
    IF p_next_window_h IS NOT NULL AND v_due >= p_scheduled_at - make_interval(hours => p_next_window_h) THEN
        RETURN NULL;
    END IF;
    RETURN v_due;
END;
$$;
REVOKE ALL ON FUNCTION private.reminder_due_at(timestamptz, integer, integer, text, boolean, time, time) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.reminder_due_at(timestamptz, integer, integer, text, boolean, time, time) IS
    'V2-12A 12A-04 (D-7): the send time of reminder window p_window_h for an appointment at p_scheduled_at: scheduled_at - window, moved to the end of quiet hours (clinic zone p_tz) when it falls inside them; NULL (dropped) when that is less than 30 min before the appointment or not before the next smaller window''s nominal time.';

-- 4. The producer -------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.produce_appointment_reminders(p_now timestamptz, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_now timestamptz := coalesce(p_now, now());
    v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 500);
    r record;
    v_id uuid;
    v_patient record;
    v_doctor text;
    v_params jsonb;
    v_result jsonb;
    v_seen integer := 0;
    v_queued integer := 0;
    v_skipped integer := 0;
BEGIN
    FOR r IN
        WITH clinics AS (
            -- Clinics with an appointment in range, full access (a locked clinic gets no reminder and no row) and reminders on.
            SELECT t.id AS tenant_id,
                   t.name AS clinic_name,
                   coalesce(NULLIF(btrim(t.timezone), ''), 'Asia/Kolkata') AS tz,
                   coalesce(c.reminder_windows_h, '{24,2}'::integer[]) AS windows,
                   coalesce(c.quiet_hours_enabled, true) AS quiet_enabled,
                   coalesce(c.quiet_hours_start, time '21:00') AS quiet_start,
                   coalesce(c.quiet_hours_end, time '08:00') AS quiet_end
              FROM (SELECT DISTINCT v.tenant_id
                      FROM public.visits v
                     WHERE v.status IN ('booked', 'confirmed')
                       AND v.scheduled_at > v_now + INTERVAL '30 minutes'
                       AND v.scheduled_at <= v_now + INTERVAL '48 hours') d
              JOIN public.tenants t ON t.id = d.tenant_id
              LEFT JOIN public.tenant_messaging_config c ON c.tenant_id = t.id
             WHERE coalesce(c.reminders_enabled, true)
               AND billing_internal.tenant_access_level(t.id, now()) = 'full'
        ),
        windows AS (
            SELECT v.id AS visit_id, v.tenant_id, v.patient_id, v.doctor_id, v.scheduled_at, v.created_at,
                   c.clinic_name, c.tz, w.window_h,
                   private.reminder_due_at(v.scheduled_at, w.window_h,
                                           (SELECT max(x) FROM unnest(c.windows) x WHERE x < w.window_h),
                                           c.tz, c.quiet_enabled, c.quiet_start, c.quiet_end) AS due_at
              FROM clinics c
              JOIN public.visits v ON v.tenant_id = c.tenant_id
             CROSS JOIN LATERAL unnest(c.windows) AS w(window_h)
             WHERE v.status IN ('booked', 'confirmed')
               AND v.scheduled_at > v_now + INTERVAL '30 minutes'
               -- The window's nominal time has passed, and its send time (at most a day of quiet hours later) can still be due.
               AND v.scheduled_at <= v_now + make_interval(hours => w.window_h)
               AND v.scheduled_at > v_now + make_interval(hours => w.window_h) - INTERVAL '25 hours'
        )
        SELECT w.*
          FROM windows w
         WHERE w.due_at IS NOT NULL
           -- Due now, and not stale: a window missed by more than 30 min (the visit was booked after it, or the runner was down)
           -- is not sent late; the visit existed when the window came due (no reminder right after the booking message).
           AND w.due_at <= v_now
           AND w.due_at > v_now - INTERVAL '30 minutes'
           AND w.created_at <= w.due_at
           AND NOT EXISTS (
                SELECT 1 FROM public.appointment_reminders ar
                 WHERE ar.visit_id = w.visit_id AND ar.window_h = w.window_h AND ar.scheduled_at = w.scheduled_at)
         ORDER BY w.due_at, w.visit_id, w.window_h
         LIMIT v_limit
    LOOP
        v_seen := v_seen + 1;
        v_id := NULL;
        -- The unique constraint appointment_reminders_once decides between concurrent producers: the loser waits for the winner's
        -- commit, inserts nothing and enqueues nothing (no conflict target: the constraint is the only control, so the fails-without
        -- proof of 12A-04 drops just it).
        INSERT INTO public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status)
        VALUES (r.tenant_id, r.visit_id, r.window_h, r.scheduled_at, r.due_at, 'queued')
        ON CONFLICT DO NOTHING
        RETURNING id INTO v_id;
        IF v_id IS NULL THEN
            CONTINUE;
        END IF;

        SELECT p.full_name, p.phone INTO v_patient
          FROM public.patients p WHERE p.id = r.patient_id AND p.tenant_id = r.tenant_id;
        IF NOT FOUND OR private.indian_mobile_national(v_patient.phone) IS NULL THEN
            UPDATE public.appointment_reminders SET status = 'skipped', reason = 'NO_MOBILE', updated_at = now() WHERE id = v_id;
            v_skipped := v_skipped + 1;
            CONTINUE;
        END IF;

        SELECT m.full_name INTO v_doctor
          FROM public.memberships m WHERE m.tenant_id = r.tenant_id AND m.user_id = r.doctor_id;
        v_doctor := CASE
            WHEN NULLIF(btrim(v_doctor), '') IS NULL THEN 'your doctor'
            WHEN lower(btrim(v_doctor)) LIKE 'dr.%' OR lower(btrim(v_doctor)) LIKE 'dr %' THEN btrim(v_doctor)
            ELSE 'Dr. ' || btrim(v_doctor)
        END;
        v_params := jsonb_build_object(
            'patient_name', left(coalesce(NULLIF(split_part(btrim(v_patient.full_name), ' ', 1), ''), 'there'), 200),
            'clinic_name', left(coalesce(NULLIF(btrim(r.clinic_name), ''), 'your clinic'), 200),
            -- en-IN in the clinic's zone: "3 Dec 2026" and "10:30 am".
            'appointment_date', to_char(r.scheduled_at AT TIME ZONE r.tz, 'FMDD Mon YYYY'),
            'appointment_time', to_char(r.scheduled_at AT TIME ZONE r.tz, 'FMHH12:MI am'),
            'doctor_name', left(v_doctor, 200)
        );

        BEGIN
            v_result := private.enqueue_message_internal(
                r.tenant_id, r.patient_id, r.visit_id, 'whatsapp', 'appointment_reminder', 'appointment_reminder',
                v_params, NULL, NULL, '{}'::jsonb, r.due_at, 'reminder:' || v_id::text, NULL
            );
        EXCEPTION WHEN sqlstate 'P0001' OR sqlstate 'P0002' THEN
            -- A refused input (a clinic name with a link, a recipient rule) skips this reminder, never the batch.
            v_result := jsonb_build_object('id', NULL,
                'reason', CASE WHEN SQLERRM ~ '^[A-Z][A-Z_]{0,39}$' THEN SQLERRM ELSE 'ENQUEUE_FAILED' END);
        END;

        IF v_result ->> 'id' IS NULL THEN
            UPDATE public.appointment_reminders
               SET status = 'skipped', reason = coalesce(v_result ->> 'reason', 'ENQUEUE_FAILED'), updated_at = now()
             WHERE id = v_id;
            v_skipped := v_skipped + 1;
        ELSE
            UPDATE public.appointment_reminders SET queue_id = (v_result ->> 'id')::uuid, updated_at = now() WHERE id = v_id;
            v_queued := v_queued + 1;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('seen', v_seen, 'queued', v_queued, 'skipped', v_skipped);
END;
$$;
REVOKE ALL ON FUNCTION private.produce_appointment_reminders(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.produce_appointment_reminders(timestamptz, integer) IS
    $c$V2-12A 12A-04 (P1-14, D-7, D-8): one batch (p_limit, 1..500) of due reminder windows at p_now: booked/confirmed visits with scheduled_at > p_now + 30 min in full-access clinics with reminders_enabled; each window's private.reminder_due_at in (p_now - 30 min, p_now], the visit created by then, no row yet for (visit, window, scheduled_at). Inserts the row ON CONFLICT DO NOTHING (concurrent producers: one wins), then private.enqueue_message_internal (appointment_reminder, run at due_at, dedupe reminder:<id>): queued with queue_id, or skipped with the governance/refusal reason (NO_MOBILE, CONSENT_MISSING, OPTED_OUT, QUOTA_EXCEEDED, ...). Returns {seen, queued, skipped}; seen < p_limit means nothing else is due.$c$;

CREATE FUNCTION public.reminder_scan_system(p_now timestamptz, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The runner's clock (tests travel up to a few days ahead); never an arbitrary instant.
    IF p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '3 days'
       OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN private.produce_appointment_reminders(p_now, p_limit);
END;
$$;
REVOKE ALL ON FUNCTION public.reminder_scan_system(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reminder_scan_system(timestamptz, integer) TO service_role;
COMMENT ON FUNCTION public.reminder_scan_system(timestamptz, integer) IS
    'V2-12A 12A-04: the reminder.scan job''s entry (service role, no session): one private.produce_appointment_reminders batch at p_now (within -1 day..+3 days of now()), p_limit 1..500. Returns {seen, queued, skipped}.';

-- 5. The scan job and its schedule ----------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.enqueue_reminder_scan()
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    -- One job per 5-minute slot, whatever pg_cron does (a late or repeated tick dedupes on the key).
    SELECT ops.enqueue_job(
        'reminder.scan', NULL, '{}'::jsonb,
        'reminder-scan:' || to_char(date_bin(INTERVAL '5 minutes', now(), timestamptz '2000-01-01 00:00+00') AT TIME ZONE 'UTC',
                                    'YYYYMMDD"T"HH24MI'),
        now(), 2
    );
$$;
REVOKE ALL ON FUNCTION ops.enqueue_reminder_scan() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_reminder_scan() IS
    'V2-12A 12A-04: enqueues the reminder.scan job of the current 5-minute slot (dedupe key reminder-scan:<YYYYMMDDTHHMI UTC>, no tenant, empty payload, 2 attempts). pg_cron reminder-scan, every 5 min. postgres only.';

SELECT cron.schedule('reminder-scan', '*/5 * * * *', 'select ops.enqueue_reminder_scan()');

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

    -- The schedules of migrations 000033, 000035, 000039, 000040 and 000162, verbatim (name-keyed: cron.schedule with an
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
              ('reminder-scan', '*/5 * * * *', 'select ops.enqueue_reminder_scan()')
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
    'V2-04 04-07c (M-RESTORE) + V2-12A 12A-04: idempotently (re-)creates the ten pg_cron schedules of the migrations (reminder-scan since 000162), e.g. after a '
    'restore (cron.job is not in the dump). A newly created jobs-kick stays inactive unless p_activate_kick; '
    'ensure_schedules(true) activates it after the pending-jobs review. Returns the names expected/created/updated/'
    'inactive/activated. postgres only (SQL editor, restore runbook §8).';
REVOKE ALL ON FUNCTION ops.ensure_schedules(BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

-- 6. Send-time re-check and the reminder's outcome ------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.message_claim_check(p_row public.communication_queue)
RETURNS TABLE (decision text, reason text, send_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_gov record;
    v_rem record;
BEGIN
    -- A row without a patient is a staff note (in_app); governance has nothing to decide for it.
    IF p_row.patient_id IS NULL THEN
        RETURN QUERY SELECT 'allow'::text, NULL::text, now();
        RETURN;
    END IF;

    -- 1. The governance rule, again, at send time (an opt-out, withdrawal, lock or restriction after enqueue stops the row).
    SELECT g.decision, g.reason, g.send_at INTO v_gov
      FROM private.message_governance(p_row.tenant_id, p_row.patient_id, NULL, p_row.message_type, p_row.channel, now()) g;
    IF v_gov.decision <> 'allow' THEN
        RETURN QUERY SELECT v_gov.decision, v_gov.reason, v_gov.send_at;
        RETURN;
    END IF;

    -- 2. Per-type checks. 12A-04: a reminder goes only for the appointment it was made for: the visit is still booked or confirmed at the
    --    reminder's scheduled_at (a reschedule makes a new reminder for the new time; a cancel or no-show makes none), and the clinic has
    --    not switched reminders off since. A reminder row without its reminder record is refused too (fail closed).
    IF p_row.message_type = 'appointment_reminder' THEN
        SELECT ar.scheduled_at AS reminder_at, v.status AS visit_status, v.scheduled_at AS visit_at INTO v_rem
          FROM public.appointment_reminders ar
          LEFT JOIN public.visits v ON v.id = ar.visit_id AND v.tenant_id = ar.tenant_id
         WHERE ar.queue_id = p_row.id AND ar.tenant_id = p_row.tenant_id;
        IF NOT FOUND OR v_rem.visit_status IS NULL OR v_rem.visit_status NOT IN ('booked', 'confirmed')
           OR v_rem.visit_at IS DISTINCT FROM v_rem.reminder_at THEN
            RETURN QUERY SELECT 'block'::text, 'VISIT_CHANGED'::text, NULL::timestamptz;
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM public.tenant_messaging_config c WHERE c.tenant_id = p_row.tenant_id AND NOT c.reminders_enabled) THEN
            RETURN QUERY SELECT 'block'::text, 'REMINDERS_OFF'::text, NULL::timestamptz;
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT 'allow'::text, NULL::text, now();
END;
$$;
COMMENT ON FUNCTION private.message_claim_check(public.communication_queue) IS
    'V2-12A 12A-03 + 12A-04: what communication_queue_claim asks before it hands a row to the sender: message_governance at now(), then per-type checks: appointment_reminder -> VISIT_CHANGED unless its visit is still booked/confirmed at the reminder''s scheduled_at, REMINDERS_OFF when the clinic switched reminders off. Returns (decision allow|defer|block, reason, send_at).';

-- The reminder follows its queue row: sent (sent/delivered/read), cancelled with the claim's reason, failed (dead letter).
CREATE FUNCTION private.appointment_reminders_follow_queue()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.appointment_reminders ar
       SET status = CASE
               WHEN NEW.status IN ('sent', 'delivered', 'read') THEN 'sent'
               WHEN NEW.status = 'cancelled' THEN 'cancelled'
               ELSE 'failed' END,
           reason = CASE
               WHEN NEW.status = 'cancelled' THEN coalesce(substring(NEW.error_message FROM '^governance:([A-Z][A-Z_]{0,39})$'), 'CANCELLED')
               WHEN NEW.status = 'dead_letter' THEN 'DELIVERY_FAILED'
               ELSE NULL END,
           updated_at = now()
     WHERE ar.queue_id = NEW.id
       AND ar.tenant_id = NEW.tenant_id
       AND ar.status IN ('queued', 'sent');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.appointment_reminders_follow_queue() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.appointment_reminders_follow_queue() IS
    'V2-12A 12A-04: trigger on communication_queue status changes of appointment_reminder rows: the reminder becomes sent, cancelled (reason from governance:<REASON>, else CANCELLED) or failed (DELIVERY_FAILED). Definer: no API role writes appointment_reminders.';

CREATE TRIGGER communication_queue_follow_reminder
    AFTER UPDATE OF status ON public.communication_queue
    FOR EACH ROW
    WHEN (NEW.message_type = 'appointment_reminder' AND OLD.status IS DISTINCT FROM NEW.status
          AND NEW.status IN ('sent', 'delivered', 'read', 'cancelled', 'dead_letter'))
    EXECUTE FUNCTION private.appointment_reminders_follow_queue();

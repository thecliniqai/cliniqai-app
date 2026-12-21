-- V2-13 13-03 (P1-17 irreversible part, D-2, D-3, D-8): approval, erasure execution, storage deletion.
--
-- 1. platform.approve_retention_rule(rule, run_id, note): a platform admin approves a rule from a named dry run of that rule that
--    finished less than 7 days ago; the approver must differ from the proposer; the rule becomes live; platform_audit_log
--    retention.rule_approved. platform.suspend_retention_rule(rule, reason): back to dry_run at once (a running live sweep run is
--    cancelled at its next step). Live executors exist since 000177; only private.retention_execute runs them, only for a live rule.
-- 2. private.execute_privacy_request(request, now): the erasure of a scheduled request once its cool-off has passed, under the
--    request row lock (a withdrawal and a second job serialise on it; an executed request is a no-op): deletes the patient's queue
--    rows, reminders and in-app notifications, share tokens and stored command results naming the patient; drops the patient's AI
--    call visit links and reservations; reduces consent records to the tombstone (guardian and note cleared); marks the patient
--    erased (identity kept under the clinical legal hold until the patient_identity_horizon rule, C-1; files stay under the same
--    hold); records the counts on the request and in the audit trail. public.privacy_execute_system is the privacy.execute job's
--    entry (service role).
-- 3. Storage deletion (D-8): public.storage_deletion_claim_system(limit) claims pending rows (and processing rows claimed over
--    15 minutes ago) FOR UPDATE SKIP LOCKED; public.storage_deletion_finish_system(done, failed) marks them; the storage.delete job
--    deletes the objects through the Storage API (404 = done). pg_cron storage-delete every 10 minutes enqueues one job per slot
--    when rows are pending.
-- 4. Alert rules retention_run_failed (a sweep run not finished a day after it started, or failed) and storage_deletion_stuck
--    (a row failed 5 times or pending for over a day). ops.ensure_schedules knows audit-seal, retention-sweep and storage-delete
--    (ai-housekeeping was replaced by retention rules in 000177).

-- 1. Approval ------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.approve_retention_rule(p_rule text, p_run_id uuid, p_note text, p_actor uuid DEFAULT NULL)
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
    v_note text := NULLIF(btrim(p_note), '');
    v_rule private.retention_rules;
    v_run ops.retention_runs;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    IF p_rule IS NULL OR p_run_id IS NULL OR v_note IS NULL OR char_length(v_note) NOT BETWEEN 3 AND 1000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_rule FROM private.retention_rules r WHERE r.key = p_rule FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'RETENTION_RULE_UNKNOWN' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_run FROM ops.retention_runs x WHERE x.id = p_run_id;
    IF NOT FOUND OR v_run.rule_key <> p_rule OR v_run.mode <> 'dry_run' OR v_run.status <> 'done' OR v_run.finished_at IS NULL THEN
        RAISE EXCEPTION 'RETENTION_RUN_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF v_run.finished_at < now() - INTERVAL '7 days' THEN
        RAISE EXCEPTION 'RETENTION_RUN_STALE' USING ERRCODE = 'P0001';
    END IF;
    -- D-2: two people. The proposer is the migration (or a person); the approver is never the proposer.
    IF v_rule.proposed_by = v_actor::text THEN
        RAISE EXCEPTION 'RETENTION_APPROVER_IS_PROPOSER' USING ERRCODE = '42501';
    END IF;

    UPDATE private.retention_rules r
       SET mode = 'live', approved_run_id = v_run.id, approved_by = v_actor, approved_at = now(), approval_note = v_note
     WHERE r.key = p_rule;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'retention.rule_approved', NULL,
            jsonb_build_object('rule', p_rule, 'run_id', v_run.id, 'run_finished_at', ops.utc_text(v_run.finished_at),
                               'rows', v_run.row_count, 'tenants', v_run.tenant_count, 'objects', v_run.object_count,
                               'previous_mode', v_rule.mode, 'note', v_note));
    RETURN jsonb_build_object('rule', p_rule, 'mode', 'live', 'approved_run_id', v_run.id, 'approved_by', v_actor);
END;
$$;
REVOKE ALL ON FUNCTION platform.approve_retention_rule(text, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
-- 13-05a (review M-2): not the service role (it could name any admin as p_actor): a platform admin in the UI (aal2) or postgres.
GRANT EXECUTE ON FUNCTION platform.approve_retention_rule(text, uuid, text, uuid) TO authenticated;
COMMENT ON FUNCTION platform.approve_retention_rule(text, uuid, text, uuid) IS
    'V2-13 13-03 (D-2, D-3): a platform admin approves a retention rule from a finished dry run of that rule (< 7 days old, RETENTION_RUN_STALE otherwise; RETENTION_RUN_INVALID for another rule''s, a live or an unfinished run), with a note; the approver differs from the proposer (RETENTION_APPROVER_IS_PROPOSER). The rule goes live; audited retention.rule_approved with the run''s counts.';

CREATE FUNCTION platform.suspend_retention_rule(p_rule text, p_reason text, p_actor uuid DEFAULT NULL)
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
    v_rule private.retention_rules;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO v_rule FROM private.retention_rules r WHERE r.key = p_rule FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'RETENTION_RULE_UNKNOWN' USING ERRCODE = 'P0002';
    END IF;
    UPDATE private.retention_rules r
       SET mode = 'dry_run', approved_run_id = NULL, approved_by = NULL, approved_at = NULL, approval_note = NULL
     WHERE r.key = p_rule;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'retention.rule_suspended', NULL,
            jsonb_build_object('rule', p_rule, 'previous_mode', v_rule.mode, 'previous_run_id', v_rule.approved_run_id,
                               'reason', v_reason));
    RETURN jsonb_build_object('rule', p_rule, 'mode', 'dry_run');
END;
$$;
REVOKE ALL ON FUNCTION platform.suspend_retention_rule(text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.suspend_retention_rule(text, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.suspend_retention_rule(text, text, uuid) IS
    'V2-13 13-03: a platform admin puts a rule back in dry_run at once (approval cleared); a live sweep run of it is cancelled at its next step. Audited retention.rule_suspended.';

-- 2. Erasure execution ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.execute_privacy_request(p_request uuid, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_req public.privacy_requests;
    v_t uuid;
    v_p uuid;
    v_counts jsonb := '{}'::jsonb;
    v_n integer;
BEGIN
    SELECT * INTO v_req FROM public.privacy_requests r WHERE r.id = p_request FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;
    IF v_req.status <> 'scheduled' OR v_req.decision IS DISTINCT FROM 'erase' THEN
        -- Executed, withdrawn or never scheduled: nothing happens (a second job, or a withdrawal that won the lock).
        RETURN jsonb_build_object('status', v_req.status);
    END IF;
    IF v_req.cooloff_until > p_now THEN
        RETURN jsonb_build_object('status', 'not_due', 'due_at', ops.utc_text(v_req.cooloff_until));
    END IF;
    v_t := v_req.tenant_id;
    v_p := v_req.patient_id;

    PERFORM set_config('clinicos.privacy', 'on', true);

    -- Communications (not statutory): reminders first (they reference queue rows), then the queue, then in-app notes about the patient.
    DELETE FROM public.appointment_reminders r
     WHERE r.tenant_id = v_t AND r.visit_id IN (SELECT v.id FROM public.visits v WHERE v.tenant_id = v_t AND v.patient_id = v_p);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('appointment_reminders', v_n);
    DELETE FROM public.communication_queue q
     WHERE q.tenant_id = v_t
       AND (q.patient_id = v_p
            OR q.appointment_id IN (SELECT v.id FROM public.visits v WHERE v.tenant_id = v_t AND v.patient_id = v_p));
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('communication_queue', v_n);
    DELETE FROM public.in_app_notifications n
     WHERE n.tenant_id = v_t
       AND (n.link_url LIKE '/patients/' || v_p::text || '%' OR n.metadata ->> 'patient_id' = v_p::text);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('in_app_notifications', v_n);

    -- Share tokens (already revoked at the decision) are deleted.
    DELETE FROM public.document_share_tokens s
     WHERE s.tenant_id = v_t AND s.id IN (SELECT x.id FROM private.patient_share_tokens(v_t, v_p) x);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('share_tokens', v_n);

    -- Stored command results naming the patient (request replay; 30-day rule otherwise).
    DELETE FROM private.command_results c WHERE c.tenant_id = v_t AND c.result::text LIKE '%' || v_p::text || '%';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('command_results', v_n);

    -- AI metadata: the visit links (the rows stay for the clinic's usage counts) and open reservations.
    UPDATE public.ai_calls c SET visit_id = NULL
     WHERE c.tenant_id = v_t AND c.visit_id IN (SELECT v.id FROM public.visits v WHERE v.tenant_id = v_t AND v.patient_id = v_p);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('ai_call_links', v_n);
    DELETE FROM public.ai_quota_reservations r
     WHERE r.tenant_id = v_t AND r.visit_id IN (SELECT v.id FROM public.visits v WHERE v.tenant_id = v_t AND v.patient_id = v_p);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('ai_reservations', v_n);

    -- Consent proof becomes the tombstone (purpose, status, timestamps, evidence; no guardian, no note).
    UPDATE public.consent_records c SET note = NULL, guardian_name = NULL, guardian_relation = NULL
     WHERE c.tenant_id = v_t AND c.patient_id = v_p AND (c.note IS NOT NULL OR c.guardian_name IS NOT NULL OR c.guardian_relation IS NOT NULL);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_counts := v_counts || jsonb_build_object('consent_tombstoned', v_n);

    -- The patient: erased, restricted for good (the clinical record and identity stay under the legal hold, C-1).
    INSERT INTO private.restricted_patients (tenant_id, patient_id, request_id, reason, restricted_at)
    VALUES (v_t, v_p, v_req.id, 'erasure', p_now)
    ON CONFLICT (tenant_id, patient_id) DO NOTHING;
    UPDATE public.patients p
       SET status = 'erased', erased_at = coalesce(p.erased_at, p_now), erasure_reason = 'privacy_request'
     WHERE p.tenant_id = v_t AND p.id = v_p;

    PERFORM set_config('clinicos.privacy', 'off', true);

    UPDATE public.privacy_requests r SET status = 'executed', executed_at = p_now, execution = v_counts WHERE r.id = v_req.id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (v_t, NULL, 'system', 'system', 'privacy.request.executed', 'privacy_request', v_req.id,
            jsonb_build_object('patient_id', v_p, 'counts', v_counts, 'system_actor', 'system:jobs'));

    RETURN jsonb_build_object('status', 'executed', 'counts', v_counts);
END;
$$;
REVOKE ALL ON FUNCTION private.execute_privacy_request(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.execute_privacy_request(uuid, timestamptz) IS
    'V2-13 13-03 (P1-17, D-4, C-1): executes a scheduled erasure once its cool-off has passed (under the request row lock; any other state is a no-op): deletes the patient''s queue rows, reminders, in-app notes, share tokens and command results naming the patient; clears AI visit links and reservations; reduces consents to the tombstone; marks the patient erased and restricted. Clinical rows, files, billing and identity stay under the legal hold until the horizon rules. Counts on the request and in audit_logs.';

CREATE FUNCTION public.privacy_execute_system(p_request_id uuid, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_request_id IS NULL OR p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '3 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 13-05a (A-7): never ahead of the database clock (the cool-off cannot be skipped by a skewed runner).
    RETURN private.execute_privacy_request(p_request_id, least(p_now, now()));
END;
$$;
REVOKE ALL ON FUNCTION public.privacy_execute_system(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.privacy_execute_system(uuid, timestamptz) TO service_role;
COMMENT ON FUNCTION public.privacy_execute_system(uuid, timestamptz) IS
    'V2-13 13-03: the privacy.execute job''s entry (service role, no session): private.execute_privacy_request at p_now (the runner''s clock, -1 day..+3 days of now()). Returns {status: executed|not_due|withdrawn|executed|...}.';

-- 3. Storage deletion -------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.storage_deletion_claim_system(p_limit integer)
RETURNS TABLE (id uuid, bucket text, path text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 13-05a: a row stuck in processing after its last attempt is failed (alert storage_deletion_stuck).
    UPDATE ops.storage_deletions s SET status = 'failed', last_error = 'storage_delete_stuck'
     WHERE s.status = 'processing' AND s.attempts >= 5 AND s.claimed_at < now() - INTERVAL '15 minutes';
    RETURN QUERY
    WITH c AS (
        SELECT s.id FROM ops.storage_deletions s
         WHERE (s.status = 'pending' OR (s.status = 'processing' AND s.claimed_at < now() - INTERVAL '15 minutes'))
           AND s.attempts < 5
         ORDER BY s.created_at, s.id
         LIMIT p_limit
           FOR UPDATE SKIP LOCKED
    )
    UPDATE ops.storage_deletions s
       SET status = 'processing', claimed_at = now(), attempts = s.attempts + 1
      FROM c WHERE s.id = c.id
    RETURNING s.id, s.bucket, s.path;
END;
$$;
REVOKE ALL ON FUNCTION public.storage_deletion_claim_system(integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_deletion_claim_system(integer) TO service_role;
COMMENT ON FUNCTION public.storage_deletion_claim_system(integer) IS
    'V2-13 13-03 (D-8): the storage.delete job claims up to p_limit queued objects (pending, or processing for over 15 minutes; fewer than 5 attempts) FOR UPDATE SKIP LOCKED, so two runners never take the same row. Service role only.';

CREATE FUNCTION public.storage_deletion_finish_system(p_done uuid[], p_failed uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_done integer;
    v_failed integer;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF coalesce(cardinality(p_done), 0) + coalesce(cardinality(p_failed), 0) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    UPDATE ops.storage_deletions s SET status = 'done', done_at = now(), last_error = NULL
     WHERE s.id = ANY (coalesce(p_done, '{}'::uuid[])) AND s.status = 'processing';
    GET DIAGNOSTICS v_done = ROW_COUNT;
    UPDATE ops.storage_deletions s
       SET status = CASE WHEN s.attempts >= 5 THEN 'failed' ELSE 'pending' END, last_error = 'storage_delete_failed'
     WHERE s.id = ANY (coalesce(p_failed, '{}'::uuid[])) AND s.status = 'processing';
    GET DIAGNOSTICS v_failed = ROW_COUNT;
    RETURN jsonb_build_object('done', v_done, 'failed', v_failed);
END;
$$;
REVOKE ALL ON FUNCTION public.storage_deletion_finish_system(uuid[], uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.storage_deletion_finish_system(uuid[], uuid[]) TO service_role;
COMMENT ON FUNCTION public.storage_deletion_finish_system(uuid[], uuid[]) IS
    'V2-13 13-03 (D-8): marks claimed storage deletions done, or back to pending (failed after 5 attempts). Only rows still processing change, so a late or repeated finish is harmless. Service role only.';

CREATE FUNCTION ops.enqueue_storage_delete()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM ops.storage_deletions s WHERE s.status IN ('pending', 'processing') AND s.attempts < 5) THEN
        RETURN NULL;
    END IF;
    RETURN ops.enqueue_job('storage.delete', NULL, '{}'::jsonb,
                           'storage-delete:' || to_char(date_bin(INTERVAL '10 minutes', now(), timestamptz '2000-01-01 00:00+00')
                                                        AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MI'), now(), 3);
END;
$$;
REVOKE ALL ON FUNCTION ops.enqueue_storage_delete() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_storage_delete() IS
    'V2-13 13-03 (D-8): when objects are queued, enqueues the storage.delete job of the 10-minute slot (dedupe storage-delete:<slot UTC>). pg_cron storage-delete. postgres only.';

SELECT cron.schedule('storage-delete', '*/10 * * * *', 'select ops.enqueue_storage_delete()');

-- 4. Alerts and schedules ----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.alert_rule_retention_run_failed(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH bad AS (
        SELECT x.rule_key, x.status FROM ops.retention_runs x
         WHERE x.source = 'sweep'
           AND (x.status = 'failed' OR (x.status = 'running' AND x.started_at < now() - INTERVAL '1 day'))
           AND x.started_at > now() - INTERVAL '7 days'
    )
    SELECT EXISTS (SELECT 1 FROM bad),
           jsonb_build_object('runs', (SELECT count(*) FROM bad),
                              'rules', (SELECT coalesce(jsonb_agg(DISTINCT b.rule_key), '[]'::jsonb) FROM bad b));
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_retention_run_failed(jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION ops.alert_rule_storage_deletion_stuck(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH bad AS (
        SELECT s.status FROM ops.storage_deletions s
         WHERE s.status = 'failed' OR (s.status IN ('pending', 'processing') AND s.created_at < now() - INTERVAL '1 day')
    )
    SELECT EXISTS (SELECT 1 FROM bad),
           jsonb_build_object('failed', (SELECT count(*) FROM bad WHERE bad.status = 'failed'),
                              'waiting', (SELECT count(*) FROM bad WHERE bad.status <> 'failed'));
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_storage_deletion_stuck(jsonb) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO ops.alert_rules (rule, severity, fn, enabled, cooldown_minutes, params, description) VALUES
    ('retention_run_failed', 'warn', 'ops.alert_rule_retention_run_failed', true, 1440, '{}'::jsonb,
     'A retention sweep run failed, or has not finished a day after it started (V2-13).'),
    ('storage_deletion_stuck', 'warn', 'ops.alert_rule_storage_deletion_stuck', true, 1440, '{}'::jsonb,
     'A queued storage deletion failed 5 times, or has waited over a day (V2-13).');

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

    -- The schedules of migrations 000033, 000035, 000039, 000040, 000162, 000176, 000177 and 000179, verbatim (name-keyed:
    -- cron.schedule with an existing name updates that row instead of adding one).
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
              ('audit-seal', '0 19 * * *', 'select ops.enqueue_audit_seal()'),
              ('retention-sweep', '30 20 * * *', 'select ops.enqueue_retention_sweep()'),
              ('storage-delete', '*/10 * * * *', 'select ops.enqueue_storage_delete()')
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
    'V2-04 04-07c (M-RESTORE), 12A-04, V2-13: idempotently (re-)creates the thirteen pg_cron schedules of the migrations (reminder-scan since 000162; '
    'audit-seal 000176, retention-sweep 000177, storage-delete 000179; ai-housekeeping replaced by retention rules in 000177), e.g. after a '
    'restore (cron.job is not in the dump). A newly created jobs-kick stays inactive unless p_activate_kick; '
    'ensure_schedules(true) activates it after the pending-jobs review. Returns the names expected/created/updated/'
    'inactive/activated. postgres only (SQL editor, restore runbook §8).';
REVOKE ALL ON FUNCTION ops.ensure_schedules(BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

-- 5. 12A forward-fix (assigned to V2-13): API key usage counters are written only by the API RPCs (definer, 000163); members read them.
DROP POLICY api_key_usage_daily_insert ON public.api_key_usage_daily;
DROP POLICY api_key_usage_daily_update ON public.api_key_usage_daily;
DROP POLICY api_key_usage_daily_delete ON public.api_key_usage_daily;
REVOKE INSERT, UPDATE, DELETE ON public.api_key_usage_daily FROM authenticated;

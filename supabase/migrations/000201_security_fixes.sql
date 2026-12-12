-- Migration: 000201_security_fixes.sql
-- V2-14 close, lane B3 (NEXT-PHASES-PLAN §2 PR-2; 14-PLAN "Inherited items", 14-05 step 3; 14-TRIAGE SEC-14-014).
-- Every replaced function restates its LATEST body (taken from the applied schema, i.e. the newest CREATE OR REPLACE) and its
-- SET options; only the lines marked "000201" change. Proof: supabase/tests/database/security_fixes_14.test.sql.
--
-- 1. SEC-14-014 (db advisors WARN 0011): public.normalize_indian_phone_e164 (body 000017) gets SET search_path = '' and
--    pg_catalog-qualified calls. Behaviour unchanged.
-- 2. Jobs, inherited from V2-04 (04-07 triage IND L5; 04-07b "Not changed"):
--    a. ops.alert_rule_dead_letter (000039): a webhook row the delivery reaper set to failed / outcome_unknown is reclaimed by
--       webhook_delivery_claim (at-least-once); it is not a dead letter and no longer counts.
--    b. ops.backup_runner_stale (000032): counts pg_cron passes only, as runner_stale does since 04-07b (a manual or test pass
--       does not prove the scheduler works).
--    c. ops.cleanup (latest body: the applied schema) also keeps the newest ok pg_cron pass, so runner_stale's last_ok_at detail
--       is not null after 14 days of manual passes only.
--    d. ops.replay_job (000041): resets deferrals with attempts (a replayed job gets its 20 free deferrals back).
-- 3. 09B S-3: public.record_vitals(p_tenant_id, p_visit_id, p_vitals), a SECURITY DEFINER command in the V2-07 pattern (session
--    actor, active clinic, vitals:edit, input validation equal to vitalsSchema, the visit row locked, the sent fields merged into
--    the stored reading, BMI from the merged weight and height, recorder = the session user, vitals.record audit row). The only
--    request-path writer (features/visits/service.ts recordVisitVitals) moves to it in the same change, then
--    REVOKE UPDATE (vitals) ON public.clinical_notes FROM authenticated: no API role writes clinical_notes directly any more.
-- 4. 09B S-4: private.specialty_data_ok(jsonb) (INVOKER, IMMUTABLE, no API grant) checks specialty_data against
--    specialtyDataSchema (empty, general_physician, dental, pediatrics; keys, types, ranges); private.save_consultation_draft_core
--    refuses anything else with INPUT_INVALID.
-- 5. 08 S-11: REVOKE UPDATE (priority, called_at, completed_at) ON public.queue_tokens FROM authenticated. No app path writes
--    queue_tokens directly (check_in_visit, start_consultation, complete_visit and the walk-in commands are definer commands).
-- 6. SEC-14-019 (14-PLAN D-9, routed from lane B5): private.assert_session_live(); private.recent_auth_ok checks liveness at both
--    levels; the D-9 commands without a recent-auth step call it first; api_keys_update / webhook_subscriptions_delete policies
--    add session_is_live(). SEC-14-021 (AUTH §4.4): resend_invitation refuses a 4th resend of one invitation (RATE_LIMITED).
--    Item 5 is also SEC-14-023.
-- 7. SEC-14-B2-01 (routed from lane B2): billing_internal.apply_provider_state's fallback price lookup is restricted to base plans.
-- vault.decrypted_secrets (04-07 triage): service_role's SELECT is granted by supabase_admin, so a REVOKE run as postgres is a
-- no-op; it is recorded as a platform residual (lane notes), not changed here.
-- Expand-only apart from the two revokes (contract of grants with no remaining caller). The app build that calls record_vitals
-- and this migration go out together (apply the migration, then promote the build).

-- 1. SEC-14-014 ------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalize_indian_phone_e164(raw_phone TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    digits TEXT;
BEGIN
    IF raw_phone IS NULL OR pg_catalog.btrim(raw_phone) = '' THEN
        RETURN raw_phone;
    END IF;

    -- Strip non-digits
    digits := pg_catalog.regexp_replace(raw_phone, '\D', '', 'g');

    -- If 12 digits starting with 91, trim leading 91
    IF pg_catalog.length(digits) = 12 AND digits LIKE '91%' THEN
        digits := pg_catalog.substr(digits, 3);
    -- If 11 digits starting with 0, trim leading 0
    ELSIF pg_catalog.length(digits) = 11 AND digits LIKE '0%' THEN
        digits := pg_catalog.substr(digits, 2);
    END IF;

    -- If exactly 10 digits starting with [6-9], format as E.164 (+91XXXXXXXXXX)
    IF pg_catalog.length(digits) = 10 AND digits ~ '^[6-9]' THEN
        RETURN '+91' || digits;
    END IF;

    -- Fallback to trimmed raw phone if non-standard or landline
    RETURN pg_catalog.btrim(raw_phone);
END;
$$;
COMMENT ON FUNCTION public.normalize_indian_phone_e164(TEXT) IS
    '000017: a 10-digit Indian mobile (with or without 91 / 0) -> +91XXXXXXXXXX; anything else trimmed. 000201 (SEC-14-014): search_path pinned to empty.';

-- 2a. IND L5: dead_letter ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.alert_rule_dead_letter(p_params jsonb)
 RETURNS TABLE(firing boolean, details jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    WITH p AS (
        SELECT coalesce((p_params ->> 'window_minutes')::int, 15) AS window_minutes
    ),
    w AS (
        SELECT p.window_minutes, now() - make_interval(mins => p.window_minutes) AS since FROM p
    ),
    jobs AS (
        SELECT count(*) AS n
          FROM ops.jobs j, w
         WHERE j.status = 'dead' AND j.finished_at >= w.since AND j.kind <> 'alert.notify'
    ),
    ids AS (
        SELECT coalesce(jsonb_agg(x.id ORDER BY x.finished_at DESC, x.id), '[]'::jsonb) AS ids
          FROM (
              SELECT j.id, j.finished_at
                FROM ops.jobs j, w
               WHERE j.status = 'dead' AND j.finished_at >= w.since AND j.kind <> 'alert.notify'
               ORDER BY j.finished_at DESC, j.id
               LIMIT 10
          ) x
    ),
    msgs AS (
        SELECT count(*) AS n
          FROM public.communication_queue q, w
         WHERE q.status = 'dead_letter' AND q.updated_at >= w.since
    ),
    hooks AS (
        SELECT count(*) AS n
          FROM public.webhook_delivery_queue d, w
         WHERE d.status = 'failed' AND d.updated_at >= w.since
           -- 000201 (IND L5): a reaper-failed row (outcome_unknown) is claimed again; it is not a dead letter.
           AND d.last_error IS DISTINCT FROM 'outcome_unknown'
    )
    SELECT (jobs.n + msgs.n + hooks.n) > 0,
           jsonb_build_object(
               'window_minutes', w.window_minutes,
               'jobs_dead', jobs.n,
               'messages_dead_letter', msgs.n,
               'webhooks_failed', hooks.n,
               'job_ids', ids.ids
           )
      FROM w, jobs, ids, msgs, hooks;
$function$;

-- 2b. backup_runner_stale: pg_cron passes only ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.backup_runner_stale()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'jobs_runner_url')
       AND NOT EXISTS (
           SELECT 1
             FROM ops.job_runner_runs r
            WHERE r.ok
              -- 000201 (04-07b): only a scheduler-triggered pass proves the runner is kicked (as runner_stale).
              AND r.source = 'pg_cron'
              AND coalesce(r.finished_at, r.started_at) > now() - interval '15 minutes'
       );
$function$;
COMMENT ON FUNCTION ops.backup_runner_stale() IS
    'V2-04 04-05a (R-41): backup.sh dead-man check; true = a configured job runner has no ok pg_cron pass in 15 minutes (000201: manual and test passes no longer count, as runner_stale since 04-07b).';

-- 2c. ops.cleanup keeps the newest ok pg_cron pass ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.cleanup()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_out JSONB := '{}'::jsonb;
    v_n INTEGER;
BEGIN
    DELETE FROM ops.jobs j
     WHERE j.status IN ('done', 'cancelled') AND coalesce(j.finished_at, j.updated_at) < now() - INTERVAL '7 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('jobs_finished', v_n);

    DELETE FROM ops.jobs j
     WHERE j.status = 'dead' AND coalesce(j.finished_at, j.updated_at) < now() - INTERVAL '30 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('jobs_dead', v_n);

    DELETE FROM ops.job_runner_runs r
     WHERE r.started_at < now() - INTERVAL '14 days'
       AND r.id IS DISTINCT FROM (
           SELECT k.id FROM ops.job_runner_runs k WHERE k.ok ORDER BY k.started_at DESC, k.id DESC LIMIT 1
       )
       -- 000201 (V2-14, 04-07b): the newest ok pg_cron pass is kept too, so runner_stale's last_ok_at stays set.
       AND r.id IS DISTINCT FROM (
           SELECT k.id FROM ops.job_runner_runs k WHERE k.ok AND k.source = 'pg_cron' ORDER BY k.started_at DESC, k.id DESC LIMIT 1
       );
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('job_runner_runs', v_n);

    DELETE FROM ops.inbound_webhook_events e WHERE e.received_at < now() - INTERVAL '30 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('inbound_webhook_events', v_n);

    DELETE FROM ops.alerts a WHERE a.status = 'resolved' AND a.resolved_at < now() - INTERVAL '180 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('alerts', v_n);

    DELETE FROM ops.heartbeats h
     WHERE h.at < now() - INTERVAL '90 days'
       AND h.id IS DISTINCT FROM (SELECT k.id FROM ops.heartbeats k ORDER BY k.at DESC, k.id DESC LIMIT 1);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('heartbeats', v_n);

    DELETE FROM ops.quota_snapshots q
     WHERE q.at < now() - INTERVAL '400 days'
       AND q.id IS DISTINCT FROM (SELECT k.id FROM ops.quota_snapshots k ORDER BY k.at DESC, k.id DESC LIMIT 1);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('quota_snapshots', v_n);

    DELETE FROM ops.backup_runs b
     WHERE b.created_at < now() - INTERVAL '400 days'
       AND b.id NOT IN (
           SELECT DISTINCT ON (k.environment) k.id
             FROM ops.backup_runs k
            ORDER BY k.environment, k.started_at DESC, k.id DESC
       );
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('backup_runs', v_n);

    DELETE FROM ops.rum_daily d WHERE d.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_daily', v_n);

    DELETE FROM ops.rum_overflow o WHERE o.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_overflow', v_n);

    -- V2-11 11-04 (D-10, FT-07): auth events and their overflow counter, 180 days (kept from 000174's body).
    DELETE FROM ops.auth_events e WHERE e.at < now() - INTERVAL '180 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('auth_events', v_n);

    DELETE FROM ops.auth_events_overflow o WHERE o.day < (now() AT TIME ZONE 'utc')::date - 180;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('auth_events_overflow', v_n);

    -- V2-13: retention runs 400 days (the newest run of each rule kept); finished storage deletions 30 days; seal checks 400 days.
    DELETE FROM ops.retention_runs x
     WHERE x.started_at < now() - INTERVAL '400 days'
       AND x.id NOT IN (SELECT DISTINCT ON (k.rule_key) k.id FROM ops.retention_runs k ORDER BY k.rule_key, k.started_at DESC, k.id DESC)
       AND x.id NOT IN (SELECT r.approved_run_id FROM private.retention_rules r WHERE r.approved_run_id IS NOT NULL);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('retention_runs', v_n);

    DELETE FROM ops.storage_deletions s WHERE s.status = 'done' AND s.done_at < now() - INTERVAL '30 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('storage_deletions', v_n);

    DELETE FROM ops.audit_seal_checks c
     WHERE c.checked_at < now() - INTERVAL '400 days'
       AND c.id IS DISTINCT FROM (SELECT k.id FROM ops.audit_seal_checks k ORDER BY k.checked_at DESC, k.id DESC LIMIT 1);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('audit_seal_checks', v_n);

    -- V2-12A 12A-06a L-5: a rotated-out webhook secret is kept only while it is valid (the claim stops returning it at expiry).
    UPDATE public.webhook_subscriptions s
       SET previous_signing_secret = NULL, previous_secret_expires_at = NULL
     WHERE s.previous_secret_expires_at IS NOT NULL AND s.previous_secret_expires_at <= now();
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('webhook_previous_secrets', v_n);

    RETURN v_out;
END;
$function$;


-- 2d. replay_job resets deferrals -------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.replay_job(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_job RECORD;
BEGIN
    SELECT j.id, j.kind, j.status, j.payload INTO v_job FROM ops.jobs j WHERE j.id = p_id FOR UPDATE;
    -- Not found, not dead, or an unmatched reply whose phone is already erased: nothing to replay.
    IF NOT FOUND OR v_job.status <> 'dead' OR v_job.kind = 'message.reply_unmatched' THEN
        RAISE EXCEPTION 'JOB_NOT_REPLAYABLE' USING ERRCODE = 'P0001';
    END IF;

    -- 04-07a M-REPLAY: a dead-lettered row had its share links and tokens replaced by "[redacted]" (000024 scrub
    -- trigger). Sending it again would give the patient a broken link: refuse; the clinic shares again from the app.
    IF v_job.kind = 'message.send' AND EXISTS (
        SELECT 1
          FROM public.communication_queue q
         WHERE q.id = (v_job.payload ->> 'queue_id')::uuid
           AND (jsonb_path_exists(coalesce(q.template_params, '{}'::jsonb), 'strict $.** ? (@ == "[redacted]")')
                OR jsonb_path_exists(coalesce(q.metadata, '{}'::jsonb), 'strict $.** ? (@ == "[redacted]")'))
    ) THEN
        RAISE EXCEPTION 'JOB_NOT_REPLAYABLE' USING ERRCODE = 'P0001';
    END IF;

    UPDATE ops.jobs j
       SET status = 'pending',
           attempts = 0,
           -- 000201 (04-07b): the free deferrals come back with the attempts.
           deferrals = 0,
           run_at = now(),
           finished_at = NULL,
           locked_until = NULL,
           lease_token = NULL,
           locked_by = NULL,
           updated_at = now()
     WHERE j.id = v_job.id;

    IF v_job.kind = 'message.send' THEN
        UPDATE public.communication_queue q
           SET status = 'pending', retry_count = 0, next_retry_at = now(), error_message = NULL, updated_at = now()
         WHERE q.id = (v_job.payload ->> 'queue_id')::uuid
           AND q.status IN ('failed', 'dead_letter');
    ELSIF v_job.kind = 'webhook.deliver' THEN
        UPDATE public.webhook_delivery_queue w
           SET status = 'pending', retry_count = 0, next_retry_at = now(), last_error = NULL, updated_at = now()
         WHERE w.id = (v_job.payload ->> 'delivery_id')::uuid
           AND w.status = 'failed';
    END IF;
END;
$function$;
COMMENT ON FUNCTION ops.replay_job(uuid) IS
    'V2-04 04-03c (R-35), 04-07a (M-REPLAY), 000201: replays a dead job: pending, attempts 0, deferrals 0, due now; a message.send / webhook.deliver delivery row goes back to pending with retry_count 0. Raises JOB_NOT_REPLAYABLE for a missing or non-dead job, for message.reply_unmatched (its phone is erased) and for a message.send whose row was redacted (a share link would arrive broken: share again from the app). postgres only.';

-- 3. S-4: specialty_data shapes ---------------------------------------------------------------------------------------------
-- The shapes of specialtyDataSchema (features/consultation/schema.ts): an empty object, or one of three specialities with their
-- keys, types and ranges. Optional keys may be absent; a key the schema marks nullable may be null; nothing else is accepted.
CREATE FUNCTION private.specialty_data_ok(p jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v jsonb;
    v_key text;
    v_el jsonb;
    v_n numeric;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
        RETURN false;
    END IF;
    IF p = '{}'::jsonb THEN
        RETURN true;
    END IF;
    IF jsonb_typeof(p -> 'specialty') IS DISTINCT FROM 'string' THEN
        RETURN false;
    END IF;

    IF p ->> 'specialty' = 'general_physician' THEN
        IF EXISTS (SELECT 1 FROM jsonb_object_keys(p) k WHERE k NOT IN ('specialty', 'general_exam', 'exam', 'systemic')) THEN
            RETURN false;
        END IF;
        IF p ? 'general_exam' THEN
            v := p -> 'general_exam';
            IF jsonb_typeof(v) <> 'object'
               OR EXISTS (SELECT 1 FROM jsonb_each(v) e
                           WHERE e.key NOT IN ('pallor', 'icterus', 'cyanosis', 'clubbing', 'lymphadenopathy', 'edema')
                              OR jsonb_typeof(e.value) <> 'boolean') THEN
                RETURN false;
            END IF;
        END IF;
        IF p ? 'systemic' THEN
            v := p -> 'systemic';
            IF jsonb_typeof(v) <> 'object'
               OR EXISTS (SELECT 1 FROM jsonb_each(v) e
                           WHERE e.key NOT IN ('gen', 'ent', 'cvs', 'rs', 'pa', 'cns')
                              OR jsonb_typeof(e.value) NOT IN ('string', 'null')
                              OR (jsonb_typeof(e.value) = 'string' AND char_length(e.value #>> '{}') > 500)) THEN
                RETURN false;
            END IF;
        END IF;
        IF p ? 'exam' THEN
            v := p -> 'exam';
            IF jsonb_typeof(v) <> 'object'
               OR EXISTS (SELECT 1 FROM jsonb_object_keys(v) k WHERE k NOT IN ('template_id', 'systems'))
               OR jsonb_typeof(v -> 'template_id') IS DISTINCT FROM 'string'
               OR (v ->> 'template_id') !~ '^[a-z0-9_]{1,24}$'
               OR jsonb_typeof(v -> 'systems') IS DISTINCT FROM 'object' THEN
                RETURN false;
            END IF;
            FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(v -> 'systems') e LOOP
                IF v_key !~ '^[a-z0-9_]{1,16}$'
                   OR jsonb_typeof(v_el) <> 'object'
                   OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_el) k WHERE k NOT IN ('abnormal', 'findings', 'side', 'note'))
                   OR jsonb_typeof(v_el -> 'abnormal') IS DISTINCT FROM 'boolean'
                   OR jsonb_typeof(v_el -> 'findings') IS DISTINCT FROM 'array'
                   OR jsonb_array_length(v_el -> 'findings') > 20
                   OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_el -> 'findings') a(x)
                               WHERE jsonb_typeof(a.x) <> 'string' OR char_length(a.x #>> '{}') NOT BETWEEN 1 AND 80)
                   OR (v_el ? 'side' AND jsonb_typeof(v_el -> 'side') <> 'null'
                       AND (jsonb_typeof(v_el -> 'side') <> 'string' OR (v_el ->> 'side') NOT IN ('Right', 'Left', 'Bilateral')))
                   OR (v_el ? 'note' AND jsonb_typeof(v_el -> 'note') NOT IN ('string', 'null'))
                   OR (jsonb_typeof(v_el -> 'note') = 'string' AND char_length(v_el ->> 'note') > 200) THEN
                    RETURN false;
                END IF;
            END LOOP;
        END IF;
        RETURN true;

    ELSIF p ->> 'specialty' = 'dental' THEN
        IF EXISTS (SELECT 1 FROM jsonb_object_keys(p) k WHERE k NOT IN ('specialty', 'odontogram', 'general_notes'))
           OR (p ? 'general_notes' AND jsonb_typeof(p -> 'general_notes') NOT IN ('string', 'null'))
           OR (jsonb_typeof(p -> 'general_notes') = 'string' AND char_length(p ->> 'general_notes') > 1000)
           OR (p ? 'odontogram' AND jsonb_typeof(p -> 'odontogram') <> 'array') THEN
            RETURN false;
        END IF;
        FOR v_el IN SELECT a.x FROM jsonb_array_elements(coalesce(p -> 'odontogram', '[]'::jsonb)) a(x) LOOP
            IF jsonb_typeof(v_el) <> 'object'
               OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_el) k WHERE k NOT IN ('tooth_number', 'condition_tags', 'notes'))
               OR jsonb_typeof(v_el -> 'tooth_number') IS DISTINCT FROM 'number'
               OR (v_el ? 'condition_tags' AND jsonb_typeof(v_el -> 'condition_tags') <> 'array')
               OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v_el -> 'condition_tags', '[]'::jsonb)) a(t)
                           WHERE jsonb_typeof(a.t) <> 'string'
                              OR (a.t #>> '{}') NOT IN ('decay', 'crown', 'missing', 'rct', 'filled', 'extraction'))
               OR (v_el ? 'notes' AND jsonb_typeof(v_el -> 'notes') NOT IN ('string', 'null'))
               OR (jsonb_typeof(v_el -> 'notes') = 'string' AND char_length(v_el ->> 'notes') > 250) THEN
                RETURN false;
            END IF;
            -- FDI: adult 11-18, 21-28, 31-38, 41-48; deciduous 51-55, 61-65, 71-75, 81-85.
            v_n := (v_el ->> 'tooth_number')::numeric;
            IF v_n <> trunc(v_n)
               OR NOT ((trunc(v_n / 10) BETWEEN 1 AND 4 AND mod(v_n, 10) BETWEEN 1 AND 8)
                       OR (trunc(v_n / 10) BETWEEN 5 AND 8 AND mod(v_n, 10) BETWEEN 1 AND 5)) THEN
                RETURN false;
            END IF;
        END LOOP;
        RETURN true;

    ELSIF p ->> 'specialty' = 'pediatrics' THEN
        IF EXISTS (SELECT 1 FROM jsonb_object_keys(p) k WHERE k NOT IN ('specialty', 'birth_history', 'head_circumference_cm', 'immunizations_given'))
           OR (p ? 'head_circumference_cm' AND jsonb_typeof(p -> 'head_circumference_cm') NOT IN ('number', 'null'))
           OR (jsonb_typeof(p -> 'head_circumference_cm') = 'number' AND (p ->> 'head_circumference_cm')::numeric NOT BETWEEN 25 AND 65)
           OR (p ? 'immunizations_given' AND jsonb_typeof(p -> 'immunizations_given') <> 'array')
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p -> 'immunizations_given', '[]'::jsonb)) a(x) WHERE jsonb_typeof(a.x) <> 'string') THEN
            RETURN false;
        END IF;
        IF p ? 'birth_history' THEN
            v := p -> 'birth_history';
            IF jsonb_typeof(v) <> 'object'
               OR EXISTS (SELECT 1 FROM jsonb_object_keys(v) k
                           WHERE k NOT IN ('gestational_age_weeks', 'birth_weight_kg', 'delivery_type', 'complications'))
               OR (v ? 'gestational_age_weeks' AND jsonb_typeof(v -> 'gestational_age_weeks') NOT IN ('number', 'null'))
               OR (jsonb_typeof(v -> 'gestational_age_weeks') = 'number' AND (v ->> 'gestational_age_weeks')::numeric NOT BETWEEN 20 AND 45)
               OR (v ? 'birth_weight_kg' AND jsonb_typeof(v -> 'birth_weight_kg') NOT IN ('number', 'null'))
               OR (jsonb_typeof(v -> 'birth_weight_kg') = 'number' AND (v ->> 'birth_weight_kg')::numeric NOT BETWEEN 0.5 AND 10)
               OR (v ? 'delivery_type' AND jsonb_typeof(v -> 'delivery_type') <> 'null'
                   AND (jsonb_typeof(v -> 'delivery_type') <> 'string' OR (v ->> 'delivery_type') NOT IN ('normal', 'c_section', 'assisted')))
               OR (v ? 'complications' AND jsonb_typeof(v -> 'complications') NOT IN ('string', 'null'))
               OR (jsonb_typeof(v -> 'complications') = 'string' AND char_length(v ->> 'complications') > 500) THEN
                RETURN false;
            END IF;
        END IF;
        RETURN true;
    END IF;

    -- Any other specialty has no stored shape.
    RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION private.specialty_data_ok(jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.specialty_data_ok(jsonb) IS
    '000201 (V2-14, 09B S-4): true when specialty_data is empty or one of the specialtyDataSchema shapes (general_physician, dental, pediatrics: keys, types, ranges). Used by private.save_consultation_draft_core; no API grant.';


-- 3b. private.save_consultation_draft_core: the applied body (000116, moved by 000166) with the specialty_data check (marked 000201).
CREATE OR REPLACE FUNCTION private.save_consultation_draft_core(p_tenant_id uuid, p_visit_id uuid, p_expected_version integer, p_patch jsonb, p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_replay jsonb;
    v_visit record;
    v_notes record;
    v_key text;
    v_el jsonb;
    v_fields text[] := ARRAY[]::text[];
    v_mkeys constant text[] := ARRAY['systolic', 'diastolic', 'pulse', 'temperature', 'spo2', 'weight', 'height', 'respiratory_rate', 'bmi'];
    v_in jsonb;
    v_vitals jsonb;
    v_has_measure boolean;
    v_same boolean;
    v_prov jsonb;
    v_specialty text;
    v_metadata jsonb;
    v_overwrite boolean := false;
    v_started boolean := false;
    v_new_version integer;
    v_fu jsonb;
    v_fu_date date;
    v_result jsonb;
    -- 000116 (S-4): the measurement ranges of vitalsSchema (features/consultation/schema.ts): [min, max, integer only].
    v_ranges constant jsonb := '{"systolic": [50, 250, true], "diastolic": [30, 150, true], "pulse": [30, 220, true],
                                 "temperature": [90, 110, false], "spo2": [50, 100, true], "weight": [0.5, 300, false],
                                 "height": [20, 250, false], "respiratory_rate": [8, 60, true], "sugar": [10, 1000, false]}'::jsonb;
    v_range jsonb;
    v_num numeric;
    v_today date;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. The tenant is the session's ACTIVE clinic (another clinic reads as not found), then consultations:edit there.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'consultations:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Input: a visit, a version, and a patch of known keys and types, at most 256 kB.
    IF p_visit_id IS NULL OR p_expected_version IS NULL OR p_expected_version < 0
       OR p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb
       OR octet_length(p_patch::text) > 262144 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_patch) LOOP
        IF v_key NOT IN ('vitals', 'chief_complaints', 'clinical_notes', 'specialty_data', 'investigations_advised', 'advice',
                         'specialty', 'provenance', 'follow_up', 'conflict_overwrite') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;
    IF (p_patch ? 'vitals' AND jsonb_typeof(p_patch -> 'vitals') NOT IN ('object', 'null'))
       OR (p_patch ? 'chief_complaints' AND jsonb_typeof(p_patch -> 'chief_complaints') <> 'array')
       OR (p_patch ? 'clinical_notes' AND jsonb_typeof(p_patch -> 'clinical_notes') NOT IN ('string', 'null'))
       OR (p_patch ? 'specialty_data' AND jsonb_typeof(p_patch -> 'specialty_data') NOT IN ('object', 'null'))
       OR (p_patch ? 'investigations_advised' AND jsonb_typeof(p_patch -> 'investigations_advised') <> 'array')
       OR (p_patch ? 'advice' AND jsonb_typeof(p_patch -> 'advice') <> 'array')
       OR (p_patch ? 'specialty' AND (jsonb_typeof(p_patch -> 'specialty') <> 'string'
                                      OR (p_patch ->> 'specialty') NOT IN ('general_physician', 'dental', 'pediatrics')))
       OR (p_patch ? 'provenance' AND jsonb_typeof(p_patch -> 'provenance') NOT IN ('object', 'null'))
       OR (p_patch ? 'follow_up' AND jsonb_typeof(p_patch -> 'follow_up') NOT IN ('object', 'null'))
       OR (p_patch ? 'conflict_overwrite' AND jsonb_typeof(p_patch -> 'conflict_overwrite') <> 'boolean') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The text-list columns hold strings only (at most 200 entries, 500 characters each).
    FOREACH v_key IN ARRAY ARRAY['investigations_advised', 'advice'] LOOP
        IF p_patch ? v_key THEN
            IF jsonb_array_length(p_patch -> v_key) > 200
               OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_patch -> v_key) a(el)
                           WHERE jsonb_typeof(a.el) <> 'string' OR char_length(a.el #>> '{}') > 500) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END IF;
    END LOOP;
    IF p_patch ? 'chief_complaints' THEN
        IF jsonb_array_length(p_patch -> 'chief_complaints') > 100
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_patch -> 'chief_complaints') a(el) WHERE jsonb_typeof(a.el) <> 'object') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        -- 000116 (S-4): each complaint has the keys and types of chiefComplaintItemSchema: symptom 1 to 200 characters; optional id (a string of at most
        -- 100), duration_val (a positive integer), duration_unit (days, weeks, months, years) and notes (a string of at most 500, or null). Nothing else.
        FOR v_el IN SELECT a.el FROM jsonb_array_elements(p_patch -> 'chief_complaints') a(el) LOOP
            IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_el) k WHERE k NOT IN ('id', 'symptom', 'duration_val', 'duration_unit', 'notes'))
               OR jsonb_typeof(v_el -> 'symptom') IS DISTINCT FROM 'string'
               OR char_length(v_el ->> 'symptom') NOT BETWEEN 1 AND 200
               OR (v_el ? 'id' AND (jsonb_typeof(v_el -> 'id') <> 'string' OR char_length(v_el ->> 'id') > 100))
               OR (v_el ? 'duration_unit' AND (jsonb_typeof(v_el -> 'duration_unit') <> 'string'
                                               OR (v_el ->> 'duration_unit') NOT IN ('days', 'weeks', 'months', 'years')))
               OR (v_el ? 'notes' AND (jsonb_typeof(v_el -> 'notes') NOT IN ('string', 'null') OR char_length(v_el ->> 'notes') > 500)) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
            IF v_el ? 'duration_val' THEN
                IF jsonb_typeof(v_el -> 'duration_val') <> 'number' THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
                v_num := (v_el ->> 'duration_val')::numeric;
                IF v_num <= 0 OR v_num <> trunc(v_num) OR v_num > 9007199254740991 THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            END IF;
        END LOOP;
    END IF;
    -- Vitals: known keys only; the measurements are numbers or null, inside the ranges of vitalsSchema (000116, S-4: before, the ranges were the
    -- service's zod schema only, so a direct RPC call stored any number); systolic above diastolic when both are given; sugar_type is one of the three.
    IF p_patch ? 'vitals' AND jsonb_typeof(p_patch -> 'vitals') = 'object' THEN
        FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(p_patch -> 'vitals') e LOOP
            IF v_key = ANY (v_mkeys) OR v_key = 'sugar' THEN
                IF jsonb_typeof(v_el) NOT IN ('number', 'null') THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
                v_range := v_ranges -> v_key;
                IF jsonb_typeof(v_el) = 'number' AND v_range IS NOT NULL THEN
                    v_num := (v_el #>> '{}')::numeric;
                    IF v_num < (v_range ->> 0)::numeric OR v_num > (v_range ->> 1)::numeric
                       OR ((v_range ->> 2)::boolean AND v_num <> trunc(v_num)) THEN
                        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                    END IF;
                END IF;
            ELSIF v_key = 'sugar_type' THEN
                IF jsonb_typeof(v_el) NOT IN ('string', 'null')
                   OR (jsonb_typeof(v_el) = 'string' AND (v_el #>> '{}') NOT IN ('random', 'fasting', 'pp')) THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSIF v_key IN ('recorded_at', 'recorded_by') THEN
                IF jsonb_typeof(v_el) NOT IN ('string', 'null') OR char_length(v_el #>> '{}') > 64 THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSE
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
        IF jsonb_typeof(p_patch -> 'vitals' -> 'systolic') = 'number' AND jsonb_typeof(p_patch -> 'vitals' -> 'diastolic') = 'number'
           AND (p_patch -> 'vitals' ->> 'systolic')::numeric <= (p_patch -> 'vitals' ->> 'diastolic')::numeric THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000201 (V2-14, 09B S-4): specialty_data holds one of the shapes the readers expect (features/consultation/schema.ts
    -- specialtyDataSchema: general_physician, dental, pediatrics) or is empty; before, any object was stored.
    IF p_patch ? 'specialty_data' AND jsonb_typeof(p_patch -> 'specialty_data') = 'object'
       AND NOT private.specialty_data_ok(p_patch -> 'specialty_data') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Provenance: exactly the two AI keys the draft may carry (08-06a S-3).
    IF p_patch ? 'provenance' AND jsonb_typeof(p_patch -> 'provenance') = 'object' THEN
        v_prov := p_patch -> 'provenance';
        FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(v_prov) e LOOP
            IF v_key = 'ai_assisted' THEN
                IF jsonb_typeof(v_el) <> 'boolean' THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSIF v_key = 'ai_sections_used' THEN
                IF jsonb_typeof(v_el) <> 'array' OR jsonb_array_length(v_el) > 20
                   OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_el) a(x)
                               WHERE jsonb_typeof(a.x) <> 'string' OR char_length(a.x #>> '{}') > 40) THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSE
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    END IF;
    -- Follow-up: a calendar date, a note of at most 500 characters, the UI's interval word is accepted and not stored.
    IF p_patch ? 'follow_up' AND jsonb_typeof(p_patch -> 'follow_up') = 'object' THEN
        v_fu := p_patch -> 'follow_up';
        FOR v_key IN SELECT jsonb_object_keys(v_fu) LOOP
            IF v_key NOT IN ('follow_up_date', 'notes', 'interval') THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
        IF jsonb_typeof(v_fu -> 'follow_up_date') IS DISTINCT FROM 'string'
           OR (v_fu ->> 'follow_up_date') !~ '^\d{4}-\d{2}-\d{2}$'
           OR (v_fu ? 'notes' AND (jsonb_typeof(v_fu -> 'notes') NOT IN ('string', 'null') OR char_length(v_fu ->> 'notes') > 500))
           OR (v_fu ? 'interval' AND jsonb_typeof(v_fu -> 'interval') NOT IN ('string', 'null')) THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        BEGIN
            v_fu_date := (v_fu ->> 'follow_up_date')::date;
        EXCEPTION WHEN data_exception THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END;
        IF to_char(v_fu_date, 'YYYY-MM-DD') <> (v_fu ->> 'follow_up_date') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        -- 000116 (S-4): a follow-up falls from the clinic's today to 366 days on, in the clinic's zone. The date the visit's follow-up already holds is
        -- accepted unchanged (an amendment of an older visit may edit the note of a follow-up whose date has passed).
        v_today := public.tenant_local_date(p_tenant_id, now());
        IF (v_fu_date < v_today OR v_fu_date > v_today + 366)
           AND NOT EXISTS (SELECT 1 FROM public.follow_ups f
                            WHERE f.tenant_id = p_tenant_id AND f.visit_id = p_visit_id AND f.follow_up_date = v_fu_date) THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.save_consultation_draft',
                                      private.command_request_hash(jsonb_build_object(
                                          'visit', p_visit_id, 'expected_version', p_expected_version, 'patch', p_patch)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock the visit, then its notes row (a sign-off, an amendment and another draft save on this visit run one after the other).
    SELECT v.status, v.signed_at, v.patient_id, v.specialty, v.metadata INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT n.draft_version, n.vitals INTO v_notes
      FROM public.clinical_notes n
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- A sealed visit (signed and not reopened) or an unsigned completed or cancelled one takes no draft (recordState, V2-09a R-2, R-11).
    IF v_visit.status IN ('completed', 'cancelled') OR (v_visit.signed_at IS NOT NULL AND v_visit.status <> 'in_consultation') THEN
        RAISE EXCEPTION 'DRAFT_LOCKED' USING ERRCODE = 'P0001';
    END IF;
    -- Optimistic concurrency: the draft was read at expected_version; anything else is another writer's change.
    IF v_notes.draft_version <> p_expected_version THEN
        RAISE EXCEPTION 'DRAFT_CONFLICT' USING ERRCODE = 'P0001';
    END IF;

    -- 5. Writes: only the keys present.
    v_overwrite := coalesce((p_patch ->> 'conflict_overwrite')::boolean, false);
    FOREACH v_key IN ARRAY ARRAY['vitals', 'chief_complaints', 'clinical_notes', 'specialty_data', 'investigations_advised', 'advice',
                                 'specialty', 'provenance', 'follow_up'] LOOP
        IF p_patch ? v_key THEN
            v_fields := v_fields || v_key;
        END IF;
    END LOOP;
    IF cardinality(v_fields) = 0 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- Vitals: the recorder is never caller-chosen (V2-01 F6, SEC-02). The same measurements as stored keep the stored recorder (a doctor
    -- saving a draft does not re-attribute a nurse's reading); changed measurements record the actor.
    v_vitals := v_notes.vitals;
    IF p_patch ? 'vitals' THEN
        v_in := CASE WHEN jsonb_typeof(p_patch -> 'vitals') = 'object' THEN (p_patch -> 'vitals') - 'recorded_by' ELSE '{}'::jsonb END;
        v_has_measure := EXISTS (SELECT 1 FROM unnest(v_mkeys) k WHERE jsonb_typeof(v_in -> k) = 'number');
        IF v_has_measure THEN
            v_same := NOT EXISTS (SELECT 1 FROM unnest(v_mkeys) k
                                   WHERE coalesce(v_in -> k, 'null'::jsonb) IS DISTINCT FROM coalesce(v_notes.vitals -> k, 'null'::jsonb));
            IF v_same AND jsonb_typeof(v_notes.vitals -> 'recorded_by') = 'string' THEN
                v_in := v_in || jsonb_build_object('recorded_by', v_notes.vitals -> 'recorded_by');
            ELSE
                v_in := v_in || jsonb_build_object('recorded_by', v_uid::text);
            END IF;
        END IF;
        v_vitals := v_in;
    END IF;

    UPDATE public.clinical_notes n
       SET vitals = v_vitals,
           chief_complaints = CASE WHEN p_patch ? 'chief_complaints' THEN p_patch -> 'chief_complaints' ELSE n.chief_complaints END,
           clinical_notes = CASE WHEN p_patch ? 'clinical_notes' THEN p_patch ->> 'clinical_notes' ELSE n.clinical_notes END,
           specialty_data = CASE WHEN p_patch ? 'specialty_data'
                                 THEN CASE WHEN jsonb_typeof(p_patch -> 'specialty_data') = 'object' THEN p_patch -> 'specialty_data' ELSE '{}'::jsonb END
                                 ELSE n.specialty_data END,
           investigations_advised = CASE WHEN p_patch ? 'investigations_advised'
                                         THEN ARRAY(SELECT jsonb_array_elements_text(p_patch -> 'investigations_advised'))
                                         ELSE n.investigations_advised END,
           advice = CASE WHEN p_patch ? 'advice' THEN ARRAY(SELECT jsonb_array_elements_text(p_patch -> 'advice')) ELSE n.advice END
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id
    RETURNING n.draft_version INTO v_new_version;

    v_specialty := CASE WHEN p_patch ? 'specialty' THEN p_patch ->> 'specialty' ELSE v_visit.specialty END;
    v_metadata := coalesce(v_visit.metadata, '{}'::jsonb);
    IF p_patch ? 'provenance' AND jsonb_typeof(p_patch -> 'provenance') = 'object' THEN
        v_metadata := v_metadata || (p_patch -> 'provenance');
    END IF;
    IF v_specialty IS DISTINCT FROM v_visit.specialty OR v_metadata IS DISTINCT FROM coalesce(v_visit.metadata, '{}'::jsonb) THEN
        UPDATE public.visits v
           SET specialty = v_specialty, metadata = v_metadata, updated_at = now()
         WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    END IF;

    IF p_patch ? 'follow_up' THEN
        IF jsonb_typeof(p_patch -> 'follow_up') = 'null' THEN
            DELETE FROM public.follow_ups f WHERE f.tenant_id = p_tenant_id AND f.visit_id = p_visit_id;
        ELSE
            INSERT INTO public.follow_ups (tenant_id, patient_id, visit_id, doctor_id, follow_up_date, notes, status)
            VALUES (p_tenant_id, v_visit.patient_id, p_visit_id, v_uid, v_fu_date, p_patch -> 'follow_up' ->> 'notes', 'scheduled')
            ON CONFLICT (tenant_id, visit_id) WHERE visit_id IS NOT NULL
            DO UPDATE SET follow_up_date = EXCLUDED.follow_up_date, notes = EXCLUDED.notes;
        END IF;
    END IF;

    -- A waiting visit moves to in_consultation as start_consultation does, when the caller may also move visits. A business refusal of
    -- the step (another day, not checkable: P0001) leaves the status as it was and never fails the save; its writes roll back with it.
    IF v_visit.status = 'waiting' AND public.has_permission(p_tenant_id, 'appointments:edit') THEN
        BEGIN
            PERFORM private.step_start_consultation(p_tenant_id, p_visit_id);
            v_started := true;
        EXCEPTION WHEN SQLSTATE 'P0001' THEN
            v_started := false;
        END;
    END IF;

    PERFORM private.log_command_audit(p_tenant_id, 'consultation.draft_save', 'visit', p_visit_id,
                             jsonb_build_object('fields_changed', to_jsonb(v_fields), 'draft_version', v_new_version,
                                                'conflict_overwrite', v_overwrite));

    v_result := jsonb_build_object('visit_id', p_visit_id, 'draft_version', v_new_version, 'started', v_started, 'replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

-- 4. S-3: public.record_vitals, then the revoke -----------------------------------------------------------------------------
CREATE FUNCTION public.record_vitals(p_tenant_id uuid, p_visit_id uuid, p_vitals jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_key text;
    v_el jsonb;
    v_num numeric;
    v_range jsonb;
    v_stored jsonb;
    v_sent jsonb := '{}'::jsonb;
    v_merged jsonb;
    v_role text;
    -- The measurement ranges of vitalsSchema (features/consultation/schema.ts), as private.save_consultation_draft_core (000116):
    -- [min, max, integer only]. bmi is any number (the command recomputes it from weight and height when both are known).
    v_ranges constant jsonb := '{"systolic": [50, 250, true], "diastolic": [30, 150, true], "pulse": [30, 220, true],
                                 "temperature": [90, 110, false], "spo2": [50, 100, true], "weight": [0.5, 300, false],
                                 "height": [20, 250, false], "respiratory_rate": [8, 60, true], "sugar": [10, 1000, false]}'::jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. The tenant is the session's ACTIVE clinic (another clinic reads as not found), then vitals:edit there.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'vitals:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- 3. Input: an object of vitalsSchema's keys (at most 4 kB); a caller-sent recorded_by is ignored (the recorder is the
    --    session user, ADR-0005 D1, SEC-02); a null leaves the stored value as it is (V2-08 08-06a A-1).
    IF p_visit_id IS NULL OR p_vitals IS NULL OR jsonb_typeof(p_vitals) <> 'object' OR octet_length(p_vitals::text) > 4096 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(p_vitals) e LOOP
        IF v_key IN ('systolic', 'diastolic', 'pulse', 'temperature', 'spo2', 'weight', 'height', 'respiratory_rate', 'bmi', 'sugar') THEN
            IF jsonb_typeof(v_el) NOT IN ('number', 'null') THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
            v_range := v_ranges -> v_key;
            IF jsonb_typeof(v_el) = 'number' AND v_range IS NOT NULL THEN
                v_num := (v_el #>> '{}')::numeric;
                IF v_num < (v_range ->> 0)::numeric OR v_num > (v_range ->> 1)::numeric
                   OR ((v_range ->> 2)::boolean AND v_num <> trunc(v_num)) THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            END IF;
        ELSIF v_key = 'sugar_type' THEN
            IF jsonb_typeof(v_el) NOT IN ('string', 'null')
               OR (jsonb_typeof(v_el) = 'string' AND (v_el #>> '{}') NOT IN ('random', 'fasting', 'pp')) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        ELSIF v_key = 'recorded_at' THEN
            IF jsonb_typeof(v_el) NOT IN ('string', 'null') OR char_length(v_el #>> '{}') > 64 THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        ELSIF v_key <> 'recorded_by' THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF v_key <> 'recorded_by' AND jsonb_typeof(v_el) <> 'null' THEN
            v_sent := v_sent || jsonb_build_object(v_key, v_el);
        END IF;
    END LOOP;
    -- Systolic above diastolic when both are sent (vitalsSchema's refine).
    IF jsonb_typeof(v_sent -> 'systolic') = 'number' AND jsonb_typeof(v_sent -> 'diastolic') = 'number'
       AND (v_sent ->> 'systolic')::numeric <= (v_sent ->> 'diastolic')::numeric THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 4. The visit, in this clinic only and not hidden from the caller (a restricted patient's visit reads as not found, as RLS
    --    did for the direct write); the notes row locked (two writers of one reading run one after the other).
    IF NOT EXISTS (SELECT 1 FROM public.visits v WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id)
       OR p_visit_id IN (SELECT authz.hidden_visit_ids()) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT n.vitals INTO v_stored
      FROM public.clinical_notes n
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- 5. Merge into the stored reading; BMI from the merged weight and height; recorded_at as sent or now; recorder the session.
    v_merged := (CASE WHEN jsonb_typeof(v_stored) = 'object' THEN v_stored ELSE '{}'::jsonb END) || v_sent;
    IF jsonb_typeof(v_merged -> 'weight') = 'number' AND jsonb_typeof(v_merged -> 'height') = 'number'
       AND (v_merged ->> 'weight')::numeric > 0 AND (v_merged ->> 'height')::numeric > 0 THEN
        v_merged := v_merged || jsonb_build_object('bmi',
            round((v_merged ->> 'weight')::numeric / (((v_merged ->> 'height')::numeric / 100) * ((v_merged ->> 'height')::numeric / 100)), 1));
    END IF;
    v_merged := v_merged || jsonb_build_object(
        'recorded_at', coalesce(v_sent ->> 'recorded_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
        'recorded_by', v_uid::text);

    -- The seal (clinical_notes_guard: a signed visit that is not reopened refuses CLINICAL_NOTES_VISIT_SIGNED), the version bump
    -- and the restricted-patient refusal stay with the table's triggers.
    UPDATE public.clinical_notes n SET vitals = v_merged
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'vitals.record', 'visit', p_visit_id, jsonb_build_object('fields_changed', jsonb_build_array('vitals')));

    RETURN jsonb_build_object('visit_id', p_visit_id, 'vitals', v_merged);
END;
$$;
REVOKE ALL ON FUNCTION public.record_vitals(uuid, uuid, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.record_vitals(uuid, uuid, jsonb) TO authenticated;
COMMENT ON FUNCTION public.record_vitals(uuid, uuid, jsonb) IS
    '000201 (V2-14, 09B S-3): records triage vitals on a visit of the caller''s active clinic (vitals:edit): vitalsSchema keys and ranges, the sent fields merged into the stored reading (a null keeps the stored value), BMI from the merged weight and height, recorded_at as sent or now, recorded_by the session user, one vitals.record audit row. Returns {visit_id, vitals}. The only writer of clinical_notes.vitals outside save_consultation_draft.';

-- Every request-path writer of clinical_notes.vitals is now a definer command (record_vitals, save_consultation_draft).
REVOKE UPDATE (vitals) ON public.clinical_notes FROM authenticated;

-- 5. S-11: queue token columns -----------------------------------------------------------------------------------------------
-- called_at / completed_at are stamped by start_consultation and complete_visit (with audit); priority is set by the check-in and
-- walk-in commands. No app path updates queue_tokens directly.
REVOKE UPDATE (priority, called_at, completed_at) ON public.queue_tokens FROM authenticated;

-- 6. SEC-14-019 (Medium; 14-PLAN D-9): DB-side session liveness in the sensitive commands ----------------------------------------
-- An access token outlives "sign out everywhere" by up to its expiry; the app asks session_is_live() for every SENSITIVE_ACTIONS
-- entry, but a direct PostgREST call with such a token reached these commands. Now:
--   a. private.assert_session_live() raises SESSION_REVOKED (42501) when a signed-in caller's JWT names no live auth.sessions row
--      (a call without a user is left to the command's own actor check, so its answer is unchanged);
--   b. private.recent_auth_ok asks session_is_live() at both levels (before: most-sensitive only), so every recent-auth command
--      (api keys, API v1 switch, webhooks, AI opt-in, owner/admin invites and resends, remove/suspend/reactivate/change role,
--      platform refund) refuses an ended session;
--   c. the D-9 commands with no recent-auth step PERFORM it first: staff (invite_staff, resend_invitation, revoke_invitation,
--      set_member_roles), export and deletion (request_tenant_export, tenant_export_download, cancel_clinic_deletion), privacy
--      settings (retention_settings_set, privacy_request_decide, patient_restriction_lift), billing owner action
--      (save_billing_profile), refund class (refund_payment, void_invoice, cancel_invoice). The hot front-desk commands (queue,
--      invoice create/items/payments) are not changed (D-9: no tax on hot commands);
--   d. the two RLS write paths (api_keys UPDATE = revoke, webhook_subscriptions DELETE) add AND public.session_is_live().
-- Every function below is the applied (latest) body; the only change is the line(s) marked 000201.
CREATE FUNCTION private.assert_session_live()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL AND NOT public.session_is_live() THEN
        RAISE EXCEPTION 'SESSION_REVOKED' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.assert_session_live() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.assert_session_live() IS
    '000201 (V2-14 D-9, SEC-14-019): raises SESSION_REVOKED (42501) when the signed-in caller''s JWT session is no longer live (ended by sign-out everywhere or expired). No user: nothing (the command''s own actor check answers). Called first by the sensitive definer commands; no API grant.';

CREATE OR REPLACE FUNCTION private.recent_auth_ok(p_level text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_claims jsonb := coalesce(auth.jwt(), '{}'::jsonb);
    v_now bigint := floor(extract(epoch FROM now()))::bigint;
    v_factor_at timestamptz;
    v_password numeric;
    v_totp numeric;
BEGIN
    IF v_uid IS NULL OR p_level IS NULL OR p_level NOT IN ('sensitive', 'most-sensitive') THEN
        RETURN false;
    END IF;
    -- 000201 (V2-14 D-9, SEC-14-019): an ended session fails recent authentication at both levels (before: most-sensitive only).
    IF NOT public.session_is_live() THEN
        RETURN false;
    END IF;

    SELECT max(f.created_at) INTO v_factor_at
      FROM auth.mfa_factors f
     WHERE f.user_id = v_uid AND f.factor_type = 'totp' AND f.status = 'verified';

    IF jsonb_typeof(v_claims -> 'amr') = 'array' THEN
        SELECT max((e ->> 'timestamp')::numeric) FILTER (WHERE e ->> 'method' = 'password'),
               max((e ->> 'timestamp')::numeric) FILTER (WHERE e ->> 'method' IN ('totp', 'mfa/totp'))
          INTO v_password, v_totp
          FROM jsonb_array_elements(v_claims -> 'amr') e
         WHERE jsonb_typeof(e) = 'object' AND jsonb_typeof(e -> 'timestamp') = 'number' AND jsonb_typeof(e -> 'method') = 'string';
    END IF;

    IF v_factor_at IS NOT NULL THEN
        RETURN coalesce(v_claims ->> 'aal', '') = 'aal2'
           AND v_totp IS NOT NULL AND v_now - v_totp BETWEEN -30 AND 600
           AND v_password IS NOT NULL AND v_password >= floor(extract(epoch FROM v_factor_at)) - 600;
    END IF;
    RETURN v_password IS NOT NULL AND v_now - v_password BETWEEN -30 AND 600;
END;
$function$;

CREATE OR REPLACE FUNCTION public.invite_staff(p_tenant uuid, p_email text, p_roles text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_caller_role TEXT;
    v_email TEXT := lower(btrim(p_email));
    v_roles TEXT[];
    v_existing public.invitations;
    v_row public.invitations;
    v_replaced TEXT[];
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;

    v_caller_role := private.invitation_inviter_role(p_tenant);
    IF p_tenant IS NULL OR v_caller_role IS NULL THEN
        RAISE EXCEPTION 'STAFF_INVITE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF p_roles IS NOT NULL AND 'owner' = ANY (p_roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    v_roles := private.roles_normalize(p_roles);
    IF NOT private.roles_valid(v_roles)
       OR v_email IS NULL OR char_length(v_email) > 254
       OR v_email !~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+\.[^@[:space:][:cntrl:]]+$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF 'admin' = ANY (v_roles) AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- 11-07b (D-11): an admin invitation grants the role when it is consumed: recent authentication first.
    IF 'admin' = ANY (v_roles) THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    IF EXISTS (
        SELECT 1
          FROM public.memberships m
          JOIN auth.users u ON u.id = m.user_id
         WHERE m.tenant_id = p_tenant
           AND m.status IN ('active', 'suspended')
           AND lower(btrim(u.email)) = v_email
    ) THEN
        RAISE EXCEPTION 'ALREADY_MEMBER' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_existing
      FROM public.invitations i
     WHERE i.tenant_id = p_tenant
       AND lower(i.invited_address) = v_email
       AND i.consumed_at IS NULL
       AND i.revoked_at IS NULL
       FOR UPDATE;

    IF FOUND THEN
        IF v_existing.expires_at > now() AND v_existing.roles = v_roles THEN
            RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                      'role', v_existing.role, 'roles', to_jsonb(v_existing.roles));
        END IF;
        IF v_existing.expires_at > now() THEN
            -- 05-12 (M-REINVITE): a pending invitation for ANOTHER role set is replaced, never silently kept. Revoking an
            -- owner/admin invitation is owner-only, as in revoke_invitation.
            IF v_existing.roles && ARRAY['owner', 'admin']::text[] AND v_caller_role <> 'owner' THEN
                RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
            END IF;
            v_replaced := v_existing.roles;
        END IF;
        -- An expired, or replaced, pending invitation is revoked first; a new one follows.
        UPDATE public.invitations
           SET revoked_at = now(), revoked_by = v_uid, token_hash = NULL
         WHERE id = v_existing.id;
        IF v_replaced IS NOT NULL THEN
            PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invite_revoked', v_existing.id,
                jsonb_build_object('role', v_existing.role, 'roles', to_jsonb(v_existing.roles), 'token_version', v_existing.token_version,
                                   'replaced_by_role', private.primary_role(v_roles), 'replaced_by_roles', to_jsonb(v_roles)));
        END IF;
    END IF;

    INSERT INTO public.invitations (tenant_id, role, roles, invited_address, token_hash, expires_at, created_by)
    VALUES (p_tenant, private.primary_role(v_roles), v_roles, v_email, NULL, now() + interval '72 hours', v_uid)
    ON CONFLICT (tenant_id, lower(invited_address)) WHERE consumed_at IS NULL AND revoked_at IS NULL DO NOTHING
    RETURNING * INTO v_row;

    IF v_row.id IS NULL THEN
        -- A concurrent invite for the same address won: return it (its STORED roles), enqueue nothing.
        SELECT * INTO v_existing
          FROM public.invitations i
         WHERE i.tenant_id = p_tenant
           AND lower(i.invited_address) = v_email
           AND i.consumed_at IS NULL
           AND i.revoked_at IS NULL;
        RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                  'role', v_existing.role, 'roles', to_jsonb(v_existing.roles));
    END IF;

    PERFORM private.invitation_enqueue_send(v_row.id, p_tenant, v_row.token_version);
    PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invited', v_row.id,
        jsonb_build_object('role', v_row.role, 'roles', to_jsonb(v_row.roles), 'token_version', v_row.token_version)
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('replaced_role', private.primary_role(v_replaced), 'replaced_roles', to_jsonb(v_replaced)) END);

    RETURN jsonb_build_object('id', v_row.id, 'expires_at', v_row.expires_at, 'deduped', false, 'role', v_row.role,
                              'roles', to_jsonb(v_row.roles))
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('replaced_role', private.primary_role(v_replaced), 'replaced_roles', to_jsonb(v_replaced)) END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resend_invitation(p_invitation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_row public.invitations;
    v_role TEXT;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    v_role := private.invitation_manager_role(p_invitation_id);
    SELECT * INTO v_row FROM public.invitations WHERE id = p_invitation_id;
    IF v_row.consumed_at IS NOT NULL OR v_row.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'INVITATION_NOT_PENDING' USING ERRCODE = 'P0001';
    END IF;
    -- 000201 (V2-14, SEC-14-021; AUTH §4.4): at most 3 resends per invitation (token_version starts at 1 and each resend raises
    -- it by one). After that the clinic revokes and invites again. The 20 per hour clinic budget (invite.tenant) still applies.
    IF v_row.token_version > 3 THEN
        RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = 'P0001';
    END IF;
    -- 11-07b (D-11): a resend re-issues an owner/admin invitation (a new link that grants the role): recent authentication first.
    IF v_row.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    UPDATE public.invitations
       SET token_version = token_version + 1,
           token_hash = NULL,
           expires_at = now() + interval '72 hours'
     WHERE id = v_row.id
    RETURNING * INTO v_row;

    PERFORM private.invitation_enqueue_send(v_row.id, v_row.tenant_id, v_row.token_version);
    PERFORM private.invitation_audit(v_row.tenant_id, auth.uid(), v_role, 'staff.invite_resent', v_row.id,
        jsonb_build_object('role', v_row.role, 'token_version', v_row.token_version));

    RETURN jsonb_build_object('id', v_row.id, 'expires_at', v_row.expires_at, 'token_version', v_row.token_version);
END;
$function$;

CREATE OR REPLACE FUNCTION public.revoke_invitation(p_invitation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_row public.invitations;
    v_role TEXT;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    v_role := private.invitation_manager_role(p_invitation_id);
    SELECT * INTO v_row FROM public.invitations WHERE id = p_invitation_id;
    IF v_row.consumed_at IS NOT NULL THEN
        RAISE EXCEPTION 'INVITATION_NOT_PENDING' USING ERRCODE = 'P0001';
    END IF;
    IF v_row.revoked_at IS NOT NULL THEN
        RETURN jsonb_build_object('id', v_row.id, 'revoked_at', v_row.revoked_at);
    END IF;

    UPDATE public.invitations
       SET revoked_at = now(), revoked_by = auth.uid(), token_hash = NULL
     WHERE id = v_row.id
    RETURNING * INTO v_row;

    PERFORM private.invitation_audit(v_row.tenant_id, auth.uid(), v_role, 'staff.invite_revoked', v_row.id,
        jsonb_build_object('role', v_row.role, 'token_version', v_row.token_version));

    RETURN jsonb_build_object('id', v_row.id, 'revoked_at', v_row.revoked_at);
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_member_roles(p_tenant_id uuid, p_membership_id uuid, p_roles text[], p_expected_roles text[], p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_caller public.memberships;
    v_replay jsonb;
    v_target public.memberships;
    v_roles text[];
    v_expected text[];
    v_added text[];
    v_removed text[];
    v_future integer := 0;
    v_result jsonb;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The tenant is the session's active, full clinic; any other value reads as "not found".
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_caller
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND OR NOT authz.roles_have_permission(v_caller.roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_membership_id IS NULL THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_roles IS NOT NULL AND 'owner' = ANY (p_roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    v_roles := private.roles_normalize(p_roles);
    v_expected := private.roles_normalize(p_expected_roles);
    IF NOT private.roles_valid(v_roles) OR NOT private.roles_valid(v_expected) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.set_member_roles',
                                      private.command_request_hash(jsonb_build_object(
                                          'membership', p_membership_id, 'roles', to_jsonb(v_roles), 'expected', to_jsonb(v_expected))));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- Per-clinic lock first (the same order in every member-set command), then the rows.
    PERFORM private.lock_member_set(p_tenant_id);
    -- The caller is re-read under the lock: a concurrent removal or demotion of the caller is waited for.
    SELECT * INTO v_caller
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND OR NOT authz.roles_have_permission(v_caller.roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_target FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF 'owner' = ANY (v_target.roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    IF v_target.roles IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION 'STALE_ROLES' USING ERRCODE = 'P0001';
    END IF;

    SELECT coalesce(array_agg(r ORDER BY private.role_rank(r)), ARRAY[]::text[]) INTO v_added
      FROM unnest(v_roles) AS r WHERE NOT (r = ANY (v_target.roles));
    SELECT coalesce(array_agg(r ORDER BY private.role_rank(r)), ARRAY[]::text[]) INTO v_removed
      FROM unnest(v_target.roles) AS r WHERE NOT (r = ANY (v_roles));

    IF cardinality(v_added) = 0 AND cardinality(v_removed) = 0 THEN
        RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
            'membership_id', v_target.id, 'user_id', v_target.user_id, 'roles', to_jsonb(v_target.roles), 'role', v_target.role,
            'added', '[]'::jsonb, 'removed', '[]'::jsonb, 'future_visits', 0, 'changed', false, 'replayed', false));
    END IF;

    IF 'admin' = ANY (v_removed) THEN
        -- The last admin cannot remove their own admin role (CLQ-19 ticket, PO D4).
        IF v_target.user_id = v_uid AND NOT EXISTS (
            SELECT 1 FROM public.memberships m
             WHERE m.tenant_id = p_tenant_id AND m.status = 'active' AND m.id <> v_target.id AND 'admin' = ANY (m.roles)) THEN
            RAISE EXCEPTION 'LAST_ADMIN' USING ERRCODE = 'P0001';
        END IF;
        -- The clinic is never left without an active owner or admin.
        IF NOT EXISTS (
            SELECT 1 FROM public.memberships m
             WHERE m.tenant_id = p_tenant_id AND m.status = 'active' AND m.id <> v_target.id
               AND m.roles && ARRAY['owner', 'admin']::text[]) THEN
            RAISE EXCEPTION 'LAST_ADMIN' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    UPDATE public.memberships m SET roles = v_roles WHERE m.id = v_target.id;

    -- D6: removing doctor leaves the member's open work in place; the answer counts it for the warning.
    IF 'doctor' = ANY (v_removed) THEN
        v_future := private.doctor_open_visits(p_tenant_id, v_target.user_id);
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_caller.role, 'staff.member.roles_changed', 'membership', v_target.id,
            jsonb_build_object('target_user_id', v_target.user_id, 'from_roles', to_jsonb(v_target.roles), 'to_roles', to_jsonb(v_roles),
                               'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed))
            || CASE WHEN cardinality(v_caller.roles) > 1 THEN jsonb_build_object('actor_roles', to_jsonb(v_caller.roles)) ELSE '{}'::jsonb END);

    v_result := jsonb_build_object(
        'membership_id', v_target.id, 'user_id', v_target.user_id, 'roles', to_jsonb(v_roles), 'role', private.primary_role(v_roles),
        'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed), 'future_visits', v_future, 'changed', true, 'replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_clinic_deletion()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid := authz.active_tenant_id();
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL OR v_tenant IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- Only during the cooling-off, and never once the clinic is in a purge batch.
    IF NOT EXISTS (SELECT 1 FROM public.tenant_deletion_requests d WHERE d.tenant_id = v_tenant AND d.purge_after > now())
       OR EXISTS (SELECT 1 FROM public.purge_batches b WHERE v_tenant = ANY (b.tenants) AND b.status IN ('dry_run', 'approved', 'running')) THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    DELETE FROM public.tenant_deletion_requests d WHERE d.tenant_id = v_tenant;
    -- The clinic stays locked (renew to continue); the purge horizon returns to the normal one from the expiry.
    UPDATE public.tenant_subscriptions s
       SET purge_at = coalesce(s.expired_at, now()) + make_interval(days => (SELECT ps.purge_after_days FROM public.platform_settings ps WHERE ps.id)),
           archive_at = coalesce(s.expired_at, now()) + make_interval(days => (SELECT ps.lock_window_days FROM public.platform_settings ps WHERE ps.id)),
           version = s.version + 1, updated_at = now()
     WHERE s.tenant_id = v_tenant AND s.status = 'expired';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.deletion_withdrawn', 'tenant', v_tenant, '{}'::jsonb);
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_tenant_export()
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_status text;
    v_id uuid;
    v_projected bigint;
    v_used bigint;
    v_quota bigint;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    v_tenant := authz.active_tenant_id();
    IF v_uid IS NULL OR v_tenant IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = v_tenant;
    IF v_status IS NULL OR v_status NOT IN ('trialing', 'active', 'past_due', 'expired', 'archived') THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM 1 FROM public.tenants t WHERE t.id = v_tenant FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.tenant_exports e WHERE e.tenant_id = v_tenant AND e.status IN ('queued', 'running')) THEN
        RAISE 'EXPORT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    -- D-8: the clinic's files (compressed little further) plus a row estimate, against 70 % of the quota.
    SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) INTO v_projected FROM storage.objects o
     WHERE o.bucket_id <> 'tenant-exports'
       AND (o.name LIKE v_tenant::text || '/%' OR o.name LIKE 'tenants/' || v_tenant::text || '/%');
    v_projected := v_projected + 50 * 1024 * 1024;
    SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) INTO v_used FROM storage.objects o;
    SELECT s.storage_quota_bytes INTO v_quota FROM public.platform_settings s WHERE s.id;
    IF v_used + v_projected > (coalesce(v_quota, 1073741824) * 7) / 10 THEN
        RAISE 'EXPORT_TOO_LARGE' USING ERRCODE = 'P0001';
    END IF;

    -- 13C-06a (adv M5): one bundle per clinic at a time in the shared bucket: earlier ready exports expire now.
    PERFORM private.export_retire(e.id) FROM public.tenant_exports e WHERE e.tenant_id = v_tenant AND e.status = 'ready';
    INSERT INTO public.tenant_exports (tenant_id, requested_by, trigger) VALUES (v_tenant, v_uid, 'owner') RETURNING id INTO v_id;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.export_requested', 'tenant_export', v_id, '{}'::jsonb);
    PERFORM ops.enqueue_job('tenant.export', NULL, jsonb_build_object('export_id', v_id), 'tenant.export:' || v_id || ':0', now(), 5);
    RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tenant_export_download(p_export uuid, p_part text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_row public.tenant_exports;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    SELECT * INTO v_row FROM public.tenant_exports e WHERE e.id = p_export;
    -- Only the active owner of the export's clinic, acting in that clinic; anyone else learns nothing (not found).
    IF NOT FOUND OR v_uid IS NULL OR v_row.tenant_id IS DISTINCT FROM authz.active_tenant_id() OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_row.tenant_id AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'EXPORT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_row.status <> 'ready' OR v_row.expires_at <= now() THEN
        RAISE 'EXPORT_NOT_READY' USING ERRCODE = 'P0001';
    END IF;
    IF p_part IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_row.parts) p WHERE p ->> 'name' = p_part) THEN
        RAISE 'EXPORT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_row.tenant_id, v_uid, 'owner', 'tenant.export_downloaded', 'tenant_export', v_row.id,
            jsonb_build_object('part', p_part));
    RETURN v_row.tenant_id::text || '/' || v_row.id::text || '/' || p_part;
END;
$function$;

CREATE OR REPLACE FUNCTION public.retention_settings_set(p_tenant_id uuid, p_clinical_years integer, p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_before integer := private.clinical_years(p_tenant_id);
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF p_clinical_years IS NULL OR p_clinical_years NOT BETWEEN 3 AND 10 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.retention_settings_set',
                                      private.command_request_hash(jsonb_build_object('years', p_clinical_years)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;
    INSERT INTO public.tenant_retention_settings AS s (tenant_id, clinical_years, updated_by, updated_at)
    VALUES (p_tenant_id, p_clinical_years, v_uid, now())
    ON CONFLICT (tenant_id) DO UPDATE SET clinical_years = excluded.clinical_years, updated_by = excluded.updated_by,
                                          updated_at = excluded.updated_at;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, private.privacy_actor_role(p_tenant_id, v_uid), 'privacy.retention.updated', 'clinic', p_tenant_id,
            jsonb_build_object('before', v_before, 'after', p_clinical_years));
    RETURN private.command_complete(p_tenant_id, p_client_request_id,
                                    jsonb_build_object('clinical_years', p_clinical_years, 'replayed', false));
END;
$function$;

CREATE OR REPLACE FUNCTION public.privacy_request_decide(p_tenant_id uuid, p_request_id uuid, p_decision text, p_reason text, p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_req public.privacy_requests;
    v_reason text := NULLIF(btrim(p_reason), '');
    v_status text;
    v_cooloff timestamptz;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF p_request_id IS NULL OR p_decision IS NULL OR p_decision NOT IN ('restrict', 'erase', 'reject', 'fulfil')
       OR v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.privacy_request_decide',
                                      private.command_request_hash(jsonb_build_object('request', p_request_id,
                                                                                      'decision', p_decision, 'reason', v_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT * INTO v_req FROM public.privacy_requests r WHERE r.id = p_request_id AND r.tenant_id = p_tenant_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_req.status <> 'received' THEN
        RAISE EXCEPTION 'REQUEST_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF (v_req.kind = 'erasure' AND p_decision = 'fulfil') OR (v_req.kind <> 'erasure' AND p_decision IN ('restrict', 'erase')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF p_decision = 'reject' THEN
        v_status := 'rejected';
    ELSIF p_decision = 'erase' THEN
        v_status := 'scheduled';
        -- D-2: a solo owner who is also the requester gets a 24-hour cool-off (no second person to check the decision).
        v_cooloff := CASE WHEN v_req.requested_by = v_uid THEN now() + INTERVAL '24 hours' ELSE now() END;
    ELSE
        v_status := 'executed';
    END IF;

    IF p_decision IN ('restrict', 'erase') THEN
        PERFORM private.restrict_patient(p_tenant_id, v_req.patient_id, v_req.id, v_reason, v_uid);
    END IF;

    UPDATE public.privacy_requests r
       SET status = v_status, decision = p_decision, decision_reason = v_reason, decided_by = v_uid, decided_at = now(),
           cooloff_until = v_cooloff,
           executed_at = CASE WHEN v_status = 'executed' THEN now() END
     WHERE r.id = v_req.id;

    IF p_decision = 'erase' THEN
        PERFORM ops.enqueue_job('privacy.execute', p_tenant_id, jsonb_build_object('request_id', v_req.id),
                                'privacy-execute:' || v_req.id::text, v_cooloff, 5);
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, private.privacy_actor_role(p_tenant_id, v_uid), 'privacy.request.decided', 'privacy_request', v_req.id,
            jsonb_build_object('kind', v_req.kind, 'decision', p_decision, 'patient_id', v_req.patient_id,
                               'cooloff_until', v_cooloff));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'request_id', v_req.id, 'status', v_status, 'decision', p_decision,
        'cooloff_until', CASE WHEN v_cooloff IS NULL THEN NULL
                              ELSE to_char(v_cooloff AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END,
        'replayed', false));
END;
$function$;

CREATE OR REPLACE FUNCTION public.patient_restriction_lift(p_tenant_id uuid, p_patient_id uuid, p_reason text, p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_reason text := NULLIF(btrim(p_reason), '');
    v_n integer;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF p_patient_id IS NULL OR v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.patient_restriction_lift',
                                      private.command_request_hash(jsonb_build_object('patient', p_patient_id, 'reason', v_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;
    PERFORM 1 FROM public.patients p WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- An erasure (scheduled or executed) or an anonymised identity is not lifted: withdraw the scheduled request instead.
    IF EXISTS (SELECT 1 FROM public.patients p WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id
                  AND (p.erased_at IS NOT NULL OR p.anonymised_at IS NOT NULL OR p.status = 'erased'))
       OR EXISTS (SELECT 1 FROM public.privacy_requests r WHERE r.tenant_id = p_tenant_id AND r.patient_id = p_patient_id
                     AND r.status = 'scheduled') THEN
        RAISE EXCEPTION 'PATIENT_ERASED' USING ERRCODE = 'P0001';
    END IF;

    PERFORM set_config('clinicos.privacy', 'on', true);
    v_n := CASE WHEN EXISTS (SELECT 1 FROM private.restricted_patients x WHERE x.tenant_id = p_tenant_id AND x.patient_id = p_patient_id) THEN 1 ELSE 0 END;
    WITH d AS (
        DELETE FROM private.restricted_patients x WHERE x.tenant_id = p_tenant_id AND x.patient_id = p_patient_id RETURNING x.prior_status
    )
    UPDATE public.patients p SET status = coalesce((SELECT d.prior_status FROM d), 'active')
     WHERE p.tenant_id = p_tenant_id AND p.id = p_patient_id AND p.status = 'restricted' AND EXISTS (SELECT 1 FROM d);
    PERFORM set_config('clinicos.privacy', 'off', true);
    IF v_n = 0 THEN
        RAISE EXCEPTION 'PATIENT_NOT_RESTRICTED' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, private.privacy_actor_role(p_tenant_id, v_uid), 'privacy.restriction.lifted', 'patient', p_patient_id,
            jsonb_build_object('reason_length', char_length(v_reason)));

    RETURN private.command_complete(p_tenant_id, p_client_request_id,
                                    jsonb_build_object('patient_id', p_patient_id, 'restricted', false, 'replayed', false));
END;
$function$;

CREATE OR REPLACE FUNCTION public.save_billing_profile(p_tenant_id uuid, p_legal_name text, p_gstin text, p_state_code text, p_address text, p_billing_email text, p_whatsapp_billing_opt_in boolean, p_plans_branches boolean, p_expected_version integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_row public.billing_profiles;
    v_name text := NULLIF(btrim(p_legal_name), '');
    v_gstin text := NULLIF(upper(btrim(p_gstin)), '');
    v_state text := NULLIF(btrim(p_state_code), '');
    v_address text := NULLIF(btrim(p_address), '');
    v_email text := NULLIF(lower(btrim(p_billing_email)), '');
    v_existed boolean;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.billing_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active' AND m.role IN ('owner', 'admin');
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 2 AND 200
       OR NOT billing_internal.gst_state_code_valid(v_state)
       OR (v_gstin IS NOT NULL AND (NOT billing_internal.gstin_valid(v_gstin) OR substr(v_gstin, 1, 2) <> v_state))
       OR (v_address IS NOT NULL AND char_length(v_address) > 500)
       OR (v_email IS NOT NULL AND (char_length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_row FROM public.billing_profiles b WHERE b.tenant_id = p_tenant_id FOR UPDATE;
    v_existed := FOUND;
    IF p_expected_version IS NOT NULL AND (NOT v_existed OR v_row.version <> p_expected_version) THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;

    IF v_existed THEN
        UPDATE public.billing_profiles b
           SET legal_name = v_name, gstin = v_gstin, state_code = v_state, address = v_address, billing_email = v_email,
               whatsapp_billing_opt_in = coalesce(p_whatsapp_billing_opt_in, false),
               plans_branches = coalesce(p_plans_branches, false), version = b.version + 1, updated_at = now()
         WHERE b.tenant_id = p_tenant_id
        RETURNING * INTO v_row;
    ELSE
        INSERT INTO public.billing_profiles (tenant_id, legal_name, gstin, state_code, address, billing_email,
                                             whatsapp_billing_opt_in, plans_branches)
        VALUES (p_tenant_id, v_name, v_gstin, v_state, v_address, v_email, coalesce(p_whatsapp_billing_opt_in, false),
                coalesce(p_plans_branches, false))
        RETURNING * INTO v_row;
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'billing.profile_saved', 'billing_profile', p_tenant_id,
            jsonb_build_object('created', NOT v_existed, 'has_gstin', v_gstin IS NOT NULL, 'state_code', v_state,
                               'plans_branches', v_row.plans_branches, 'version', v_row.version));
    PERFORM private.clinic_bump(ARRAY[p_tenant_id], 'settings');

    RETURN jsonb_build_object('tenant_id', p_tenant_id, 'version', v_row.version, 'created', NOT v_existed);
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_invoice(p_tenant_id uuid, p_invoice_id uuid, p_reason text, p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_replay jsonb;
    v_inv public.invoices;
    v_bal record;
    v_result jsonb;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then billing:collect there (D-5: cancelling a bill with nothing collected is a desk action).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim; a replay returns the stored result whatever the version.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.cancel_invoice',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'reason', p_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock, version, not closed.
    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- 5. D-3: only a bill with nothing collected net is cancelled; money held is refunded or the bill voided.
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF v_bal.net_paid > 0 THEN
        RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.invoices i SET status = 'cancelled', updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.cancel', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'reason', p_reason,
                                                         'old_status', v_inv.status, 'new_status', 'cancelled',
                                                         'total_amount', v_inv.total_amount));
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

CREATE OR REPLACE FUNCTION public.refund_payment(p_tenant_id uuid, p_invoice_id uuid, p_amount numeric, p_method text, p_reason text, p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_replay jsonb;
    v_inv public.invoices;
    v_bal record;
    v_held numeric;
    v_new_status text;
    v_refund_id uuid;
    v_result jsonb;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- D-5: money leaving the clinic is billing:refund (owner, admin); doctors never refund (O12).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:refund') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount >= 100000000 THEN
        RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.refund_payment',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'amount', p_amount,
                                                                                      'method', p_method, 'reason', p_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- T-10-02: money out never above money in, read under the invoice lock (a parallel refund waits for it).
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF p_amount > v_bal.net_paid THEN
        RAISE EXCEPTION 'REFUND_EXCEEDS_PAID' USING ERRCODE = 'P0001';
    END IF;
    -- 10-06 (L-2): and never above what this method collected net on the bill (cash goes back as cash), under the same lock.
    SELECT h.held INTO v_held FROM private.invoice_method_held(p_tenant_id, p_invoice_id) h WHERE h.method = p_method;
    IF p_amount > coalesce(v_held, 0) THEN
        RAISE EXCEPTION 'REFUND_METHOD_EXCEEDS_COLLECTED' USING ERRCODE = 'P0001';
    END IF;

    v_refund_id := private.step_record_refund(p_tenant_id, p_invoice_id, p_amount, p_method, p_reason, 'refund', p_client_request_id);
    -- D-2: a paid bill whose balance reappears is issued again (and can be collected up to its balance).
    v_new_status := CASE WHEN v_inv.status = 'paid' AND v_bal.net_paid - p_amount < v_inv.total_amount THEN 'issued' ELSE v_inv.status END;
    UPDATE public.invoices i SET status = v_new_status, updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.refund', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'refund_id', v_refund_id, 'amount', p_amount,
                                                         'payment_method', p_method, 'reason', p_reason,
                                                         'old_status', v_inv.status, 'new_status', v_new_status));
    v_result := v_result || jsonb_build_object('refund_id', v_refund_id, 'refund_amount', p_amount);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

CREATE OR REPLACE FUNCTION public.void_invoice(p_tenant_id uuid, p_invoice_id uuid, p_reason text, p_method text, p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_replay jsonb;
    v_inv public.invoices;
    v_bal record;
    v_refund_id uuid;
    v_first_refund_id uuid;
    v_refund numeric := 0;
    v_left numeric;
    v_part numeric;
    v_methods text[] := ARRAY[]::text[];
    v_held record;
    v_result jsonb;
BEGIN
    -- 000201 (V2-14 D-9, SEC-14-019): a token whose session was ended (sign out everywhere) is refused first.
    PERFORM private.assert_session_live();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:refund') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 10-06 (L-2): p_method is ignored (each method's money goes back by that method); a given value is still one of the methods.
    IF p_method IS NOT NULL AND p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.void_invoice',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'reason', p_reason, 'method', p_method)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- D-3: everything still held is refunded (a partly refunded bill refunds only the rest), read under the lock. 10-06 (L-2): one row per method that
    -- still holds money, by that method, together exactly the bill's net paid.
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF v_bal.net_paid > 0 THEN
        v_left := v_bal.net_paid;
        FOR v_held IN SELECT h.method, h.held FROM private.invoice_method_held(p_tenant_id, p_invoice_id) h WHERE h.held > 0 LOOP
            EXIT WHEN v_left <= 0;
            v_part := least(v_held.held, v_left);
            -- invoice_refunds is unique on (tenant, command_id): the first row carries the request id (a one-method void is as before), each further
            -- row an id derived from the request id and its method (deterministic: one row per command and method).
            v_refund_id := private.step_record_refund(p_tenant_id, p_invoice_id, v_part, v_held.method, p_reason, 'void',
                                                      CASE WHEN v_first_refund_id IS NULL THEN p_client_request_id
                                                           ELSE md5(p_client_request_id::text || ':void:' || v_held.method)::uuid END);
            v_first_refund_id := coalesce(v_first_refund_id, v_refund_id);
            v_methods := v_methods || v_held.method;
            v_refund := v_refund + v_part;
            v_left := v_left - v_part;
        END LOOP;
    END IF;

    UPDATE public.invoices i SET status = 'void', updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.void', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'refund_id', v_first_refund_id, 'amount', v_refund,
                                                         'payment_method', CASE WHEN v_first_refund_id IS NULL THEN NULL ELSE array_to_string(v_methods, ',') END,
                                                         'reason', p_reason, 'old_status', v_inv.status, 'new_status', 'void'));
    v_result := v_result || jsonb_build_object('refund_id', v_first_refund_id, 'refund_amount', v_refund);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;


ALTER POLICY api_keys_update ON public.api_keys
    USING ((tenant_id IN (SELECT authz.tenant_ids_with('clinic:manage'::text) AS tenant_ids_with)) AND public.session_is_live())
    WITH CHECK ((tenant_id IN (SELECT authz.tenant_ids_with('clinic:manage'::text) AS tenant_ids_with)) AND public.session_is_live());
ALTER POLICY webhook_subscriptions_delete ON public.webhook_subscriptions
    USING ((tenant_id IN (SELECT authz.tenant_ids_with('clinic:manage'::text) AS tenant_ids_with)) AND public.session_is_live());

-- 7. SEC-14-B2-01 (Low; routed from lane B2): billing_internal.apply_provider_state filled a NULL plan_price_id from the snapshot's
-- provider plan id with no plan-kind check, so a provider sync could put a clinic on an add-on (AI) price, an AI purchase path
-- (PO-21). The fallback lookup is now restricted to plans.kind = 'base'. Applied (latest) body; only the lines marked 000201 change.
CREATE OR REPLACE FUNCTION billing_internal.apply_provider_state(p_tenant uuid, p_snapshot jsonb, p_event_id text, p_now timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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

    -- 000201 (V2-14, SEC-14-B2-01; PO-21): the fallback price is a BASE plan's only. A provider subscription on an add-on plan
    -- (an AI product) never becomes the clinic's subscription price; the price stays as it was (NULL) and nothing else changes.
    v_price := coalesce(v_sub.plan_price_id,
        (SELECT pp.id FROM public.plan_prices pp
           JOIN public.plans pl ON pl.id = pp.plan_id
          WHERE pp.provider = 'razorpay' AND pp.provider_plan_id = (p_snapshot ->> 'plan_id') AND pl.kind = 'base'));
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
$function$;

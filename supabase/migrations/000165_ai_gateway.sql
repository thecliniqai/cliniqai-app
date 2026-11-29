-- Migration: 000165_ai_gateway.sql
-- V2-12B 12B-01 (AI-04 database part; AI_STRATEGY §4.1 steps 5 and 11, §4.6, §4.7; 05b hand-offs AI I-2 and the reservation cleanup;
-- 12B-PLAN D-7, D-11). Expand-only: one nullable column, new tables, new functions, two replaced function bodies (signatures and grants kept).
--
-- 1. `ai_quota_reservations.visit_id` (D-7, 05b AI I-2): `ai_reserve` (same signature as 000092; it already took the visit for the gate) now
--    stores the visit the reservation was made for. A reservation of one visit cannot be recorded for another (`ai_record_call`,
--    AI_RESERVATION_VISIT_MISMATCH), and the `ai_calls` row takes its visit from the reservation, never from the caller.
-- 2. `public.ai_calls` (AI §4.7): one metadata row per provider call that held a reservation. No text column of any kind (no prompt, no output,
--    no error message): ids, model/prompt version, token and latency numbers, a closed status and error class, the PII-block flag, the count of
--    dropped (fabricated) items, a cost estimate and the acceptance mode. RLS: SELECT for the OWNER of the active clinic only; no DML grant for
--    any API role. Written only by `ai_record_call`; `accepted` is set by `save_consultation_draft` (000166).
-- 3. `public.ai_record_call(...)` SECURITY DEFINER: the caller's own reservation (created_by = auth.uid(), the active clinic, consultations:edit
--    there, private.ai_reservation_tenant) for the same visit and feature. Status `ok` commits it exactly as `ai_commit` does (usage row lock first,
--    then the reservation, expiry at clock_timestamp(); AI_RESERVATION_EXPIRED raises and nothing is written, so the gateway records the call again as
--    `expired`); any other status releases it. Then the row is inserted (provider `vertex` and region `asia-south1` fixed here, not caller input).
--    Returns {call_id, committed}. One transaction: a unit is never counted without its row, nor a row without its unit.
-- 4. `ops.ai_usage_platform_monthly(period, feature, model, calls, tokens, cost_paise)` (AI §4.7 platform aggregate, no tenant or user id) and
--    `ops.ai_housekeeping()` (D-11): deletes reservations expired for more than a minute (they stopped counting at expires_at, AI §4.6) and rolls
--    `ai_calls` rows older than 90 days into the aggregate, deleting them in the same statement. Idempotent; pg_cron `ai-housekeeping` every
--    10 minutes; `ops.ensure_schedules` (000042, 000162) knows the eleventh schedule.
-- 5. `ops.ai_weekly` (V2-13c hand-off; AI §4.7 weekly ops view): calls, acceptance and edit counts, fabrication drops, PII blocks, p95 latency
--    and cost by clinic and IST week. ops schema, no API grant.
-- 6. `public.readiness_probe` (body of 000043) also answers `ai_scribe_on`: whether the platform kill switch has `ai.scribe` on (/api/ready
--    reports AI as disabled | configured | killed with no provider call).
-- Every new or replaced definer function: search_path '', explicit REVOKE/GRANT. Synthetic data only in tests.

-- 1. reservation tied to the visit ----------------------------------------------------------------------------------------------------------------
ALTER TABLE public.ai_quota_reservations ADD COLUMN visit_id uuid;
ALTER TABLE public.ai_quota_reservations
    ADD CONSTRAINT ai_quota_reservations_tenant_visit_fkey FOREIGN KEY (tenant_id, visit_id)
    REFERENCES public.visits (tenant_id, id) ON DELETE CASCADE;
CREATE INDEX idx_ai_quota_reservations_visit ON public.ai_quota_reservations (tenant_id, visit_id);
COMMENT ON COLUMN public.ai_quota_reservations.visit_id IS
    '12B-01 (D-7, 05b AI I-2): the visit ai_reserve gated; ai_record_call refuses another visit. NULL only for reservations made before 000165.';

CREATE OR REPLACE FUNCTION public.ai_reserve(p_feature text, p_visit_id uuid, p_timeout_s integer)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_gate record;
    v_units bigint;
    v_live bigint;
    v_timeout integer := greatest(10, least(300, coalesce(p_timeout_s, 60)));
    v_id uuid;
BEGIN
    SELECT g.* INTO v_gate FROM private.ai_gate(p_feature, p_visit_id) g;
    -- over_quota is decided again under the row lock below (a read without the lock may be stale either way).
    IF v_gate.r_code NOT IN ('ok', 'over_quota') THEN
        RAISE EXCEPTION USING MESSAGE = 'AI_' || upper(v_gate.r_code), ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.ai_usage_monthly (tenant_id, period, feature, units)
    VALUES (v_gate.r_tenant, v_gate.r_period, p_feature, 0)
    ON CONFLICT (tenant_id, period, feature) DO NOTHING;
    SELECT u.units INTO v_units
      FROM public.ai_usage_monthly u
     WHERE u.tenant_id = v_gate.r_tenant AND u.period = v_gate.r_period AND u.feature = p_feature
       FOR UPDATE;
    SELECT count(*) INTO v_live
      FROM public.ai_quota_reservations r
     WHERE r.tenant_id = v_gate.r_tenant AND r.feature = p_feature AND r.period = v_gate.r_period
       AND r.expires_at > now();
    IF v_units + v_live >= v_gate.r_limit THEN
        RAISE EXCEPTION 'AI_OVER_QUOTA' USING ERRCODE = 'P0001';
    END IF;

    -- 05-12 (IND L-6): the reservation belongs to the caller; 000165 (D-7): and to the gated visit.
    INSERT INTO public.ai_quota_reservations (tenant_id, feature, period, expires_at, created_by, visit_id)
    VALUES (v_gate.r_tenant, p_feature, v_gate.r_period, now() + make_interval(secs => v_timeout + 30), (SELECT auth.uid()), p_visit_id)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$;
COMMENT ON FUNCTION public.ai_reserve(text, uuid, integer) IS
    'AI-03 (05-10c, 05-12, 000165): the gate, then a quota reservation for the caller and the visit under the usage row lock; raises AI_<CODE> otherwise. Expires at now() + clamp(timeout, 10, 300) s + 30 s.';

-- 2. ai_calls ---------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.ai_calls (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    visit_id uuid,
    feature varchar(64) NOT NULL CHECK (feature ~ '^ai\.[a-z0-9_.]{1,60}$'),
    provider varchar(16) NOT NULL CHECK (provider IN ('vertex')),
    model varchar(64) NOT NULL CHECK (model ~ '^[a-z0-9][a-z0-9.@_-]{0,63}$'),
    region varchar(32) NOT NULL CHECK (region IN ('asia-south1')),
    prompt_version varchar(32) NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,31}$'),
    input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens BETWEEN 0 AND 10000000),
    output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens BETWEEN 0 AND 10000000),
    latency_ms integer NOT NULL DEFAULT 0 CHECK (latency_ms BETWEEN 0 AND 3600000),
    status varchar(16) NOT NULL
        CHECK (status IN ('ok', 'invalid_output', 'provider_error', 'timeout', 'pii_blocked', 'discarded', 'expired')),
    error_class varchar(32) CHECK (error_class IS NULL OR error_class ~ '^[a-z][a-z0-9_]{0,31}$'),
    pii_blocked boolean NOT NULL DEFAULT false,
    fabrication_drops integer NOT NULL DEFAULT 0 CHECK (fabrication_drops BETWEEN 0 AND 1000),
    cost_estimate_paise integer NOT NULL DEFAULT 0 CHECK (cost_estimate_paise BETWEEN 0 AND 100000000),
    accepted varchar(8) NOT NULL DEFAULT 'none' CHECK (accepted IN ('none', 'partial', 'all', 'edited')),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ai_calls_tenant_visit_fkey FOREIGN KEY (tenant_id, visit_id)
        REFERENCES public.visits (tenant_id, id) ON DELETE SET NULL (visit_id),
    CONSTRAINT ai_calls_status_pii CHECK (pii_blocked = (status = 'pii_blocked')),
    CONSTRAINT ai_calls_accept_needs_ok CHECK (accepted = 'none' OR status = 'ok')
);
CREATE INDEX idx_ai_calls_tenant_created ON public.ai_calls (tenant_id, created_at DESC);
CREATE INDEX idx_ai_calls_created ON public.ai_calls (created_at);
CREATE INDEX idx_ai_calls_user ON public.ai_calls (user_id);
CREATE INDEX idx_ai_calls_tenant_visit ON public.ai_calls (tenant_id, visit_id);
COMMENT ON TABLE public.ai_calls IS
    'AI-04 (AI §4.7, 12B-01): metadata of each provider call; no prompt, output or message text. SELECT: owner of the active clinic. Written by ai_record_call only; accepted by save_consultation_draft (000166). Detail rows live 90 days (ops.ai_housekeeping rolls them into ops.ai_usage_platform_monthly).';

ALTER TABLE public.ai_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_calls FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.ai_calls TO authenticated;
GRANT SELECT ON TABLE public.ai_calls TO service_role;
CREATE POLICY ai_calls_owner_select ON public.ai_calls
  FOR SELECT TO authenticated
  USING (
    tenant_id = (SELECT authz.active_tenant_id())
    AND EXISTS (
      SELECT 1 FROM public.memberships m
       WHERE m.tenant_id = ai_calls.tenant_id AND m.user_id = (SELECT auth.uid()) AND m.status = 'active' AND m.role = 'owner'
    )
  );

-- 3. ai_record_call -----------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.ai_record_call(
    p_reservation uuid,
    p_visit_id uuid,
    p_feature text,
    p_model text,
    p_prompt_version text,
    p_status text,
    p_error_class text,
    p_input_tokens integer,
    p_output_tokens integer,
    p_latency_ms integer,
    p_fabrication_drops integer,
    p_cost_estimate_paise integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_row public.ai_quota_reservations;
    v_id uuid;
BEGIN
    -- The caller holds consultations:edit in the active clinic (raises AI_FORBIDDEN otherwise); no system path: a call has a user.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'AI_FORBIDDEN' USING ERRCODE = 'P0001';
    END IF;
    v_tenant := private.ai_reservation_tenant();
    IF p_reservation IS NULL OR p_visit_id IS NULL
       OR p_status IS NULL OR p_status NOT IN ('ok', 'invalid_output', 'provider_error', 'timeout', 'pii_blocked', 'discarded', 'expired')
       OR p_model IS NULL OR p_model !~ '^[a-z0-9][a-z0-9.@_-]{0,63}$'
       OR p_prompt_version IS NULL OR p_prompt_version !~ '^[a-z0-9][a-z0-9._-]{0,31}$'
       OR (p_error_class IS NOT NULL AND p_error_class !~ '^[a-z][a-z0-9_]{0,31}$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The caller's own reservation in the active clinic, read without a lock first only to learn which usage row it meters.
    SELECT * INTO v_row
      FROM public.ai_quota_reservations r
     WHERE r.id = p_reservation AND r.tenant_id = v_tenant AND r.created_by = v_uid;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_RESERVATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- D-7: the reservation was made for this visit and this feature.
    IF v_row.visit_id IS DISTINCT FROM p_visit_id OR v_row.feature IS DISTINCT FROM p_feature THEN
        RAISE EXCEPTION 'AI_RESERVATION_VISIT_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    -- The usage row lock first (000094 N-1: the lock ai_reserve holds while it counts live reservations), then the reservation itself.
    INSERT INTO public.ai_usage_monthly (tenant_id, period, feature, units)
    VALUES (v_row.tenant_id, v_row.period, v_row.feature, 0)
    ON CONFLICT (tenant_id, period, feature) DO NOTHING;
    PERFORM 1 FROM public.ai_usage_monthly u
      WHERE u.tenant_id = v_row.tenant_id AND u.period = v_row.period AND u.feature = v_row.feature
        FOR UPDATE;
    SELECT * INTO v_row FROM public.ai_quota_reservations r WHERE r.id = v_row.id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_RESERVATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    IF p_status = 'ok' THEN
        -- 000094: expiry at the wall clock, under the lock. A late draft is discarded by the gateway (05b hand-off).
        IF v_row.expires_at <= clock_timestamp() THEN
            RAISE EXCEPTION 'AI_RESERVATION_EXPIRED' USING ERRCODE = 'P0001';
        END IF;
        UPDATE public.ai_usage_monthly u
           SET units = u.units + 1, updated_at = now()
         WHERE u.tenant_id = v_row.tenant_id AND u.period = v_row.period AND u.feature = v_row.feature;
    END IF;
    DELETE FROM public.ai_quota_reservations r WHERE r.id = v_row.id;

    INSERT INTO public.ai_calls (tenant_id, user_id, visit_id, feature, provider, model, region, prompt_version, input_tokens, output_tokens,
                                 latency_ms, status, error_class, pii_blocked, fabrication_drops, cost_estimate_paise)
    VALUES (v_row.tenant_id, v_uid, v_row.visit_id, v_row.feature, 'vertex', p_model, 'asia-south1', p_prompt_version,
            greatest(0, least(10000000, coalesce(p_input_tokens, 0))),
            greatest(0, least(10000000, coalesce(p_output_tokens, 0))),
            greatest(0, least(3600000, coalesce(p_latency_ms, 0))),
            p_status, p_error_class, p_status = 'pii_blocked',
            greatest(0, least(1000, coalesce(p_fabrication_drops, 0))),
            greatest(0, least(100000000, coalesce(p_cost_estimate_paise, 0))))
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('call_id', v_id, 'committed', p_status = 'ok');
END;
$$;
REVOKE EXECUTE ON FUNCTION public.ai_record_call(uuid, uuid, text, text, text, text, text, integer, integer, integer, integer, integer)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ai_record_call(uuid, uuid, text, text, text, text, text, integer, integer, integer, integer, integer)
    TO authenticated;
COMMENT ON FUNCTION public.ai_record_call(uuid, uuid, text, text, text, text, text, integer, integer, integer, integer, integer) IS
    'AI-04 (12B-01, AI §4.1 step 11): ends the caller''s own reservation for this visit and feature (ok: commits one unit, expiry at clock_timestamp(), AI_RESERVATION_EXPIRED; otherwise releases) and writes its metadata-only ai_calls row in the same transaction. Returns {call_id, committed}.';

-- 4. platform aggregate and housekeeping --------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.ai_usage_platform_monthly (
    period text NOT NULL CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
    feature text NOT NULL CHECK (feature ~ '^ai\.[a-z0-9_.]{1,60}$'),
    model text NOT NULL,
    calls bigint NOT NULL DEFAULT 0 CHECK (calls >= 0),
    tokens bigint NOT NULL DEFAULT 0 CHECK (tokens >= 0),
    cost_paise bigint NOT NULL DEFAULT 0 CHECK (cost_paise >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (period, feature, model)
);
COMMENT ON TABLE ops.ai_usage_platform_monthly IS
    'AI §4.7 (12B-01): platform-wide AI usage per IST month, feature and model, with no tenant or user id; filled by ops.ai_housekeeping from ai_calls rows older than 90 days.';
ALTER TABLE ops.ai_usage_platform_monthly ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops.ai_usage_platform_monthly FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION ops.ai_housekeeping()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_reservations integer;
    v_rolled integer;
BEGIN
    -- One pass at a time (pg_cron and a manual call cannot interleave).
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ops.ai_housekeeping'));

    -- Expired reservations stopped counting at expires_at (AI §4.6); a minute's margin keeps a commit racing its expiry deterministic.
    DELETE FROM public.ai_quota_reservations r WHERE r.expires_at < now() - INTERVAL '1 minute';
    GET DIAGNOSTICS v_reservations = ROW_COUNT;

    -- ai_calls detail rows live 90 days, then only the platform aggregate keeps them (no tenant or user id).
    WITH gone AS (
        DELETE FROM public.ai_calls c WHERE c.created_at < now() - INTERVAL '90 days'
        RETURNING c.created_at, c.feature, c.model, c.input_tokens, c.output_tokens, c.cost_estimate_paise
    ), agg AS (
        SELECT to_char(g.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS period, g.feature::text AS feature, g.model::text AS model,
               count(*) AS calls, sum(g.input_tokens + g.output_tokens) AS tokens, sum(g.cost_estimate_paise) AS cost_paise
          FROM gone g
         GROUP BY 1, 2, 3
    ), ins AS (
        INSERT INTO ops.ai_usage_platform_monthly AS p (period, feature, model, calls, tokens, cost_paise)
        SELECT a.period, a.feature, a.model, a.calls, a.tokens, a.cost_paise FROM agg a
        ON CONFLICT (period, feature, model) DO UPDATE
            SET calls = p.calls + excluded.calls, tokens = p.tokens + excluded.tokens,
                cost_paise = p.cost_paise + excluded.cost_paise, updated_at = now()
        RETURNING 1
    )
    SELECT coalesce((SELECT sum(a.calls) FROM agg a), 0)::integer INTO v_rolled;

    RETURN jsonb_build_object('reservations_expired', v_reservations, 'calls_rolled_up', v_rolled);
END;
$$;
REVOKE ALL ON FUNCTION ops.ai_housekeeping() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.ai_housekeeping() IS
    '12B-01 (D-11; 05b hand-off "reservation cleanup job"): deletes AI quota reservations expired over a minute ago and rolls ai_calls rows older than 90 days into ops.ai_usage_platform_monthly (deleted in the same statement). Idempotent. pg_cron ai-housekeeping, every 10 minutes.';

SELECT cron.schedule('ai-housekeeping', '*/10 * * * *', 'select ops.ai_housekeeping()');

-- ops.ensure_schedules (000042, 000162): the eleventh schedule.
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

    -- The schedules of migrations 000033, 000035, 000039, 000040, 000162 and 000165, verbatim (name-keyed: cron.schedule with an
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
              ('ai-housekeeping', '*/10 * * * *', 'select ops.ai_housekeeping()')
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
    'V2-04 04-07c (M-RESTORE), 12B-01: idempotently (re-)creates the eleven pg_cron schedules of the migrations (reminder-scan since 000162, ai-housekeeping since 000165), e.g. after a '
    'restore (cron.job is not in the dump). A newly created jobs-kick stays inactive unless p_activate_kick; '
    'ensure_schedules(true) activates it after the pending-jobs review. Returns the names expected/created/updated/'
    'inactive/activated. postgres only (SQL editor, restore runbook §8).';
REVOKE ALL ON FUNCTION ops.ensure_schedules(BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

-- 5. weekly ops view ------------------------------------------------------------------------------------------------------------------------------------
CREATE VIEW ops.ai_weekly WITH (security_invoker = true) AS
SELECT c.tenant_id,
       date_trunc('week', c.created_at AT TIME ZONE 'Asia/Kolkata')::date AS week,
       c.feature,
       count(*) AS calls,
       count(*) FILTER (WHERE c.status = 'ok') AS ok_calls,
       count(*) FILTER (WHERE c.accepted IN ('partial', 'all', 'edited')) AS accepted_calls,
       count(*) FILTER (WHERE c.accepted = 'edited') AS edited_calls,
       sum(c.fabrication_drops) AS fabrication_drops,
       count(*) FILTER (WHERE c.pii_blocked) AS pii_blocks,
       percentile_disc(0.95) WITHIN GROUP (ORDER BY c.latency_ms) AS p95_latency_ms,
       sum(c.cost_estimate_paise) AS cost_paise
  FROM public.ai_calls c
 GROUP BY 1, 2, 3;
COMMENT ON VIEW ops.ai_weekly IS
    'AI §4.7 weekly ops view (12B-01; V2-13c hand-off to the admin portal): calls, acceptance, edits, fabrication drops, PII blocks, p95 latency and cost by clinic and IST week. No API grant.';
REVOKE ALL ON ops.ai_weekly FROM PUBLIC, anon, authenticated, service_role;

-- 6. readiness: the AI kill switch ----------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.readiness_probe(p_expected_migration TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_since TIMESTAMPTZ := now() - INTERVAL '24 hours';
    v_due TIMESTAMPTZ := now() - INTERVAL '15 minutes';
    v_job_due TIMESTAMPTZ := now() - INTERVAL '5 minutes';
BEGIN
    RETURN jsonb_build_object(
        'db', true,
        -- Only an exact six-digit version is looked up (primary key); anything else answers null.
        'schema_current', CASE
            WHEN p_expected_migration IS NULL OR p_expected_migration !~ '^[0-9]{6}$' THEN NULL
            ELSE EXISTS (
                SELECT 1 FROM supabase_migrations.schema_migrations m WHERE m.version = p_expected_migration
            )
        END,
        -- Each flag is one EXISTS over an index: idx_comm_queue_dispatch / idx_webhook_queue_status_retry for the
        -- backlog, idx_comm_queue_failed_updated / idx_webhook_queue_failed_updated for recent failures.
        'messages_backlog', EXISTS (
            SELECT 1 FROM public.communication_queue q
            WHERE q.status IN ('pending', 'processing') AND q.next_retry_at < v_due
        ),
        'messages_failed_24h', EXISTS (
            SELECT 1 FROM public.communication_queue q
            WHERE q.status IN ('failed', 'dead_letter') AND q.updated_at >= v_since
        ),
        'webhooks_backlog', EXISTS (
            SELECT 1 FROM public.webhook_delivery_queue w
            WHERE w.status = 'pending' AND w.next_retry_at < v_due
        ),
        'webhooks_failed_24h', EXISTS (
            SELECT 1 FROM public.webhook_delivery_queue w
            WHERE w.status = 'failed' AND w.updated_at >= v_since
        ),
        -- 04-04 (R-41): jobs_pending_run_at, jobs_status_finished_at, secrets_name_idx + job_runner_runs_started_at,
        -- alerts_open_severity.
        'jobs_backlog', EXISTS (
            SELECT 1 FROM ops.jobs j WHERE j.status = 'pending' AND j.run_at < v_job_due
        ),
        'jobs_dead_24h', EXISTS (
            SELECT 1 FROM ops.jobs j WHERE j.status = 'dead' AND j.finished_at >= v_since
        ),
        -- 04-07b (review A L-5): only scheduler-triggered passes keep the runner fresh.
        'runner_stale', EXISTS (SELECT 1 FROM vault.secrets v WHERE v.name = 'jobs_runner_url')
            AND NOT EXISTS (
                SELECT 1 FROM ops.job_runner_runs r
                WHERE r.started_at > v_job_due AND r.ok AND r.source = 'pg_cron'
            ),
        'alerts_critical_open', EXISTS (
            SELECT 1 FROM ops.alerts a WHERE a.status = 'open' AND a.severity = 'critical'
        ),
        -- 12B-01: the platform kill switch of the scribe (single row; absent or not true = off).
        'ai_scribe_on', coalesce((SELECT (ps.ai_features -> 'ai.scribe') = 'true'::jsonb FROM public.platform_settings ps WHERE ps.id), false)
    );
END;
$$;
COMMENT ON FUNCTION public.readiness_probe(TEXT) IS
    'V2-03 03-01/03-13c, V2-04 04-04/04-07b, 12B-01: readiness booleans for /api/ready (no counts, no version; each flag an '
    'indexed EXISTS; runner_stale counts pg_cron passes only; ai_scribe_on = the platform kill switch of ai.scribe). anon only.';
REVOKE ALL ON FUNCTION public.readiness_probe(TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.readiness_probe(TEXT) TO anon;

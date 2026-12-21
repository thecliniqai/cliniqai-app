-- Migration: 000211_jobs_long_lane.sql
-- Fix (staging finding 2026-12-19): the long system jobs were never claimed.
--
-- Cause: the runner starts a job only if its handler bound plus margins fits the pass budget, and claims only the kinds
-- that can fit (lib/jobs/internal/runner.ts `jobCostMs`, 04-07b). The one pass `jobs-kick` starts has a 25 s budget
-- (pg_net waits 30 s, R-17). billing.tick (bound 30 s), billing.housekeeping, billing.reconcile, billing.notify,
-- tenant.lifecycle and tenant.export (50 s) never fit, so no pass ever claimed them: on staging they stayed pending from
-- 2026-12-08 (queue_oldest_due open), and trial/grace tidy-up, notices, reconcile, archive/purge and exports never ran.
--
-- 1. A second runner lane. `ops.kick_job_runner(p_lane DEFAULT 'standard')` replaces `ops.kick_job_runner()` (same
--    Vault secrets, URL and secret checks, R-49 token): 'standard' sends exactly what 000034 sent (`{"source":"pg_cron"}`,
--    pg_net waits 30 s); 'long' sends `{"source":"pg_cron","lane":"long"}` and pg_net waits 120 s. Any other lane is
--    refused (22023). The existing `jobs-kick` command (`select ops.kick_job_runner()`) resolves to the standard lane
--    unchanged. A new schedule `jobs-kick-long` (every minute) kicks the long lane; it is created inactive when
--    `jobs-kick` is inactive (a restored project whose pending jobs are still under review, runbook backup-restore §8).
--    The route (app/api/jobs/run) runs the long lane with its own budget (90 s) over the kinds that do not fit 25 s
--    (lib/jobs/internal/run-config.ts); a deployment without the lane refuses the body (400) and claims nothing.
-- 2. ops.ensure_schedules (000190 body) knows `jobs-kick-long` and treats it like `jobs-kick`: re-created inactive on a
--    restore unless p_activate_kick, activated by ensure_schedules(true).
-- 3. Superseded periodic jobs. The five tenant-less periodic kinds (billing.tick, billing.housekeeping,
--    billing.reconcile, billing.notify, tenant.lifecycle) carry an empty payload and act on the clock at run time
--    (p_now = now()), never on their slot: a newer job of the same kind does all an older pending one would. So
--    `ops.supersede_periodic_jobs(kind, keep)` cancels (status 'cancelled', last_error 'superseded'; never deleted)
--    the pending jobs of that kind created before `keep`, skipping rows another runner holds; `ops.enqueue_billing_job`
--    and `ops.enqueue_billing_housekeeping` call it after each enqueue, so a runner outage leaves at most one pending
--    job per kind instead of one per slot.
-- 4. The backlog: `ops.supersede_periodic_backlog()` keeps the newest pending or running job of each periodic kind and
--    supersedes the rest; this migration runs it once (staging: the billing.tick, billing.housekeeping and daily slots
--    queued since 2026-12-08 become 'cancelled' 'superseded'; one remains per kind, and the long lane runs it). A
--    `running` job is kept only while it can still run (live lease, or attempts left after the lease expires), else the
--    newest pending job is kept, so the reaper can never dead-letter the only job of a kind.
--    A pending "Run lifecycle now" job (platform.run_lifecycle_now) is superseded like any other tenant.lifecycle job: the
--    newer job does the same run; its platform audit row keeps the cancelled job's id. postgres only; the runbook (jobs.md §6)
--    keeps it for later outages.
--
-- Grants: every function here is executable by no API role (postgres, pg_cron and definer callers only).

-- 1. The kick, per lane -------------------------------------------------------------------------------------------------------
DROP FUNCTION ops.kick_job_runner();

CREATE FUNCTION ops.kick_job_runner(p_lane TEXT DEFAULT 'standard')
RETURNS BIGINT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_url TEXT;
    v_secret TEXT;
    v_ts BIGINT;
    v_token TEXT;
    v_body JSONB;
    v_timeout INTEGER;
BEGIN
    -- 000211: the lane selects the body and how long pg_net waits (lib/jobs/internal/run-config.ts SCHEDULED_LANES).
    IF p_lane = 'standard' THEN
        v_body := jsonb_build_object('source', 'pg_cron');
        v_timeout := 30000;
    ELSIF p_lane = 'long' THEN
        v_body := jsonb_build_object('source', 'pg_cron', 'lane', 'long');
        v_timeout := 120000;
    ELSE
        RAISE EXCEPTION 'jobs_runner_lane_refused' USING ERRCODE = '22023';
    END IF;

    SELECT s.decrypted_secret INTO v_url
      FROM vault.decrypted_secrets s
     WHERE s.name = 'jobs_runner_url'
     ORDER BY s.created_at DESC
     LIMIT 1;
    SELECT s.decrypted_secret INTO v_secret
      FROM vault.decrypted_secrets s
     WHERE s.name = 'jobs_runner_secret'
     ORDER BY s.created_at DESC
     LIMIT 1;

    -- Not configured (local stacks, CI): no request.
    IF v_url IS NULL OR v_secret IS NULL OR btrim(v_url) = '' OR btrim(v_secret) = '' THEN
        RETURN NULL;
    END IF;

    -- https anywhere; plain http only to a loopback or Docker-host name. No userinfo, no IPv6 literal, no whitespace.
    IF NOT (
        v_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[!-~]*)?$'
        OR v_url ~ '^http://(127\.0\.0\.1|localhost|host\.docker\.internal)(:[0-9]{1,5})?(/[!-~]*)?$'
    ) THEN
        RAISE EXCEPTION 'jobs_runner_url_refused' USING ERRCODE = '22023';
    END IF;
    IF v_secret !~ '^[!-~]+$' OR char_length(v_secret) NOT BETWEEN 32 AND 512 THEN
        RAISE EXCEPTION 'jobs_runner_secret_refused' USING ERRCODE = '22023';
    END IF;

    -- R-49: a token derived from the secret, never the secret. clock_timestamp(): the wall clock when the request is
    -- built (the cron transaction is short; pg_net sends right after it commits).
    v_ts := floor(extract(epoch FROM clock_timestamp()))::BIGINT;
    v_token := 'v1.' || v_ts::TEXT || '.'
        || encode(extensions.hmac('jobs-run|v1|' || v_ts::TEXT, v_secret, 'sha256'), 'hex');

    RETURN net.http_post(
        url := v_url,
        body := v_body,
        params := '{}'::jsonb,
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_token),
        timeout_milliseconds := v_timeout
    );
END;
$$;

COMMENT ON FUNCTION ops.kick_job_runner(TEXT) IS
    'V2-04 04-02 (R-17, R-49), lanes 000211: POSTs to the Vault-held jobs_runner_url with the bearer '
    'v1.<unix_ts>.<hex hmac_sha256(jobs_runner_secret, ''jobs-run|v1|'' || unix_ts)>; the secret itself never leaves the '
    'database. Lane standard (default): {"source":"pg_cron"}, pg_net waits 30 s; lane long: '
    '{"source":"pg_cron","lane":"long"}, pg_net waits 120 s; any other lane raises 22023. Returns the pg_net request id, '
    'or NULL without a request when either secret is missing. Refuses a non-https URL (loopback/Docker host excepted) '
    'and a malformed secret. pg_cron only; no API role.';

REVOKE ALL ON FUNCTION ops.kick_job_runner(TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- The long lane's schedule: inactive when jobs-kick is (a restored project under review), else active.
DO $$
DECLARE
    v_kick_active BOOLEAN;
    v_id BIGINT;
BEGIN
    SELECT j.active INTO v_kick_active FROM cron.job j WHERE j.jobname = 'jobs-kick' AND j.username = current_user;
    v_id := cron.schedule('jobs-kick-long', '* * * * *', $c$select ops.kick_job_runner('long')$c$);
    IF v_kick_active IS DISTINCT FROM true THEN
        PERFORM cron.alter_job(v_id, active => false);
    END IF;
END;
$$;

-- 2. ops.ensure_schedules (000190 body) plus jobs-kick-long ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.ensure_schedules(p_activate_kick boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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

    -- The schedules of migrations 000033, 000035, 000039, 000040, 000162, 000176, 000177, 000179, 000181, 000182, 000190
    -- and 000211, verbatim (name-keyed: cron.schedule with an existing name updates that row instead of adding one).
    FOR r IN
        SELECT s.name, s.schedule, s.command
          FROM (VALUES
              ('jobs-kick', '* * * * *', 'select ops.kick_job_runner()'),
              -- 000211: the long runner lane (billing and tenant lifecycle jobs, tenant export).
              ('jobs-kick-long', '* * * * *', $c$select ops.kick_job_runner('long')$c$),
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
              ('storage-delete', '*/10 * * * *', 'select ops.enqueue_storage_delete()'),
              -- V2-13b 13B-02/13B-03 (000181, 000182): the billing jobs.
              ('billing-housekeeping', '7 * * * *', 'select ops.enqueue_billing_housekeeping()'),
              ('billing-tick', '*/15 * * * *', $c$select ops.enqueue_billing_job('billing.tick', interval '15 minutes')$c$),
              ('billing-reconcile', '30 21 * * *', $c$select ops.enqueue_billing_job('billing.reconcile', interval '1 day')$c$),
              ('billing-notify', '30 3 * * *', $c$select ops.enqueue_billing_job('billing.notify', interval '1 day')$c$),
              -- V2-13c 13C-04 (000190): the daily data lifecycle (archive, purge of approved batches, certificates) at 02:30 IST.
              ('tenant-lifecycle', '0 21 * * *', $c$select ops.enqueue_billing_job('tenant.lifecycle', interval '1 day')$c$)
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
            -- Never start sending on a restored project before its pending jobs were reviewed (runbook §8); 000211: both
            -- runner lanes.
            IF r.name IN ('jobs-kick', 'jobs-kick-long') AND NOT p_activate_kick THEN
                PERFORM cron.alter_job(v_id, active => false);
                v_inactive := v_inactive || r.name;
            END IF;
        ELSE
            IF v_job.schedule IS DISTINCT FROM r.schedule OR v_job.command IS DISTINCT FROM r.command THEN
                PERFORM cron.schedule(r.name, r.schedule, r.command);
                v_updated := v_updated || r.name;
            END IF;
            IF r.name IN ('jobs-kick', 'jobs-kick-long') AND p_activate_kick AND NOT v_job.active THEN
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
$function$;

COMMENT ON FUNCTION ops.ensure_schedules(BOOLEAN) IS
    'V2-04 04-07c (M-RESTORE) .. 000211: idempotently (re-)creates the pg_cron schedules of the migrations, e.g. after a '
    'restore; the two runner kicks (jobs-kick, jobs-kick-long) are created inactive unless p_activate_kick, and '
    'ensure_schedules(true) activates them after the pending-jobs review. Returns the names expected/created/updated/'
    'inactive/activated. postgres only.';
REVOKE ALL ON FUNCTION ops.ensure_schedules(BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

-- 3. Superseded periodic jobs --------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.supersede_periodic_jobs(p_kind TEXT, p_keep UUID)
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_created TIMESTAMPTZ;
    v_n INTEGER;
BEGIN
    -- Only the tenant-less periodic kinds whose handlers act on the clock at run time (empty payload, p_now = now()).
    IF p_kind IS NULL OR NOT (p_kind = ANY (ARRAY['billing.tick', 'billing.housekeeping', 'billing.reconcile',
                                                  'billing.notify', 'tenant.lifecycle'])) THEN
        RAISE EXCEPTION 'periodic_kind_refused' USING ERRCODE = '22023';
    END IF;

    SELECT j.created_at INTO v_created
      FROM ops.jobs j
     WHERE j.id = p_keep AND j.kind = p_kind AND j.tenant_id IS NULL
       AND j.status IN ('pending', 'running', 'done');
    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    -- Older pending jobs of the kind only; a running one (or one a runner is claiming right now) is left alone.
    WITH older AS (
        SELECT x.id
          FROM ops.jobs x
         WHERE x.kind = p_kind
           AND x.tenant_id IS NULL
           AND x.status = 'pending'
           AND x.id <> p_keep
           AND x.created_at < v_created
         FOR UPDATE SKIP LOCKED
    ), done AS (
        UPDATE ops.jobs j
           SET status = 'cancelled',
               last_error = 'superseded',
               finished_at = now(),
               updated_at = now()
          FROM older o
         WHERE j.id = o.id
        RETURNING 1
    )
    SELECT count(*)::INTEGER INTO v_n FROM done;
    RETURN v_n;
END;
$$;

COMMENT ON FUNCTION ops.supersede_periodic_jobs(TEXT, UUID) IS
    '000211: cancels (last_error superseded, never deletes) the pending tenant-less jobs of a periodic kind (billing.tick, '
    'billing.housekeeping, billing.reconcile, billing.notify, tenant.lifecycle) created before p_keep, which does the same '
    'work at its own run time; rows another runner holds are skipped. Returns how many. 0 when p_keep is not a pending, '
    'running or done job of that kind. Called by the periodic enqueue functions. postgres only.';
REVOKE ALL ON FUNCTION ops.supersede_periodic_jobs(TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;

-- The enqueue functions (000182, 000181 bodies) supersede the older pending slots of their kind.
CREATE OR REPLACE FUNCTION ops.enqueue_billing_job(p_kind text, p_slot interval)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    v_id := ops.enqueue_job(
        p_kind, NULL, '{}'::jsonb,
        p_kind || ':' || to_char(date_bin(p_slot, now(), timestamptz '2000-01-01 00:00+00') AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MI'),
        now(), 3
    );
    PERFORM ops.supersede_periodic_jobs(p_kind, v_id);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION ops.enqueue_billing_job(text, interval) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_billing_job(text, interval) IS
    '13B-03: enqueues a tenant-less periodic job (billing.tick | billing.reconcile | billing.notify | tenant.lifecycle) once per slot (dedupe <kind>:<slot start UTC>); 000211: the older pending slots of the kind are superseded. pg_cron only.';

CREATE OR REPLACE FUNCTION ops.enqueue_billing_housekeeping()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    v_id := ops.enqueue_job(
        'billing.housekeeping', NULL, '{}'::jsonb,
        'billing-housekeeping:' || to_char(date_trunc('hour', now()) AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24'),
        now(), 3
    );
    PERFORM ops.supersede_periodic_jobs('billing.housekeeping', v_id);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION ops.enqueue_billing_housekeeping() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_billing_housekeeping() IS
    '13B-02: enqueues the billing.housekeeping job of the current hour (dedupe billing-housekeeping:<YYYYMMDDTHH UTC>, no tenant); 000211: the older pending hours are superseded. pg_cron billing-housekeeping, hourly. postgres only.';

-- 4. The backlog ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.supersede_periodic_backlog()
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    r RECORD;
    v_out JSONB := '{}'::jsonb;
BEGIN
    -- Per periodic kind: the newest live tenant-less job stays (pending, or running while it can still run: lease live,
    -- or attempts left so a claim takes it again); older pending ones are superseded. A running job with an expired
    -- lease and no attempts left is the reaper's (dead) and is never the one kept.
    FOR r IN
        SELECT DISTINCT ON (j.kind) j.kind, j.id
          FROM ops.jobs j
         WHERE j.tenant_id IS NULL
           AND (j.status = 'pending'
                OR (j.status = 'running' AND (j.locked_until >= now() OR j.attempts < j.max_attempts)))
           AND j.kind = ANY (ARRAY['billing.tick', 'billing.housekeeping', 'billing.reconcile', 'billing.notify',
                                   'tenant.lifecycle'])
         ORDER BY j.kind, j.created_at DESC, j.id DESC
    LOOP
        v_out := v_out || jsonb_build_object(r.kind, ops.supersede_periodic_jobs(r.kind, r.id));
    END LOOP;
    RETURN v_out;
END;
$$;

COMMENT ON FUNCTION ops.supersede_periodic_backlog() IS
    '000211: after a runner outage, keeps the newest pending or running job of each periodic kind and supersedes the older '
    'pending ones (ops.supersede_periodic_jobs). Returns {kind: superseded count}. postgres only (SQL editor, runbook jobs.md §6).';
REVOKE ALL ON FUNCTION ops.supersede_periodic_backlog() FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
    v_out JSONB;
BEGIN
    v_out := ops.supersede_periodic_backlog();
    RAISE NOTICE '000211 superseded periodic backlog: %', v_out;
END;
$$;

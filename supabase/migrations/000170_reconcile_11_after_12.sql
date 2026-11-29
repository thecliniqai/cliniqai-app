-- Migration: 000170_reconcile_11_after_12.sql
-- V2-11 merge with feature/v2 (V2-12A, V2-12B): migration ordering reconcile (11-NOTES E-63, E-64).
--
-- On a fresh reset V2-11's 000150-000154 run BEFORE V2-12A/12B's 000160-000169. The overlap check (every function,
-- trigger, policy, table, grant and closed list created or replaced by both a 00015x and a 00016x migration) found ONE
-- object both sides replace: ops.cleanup(). 000154 added the auth-events retention (ops.auth_events and
-- ops.auth_events_overflow, 180 days); 000160 and then 000164 replaced the body from the 000122 version without it, so after
-- 000169 the auth events were never purged (FT-07 size budget). This migration re-creates ops.cleanup() from the latest
-- body (000164: rate-limit buckets 1 d, idempotency keys 24 h, expired previous webhook secrets) plus the 000154 block.
-- Same signature, volatility, SECURITY DEFINER, search_path and ACL (CREATE OR REPLACE keeps the grants: postgres only).
-- Expand only; no data change.

CREATE OR REPLACE FUNCTION ops.cleanup()
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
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

    v_out := v_out || jsonb_build_object('error_events', ops.purge_error_events(INTERVAL '180 days'));

    DELETE FROM ops.rum_daily d WHERE d.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_daily', v_n);

    DELETE FROM ops.rum_overflow o WHERE o.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_overflow', v_n);

    -- V2-11 11-04 (D-10, FT-07): auth events and their overflow counter, 180 days (000154; restored after 000160/000164).
    DELETE FROM ops.auth_events e WHERE e.at < now() - INTERVAL '180 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('auth_events', v_n);

    DELETE FROM ops.auth_events_overflow o WHERE o.day < (now() AT TIME ZONE 'utc')::date - 180;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('auth_events_overflow', v_n);

    DELETE FROM private.rate_limit_buckets b WHERE b.window_start < now() - INTERVAL '1 day';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rate_limit_buckets', v_n);

    DELETE FROM private.idempotency_keys k WHERE k.created_at < now() - INTERVAL '24 hours';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('idempotency_keys', v_n);

    -- V2-12A 12A-06a L-5: a rotated-out webhook secret is kept only while it is valid (the claim stops returning it at expiry).
    UPDATE public.webhook_subscriptions s
       SET previous_signing_secret = NULL, previous_secret_expires_at = NULL
     WHERE s.previous_secret_expires_at IS NOT NULL AND s.previous_secret_expires_at <= now();
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('webhook_previous_secrets', v_n);

    RETURN v_out;
END;
$$;
COMMENT ON FUNCTION ops.cleanup() IS
    'V2-04 04-06 (R-2, V2-03 R-27), V2-09e 09E-02, V2-11 11-04, V2-12A 12A-02 + 12A-06a (reconciled in 000170): deletes ops rows past their '
    'retention (jobs done/cancelled 7 d, dead 30 d; runner runs 14 d; inbound events 30 d; resolved alerts 180 d; heartbeats 90 d; quota '
    'snapshots and backup runs 400 d; error events 180 d; real-user timing rows rum_daily and rum_overflow 90 d; auth events and their '
    'overflow 180 d; rate-limit buckets 1 d; idempotency keys 24 h), clears expired previous webhook signing secrets, and returns the '
    'counts. Keeps the newest heartbeat, snapshot, ok runner run and backup run per environment. pg_cron daily; postgres only.';

-- Migration: 000160_rate_limits_idempotency.sql
-- V2-12A 12A-02 (P1-26, ADR-010; plan decisions D-13, D-14): one shared Postgres rate limiter for every public or abusable surface, and an
-- idempotency store for the API v1 writes (12A-05).
--
-- 1. private.rate_limit_policies(): the closed policy list (bucket -> window seconds, limit, scope). A caller names a policy only; the window and
--    the limit come from this list, so no caller can create a bucket or pick its own limit. Scopes:
--      user     the key is auth.uid() (derived here; the caller passes none), so a member can only spend their own budget;
--      tenant   the key is the caller's active, full clinic (authz.full_tenant_ids()), derived here as well;
--      ip       the key is the client address the server read from the platform header (passed by the caller; anon allowed);
--      internal API v1 (`api.key`, `api.tenant`): only the definer API functions (12A-05) call them, through private.rate_limit_hit_key.
-- 2. private.rate_limit_buckets(bucket, key_hash, window_start, count): fixed windows aligned to the epoch; one atomic
--    INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 RETURNING per hit (two app instances can never both read the same count). The key is
--    stored only as sha256(bucket || LF || key): no address or user id in clear.
-- 3. public.rate_limit_hit(p_policy, p_key DEFAULT NULL) -> (allowed, remaining, reset_at): SECURITY DEFINER, EXECUTE anon + authenticated; and
--    private.rate_limit_hit_key(p_policy, p_key) (no API grant) for other definer functions; public.session_status_check(p_tenant)
--    (authenticated) = the session.status hit and public.my_tenant_access in one call, for /api/session-status.
-- 4. private.idempotency_keys(principal, key, request_hash, response, status, created_at) with private.idempotency_claim / idempotency_complete
--    (no API grant; the API RPCs of 12A-05 call them in their own transaction): same key + same hash = the stored answer, same key + another hash =
--    IDEMPOTENCY_MISMATCH, kept 24 h.
-- 5. ops.cleanup() (body of 000122 unchanged) also purges buckets older than 1 day and idempotency keys older than 24 h.
-- Per-migration checklist: two new private tables (RLS on, no grant to any API role), seven new functions, ops.cleanup replaced with the same
-- signature (ACL kept by CREATE OR REPLACE). No change to any existing table, policy or data. Expand-only.

-- 1. The closed policy list ------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.rate_limit_policies()
RETURNS TABLE (bucket text, window_s integer, max_hits integer, scope text)
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT v.bucket, v.window_s, v.max_hits, v.scope
      FROM (VALUES
          -- API v1 (12A-05, D-14): per key and per clinic.
          ('api.key',            60,  120, 'internal'),
          ('api.tenant',         60,  600, 'internal'),
          -- AI (12B, D-14): per user and per clinic.
          ('ai.user',            60,   10, 'user'),
          ('ai.tenant',          60,   60, 'tenant'),
          -- Staff typeaheads (D-14: patient/medicine/terminology search per user 120); one bucket per surface.
          ('search.patients',    60,  120, 'user'),
          ('search.medicines',   60,  120, 'user'),
          ('search.terminology', 60,  120, 'user'),
          -- Public token routes /r, /reschedule, /reports (pages and their API routes share one bucket per address).
          ('public.token_ip',    60,   30, 'ip'),
          -- Invitation sends (invite and resend) per clinic: 20 per hour.
          ('invite.tenant',    3600,   20, 'tenant'),
          -- The installed app's session-status poll and the command palette, per user.
          ('session.status',     60,   60, 'user'),
          ('palette.user',       60,   60, 'user')
      ) AS v(bucket, window_s, max_hits, scope)
$$;
REVOKE ALL ON FUNCTION private.rate_limit_policies() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.rate_limit_policies() IS
    'V2-12A 12A-02 (D-14): the closed rate-limit policy list: bucket, fixed window (s), hits allowed per window, key scope (user = auth.uid(), '
    'tenant = the active full clinic, ip = caller-supplied client address, internal = definer API functions only). lib/rate-limit/policies.ts '
    'mirrors it (tests/rate-limit/policies-db.spec.ts compares the two).';

CREATE FUNCTION private.rate_limit_key_hash(p_bucket text, p_key text)
RETURNS bytea
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT pg_catalog.sha256(pg_catalog.convert_to(p_bucket || E'\n' || p_key, 'UTF8'))
$$;
REVOKE ALL ON FUNCTION private.rate_limit_key_hash(text, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.rate_limit_key_hash(text, text) IS
    'V2-12A 12A-02: the stored form of a rate-limit key, sha256(bucket || LF || key); the key itself is never stored.';

-- 2. The buckets ----------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE private.rate_limit_buckets (
    bucket text NOT NULL,
    key_hash bytea NOT NULL CHECK (octet_length(key_hash) = 32),
    window_start timestamptz NOT NULL,
    count integer NOT NULL CHECK (count >= 1),
    PRIMARY KEY (bucket, key_hash, window_start)
);
COMMENT ON TABLE private.rate_limit_buckets IS
    'V2-12A 12A-02 (D-14): one row per (policy, hashed key, fixed window); count = hits in the window. Written only by '
    'private.rate_limit_hit_key (atomic upsert); purged after 1 day by ops.cleanup(). No API role has any privilege.';
ALTER TABLE private.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.rate_limit_buckets FROM PUBLIC, anon, authenticated, service_role;

-- 3. The limiter ----------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.rate_limit_hit_key(p_policy text, p_key text)
RETURNS TABLE (allowed boolean, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
#variable_conflict use_column
DECLARE
    v_window integer;
    v_limit integer;
    v_start timestamptz;
    v_count integer;
BEGIN
    SELECT p.window_s, p.max_hits INTO v_window, v_limit FROM private.rate_limit_policies() p WHERE p.bucket = p_policy;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_key IS NULL OR length(p_key) = 0 OR length(p_key) > 200 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_start := to_timestamp(floor(extract(epoch FROM now()) / v_window) * v_window);
    -- One statement: concurrent hits on the same bucket serialise on the row, each sees the count its own update made.
    INSERT INTO private.rate_limit_buckets AS b (bucket, key_hash, window_start, count)
    VALUES (p_policy, private.rate_limit_key_hash(p_policy, p_key), v_start, 1)
    ON CONFLICT (bucket, key_hash, window_start) DO UPDATE SET count = b.count + 1
    RETURNING b.count INTO v_count;

    RETURN QUERY SELECT v_count <= v_limit, greatest(v_limit - v_count, 0), v_start + make_interval(secs => v_window);
END;
$$;
REVOKE ALL ON FUNCTION private.rate_limit_hit_key(text, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.rate_limit_hit_key(text, text) IS
    'V2-12A 12A-02: counts one hit of p_key against policy p_policy (any scope, internal included) and answers (allowed, remaining, reset_at). '
    'No API grant: other definer functions (the API v1 RPCs of 12A-05) call it. INPUT_INVALID for an unknown policy or an empty or over-long key.';

CREATE FUNCTION public.rate_limit_hit(p_policy text, p_key text DEFAULT NULL)
RETURNS TABLE (allowed boolean, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
#variable_conflict use_column
DECLARE
    v_scope text;
    v_uid uuid := (SELECT auth.uid());
    v_key text;
BEGIN
    SELECT p.scope INTO v_scope FROM private.rate_limit_policies() p WHERE p.bucket = p_policy;
    IF NOT FOUND OR v_scope = 'internal' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF v_scope = 'ip' THEN
        -- An address as the server read it (IPv4, IPv6, or `unknown`); nothing else can be stored under this policy.
        IF p_key IS NULL OR p_key !~ '^([0-9A-Fa-f:.]{1,64}|unknown)$' THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_key := lower(p_key);
    ELSE
        -- User and clinic keys are derived from the session: a caller can spend only its own budget.
        IF p_key IS NOT NULL THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF v_uid IS NULL THEN
            RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '42501';
        END IF;
        IF v_scope = 'user' THEN
            v_key := v_uid::text;
        ELSE
            v_key := (SELECT t::text FROM authz.full_tenant_ids() t LIMIT 1);
            IF v_key IS NULL THEN
                RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    RETURN QUERY SELECT h.allowed, h.remaining, h.reset_at FROM private.rate_limit_hit_key(p_policy, v_key) h;
END;
$$;
REVOKE ALL ON FUNCTION public.rate_limit_hit(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(text, text) TO anon, authenticated;
COMMENT ON FUNCTION public.rate_limit_hit(text, text) IS
    'V2-12A 12A-02 (D-14): one hit against a policy of the closed list (private.rate_limit_policies) -> (allowed, remaining, reset_at). '
    'user/tenant policies take no key (auth.uid() / the active full clinic; 42501 without a session or clinic); ip policies take the client '
    'address (anon allowed); internal policies are refused (INPUT_INVALID), as is an unknown policy or a malformed key.';

-- The installed app's status poll counts its hit in the same round trip as its access-level read (`/api/session-status` keeps its three
-- Supabase calls: the latency lane's ceiling for bg.session-status is 3 calls, depth 3).
CREATE FUNCTION public.session_status_check(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_allowed boolean;
    v_reset timestamptz;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '42501';
    END IF;
    SELECT h.allowed, h.reset_at INTO v_allowed, v_reset FROM private.rate_limit_hit_key('session.status', v_uid::text) h;
    RETURN jsonb_build_object('access', public.my_tenant_access(p_tenant), 'allowed', v_allowed, 'reset_at', v_reset);
END;
$$;
REVOKE ALL ON FUNCTION public.session_status_check(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.session_status_check(uuid) TO authenticated;
COMMENT ON FUNCTION public.session_status_check(uuid) IS
    'V2-12A 12A-02 (D-14): /api/session-status in one round trip: one hit of the caller (auth.uid()) on session.status and the access level '
    'of p_tenant exactly as public.my_tenant_access answers it (null unless the caller is a member) -> {access, allowed, reset_at}. Signed in only.';

-- 4. Idempotency keys (D-13) ----------------------------------------------------------------------------------------------------------------------
CREATE TABLE private.idempotency_keys (
    principal text NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
    key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
    request_hash text NOT NULL CHECK (length(request_hash) BETWEEN 1 AND 128),
    response jsonb,
    status integer CHECK (status BETWEEN 100 AND 599),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (principal, key),
    CONSTRAINT idempotency_keys_completed_together CHECK ((response IS NULL) = (status IS NULL))
);
COMMENT ON TABLE private.idempotency_keys IS
    'V2-12A 12A-02 (D-13): the Idempotency-Key store of the API v1 writes: (principal, key) -> the request hash and the stored answer '
    '(HTTP status + JSON body). Kept 24 h (ops.cleanup). Written only by private.idempotency_claim / idempotency_complete. No API role has any privilege.';
ALTER TABLE private.idempotency_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.idempotency_keys FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.idempotency_claim(p_principal text, p_key text, p_request_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inserted integer;
    v_row private.idempotency_keys;
BEGIN
    IF p_principal IS NULL OR length(p_principal) NOT BETWEEN 1 AND 200
       OR p_key IS NULL OR length(p_key) NOT BETWEEN 1 AND 255 OR p_key !~ '^[\x21-\x7e]+$'
       OR p_request_hash IS NULL OR length(p_request_hash) NOT BETWEEN 1 AND 128 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- A key older than 24 h is free again (cleanup may not have run yet).
    DELETE FROM private.idempotency_keys k
     WHERE k.principal = p_principal AND k.key = p_key AND k.created_at < now() - INTERVAL '24 hours';

    -- A concurrent duplicate waits here on the primary key until the first transaction ends (lock_timeout 2s), then reads the committed
    -- row below; if the first rolled back, it claims fresh.
    INSERT INTO private.idempotency_keys (principal, key, request_hash)
    VALUES (p_principal, p_key, p_request_hash)
    ON CONFLICT (principal, key) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    IF v_inserted = 1 THEN
        RETURN NULL;
    END IF;

    SELECT k.* INTO v_row FROM private.idempotency_keys k WHERE k.principal = p_principal AND k.key = p_key;
    IF NOT FOUND
       OR v_row.request_hash IS DISTINCT FROM p_request_hash
       -- Same request but no stored answer: the claim belongs to a request still open in this very transaction.
       OR v_row.response IS NULL THEN
        RAISE EXCEPTION 'IDEMPOTENCY_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object('status', v_row.status, 'response', v_row.response, 'replayed', true);
END;
$$;
REVOKE ALL ON FUNCTION private.idempotency_claim(text, text, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.idempotency_claim(text, text, text) IS
    'V2-12A 12A-02 (D-13): claims (principal, Idempotency-Key) for a request with the given hash. NULL = fresh claim (complete it in the same '
    'transaction); the same key and hash answered before = {status, response, replayed: true}; another hash (or an answer still open) = '
    'IDEMPOTENCY_MISMATCH. Keys expire after 24 h. No API grant: only the definer API functions (12A-05) call it.';

CREATE FUNCTION private.idempotency_complete(p_principal text, p_key text, p_status integer, p_response jsonb)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
    IF p_status IS NULL OR p_status NOT BETWEEN 100 AND 599 OR p_response IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Only an open claim is completed: a stored answer is never overwritten, and a concurrent request's open claim is not visible here.
    UPDATE private.idempotency_keys k
       SET response = p_response, status = p_status
     WHERE k.principal = p_principal AND k.key = p_key AND k.response IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'IDEMPOTENCY_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.idempotency_complete(text, text, integer, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.idempotency_complete(text, text, integer, jsonb) IS
    'V2-12A 12A-02 (D-13): stores the answer (HTTP status, JSON body) of the open claim (principal, key); IDEMPOTENCY_MISMATCH when there is '
    'no open claim (never overwrites a stored answer). No API grant.';

-- 5. Retention: ops.cleanup() (body of 000122) also purges the buckets (1 day) and the idempotency keys (24 h) ---------------------------------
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

    -- V2-09e 09E-02: real-user timing histograms and their overflow counter, 90 days.
    DELETE FROM ops.rum_daily d WHERE d.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_daily', v_n);

    DELETE FROM ops.rum_overflow o WHERE o.day < (now() AT TIME ZONE 'utc')::date - 90;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rum_overflow', v_n);

    -- V2-12A 12A-02: rate-limit buckets (windows that started more than 1 day ago) and idempotency keys (24 h).
    DELETE FROM private.rate_limit_buckets b WHERE b.window_start < now() - INTERVAL '1 day';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('rate_limit_buckets', v_n);

    DELETE FROM private.idempotency_keys k WHERE k.created_at < now() - INTERVAL '24 hours';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || jsonb_build_object('idempotency_keys', v_n);

    RETURN v_out;
END;
$$;

COMMENT ON FUNCTION ops.cleanup() IS
    'V2-04 04-06 (R-2, V2-03 R-27), V2-09e 09E-02, V2-12A 12A-02: deletes ops rows past their retention (jobs done/cancelled 7 d, dead 30 d; runner '
    'runs 14 d; inbound events 30 d; resolved alerts 180 d; heartbeats 90 d; quota snapshots and backup runs 400 d; '
    'error events 180 d; real-user timing rows rum_daily and rum_overflow 90 d; rate-limit buckets 1 d; idempotency keys 24 h) and returns the '
    'counts. Keeps the newest heartbeat, snapshot, ok runner run and backup run per environment. pg_cron daily; postgres only.';

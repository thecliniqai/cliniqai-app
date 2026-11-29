-- Migration: 000174_session_policy_auth_events.sql
-- V2-11 plan 11-04 (AUTH-08 clinic side, AUTH-09, FT-06, FT-07; decisions D-8, D-10, D-11; 11-NOTES E-9 numbering).
--
-- 1. Session policy on Supabase Free (D-8, AUTH_REDESIGN §3.6 AUTH-D2). Supabase's time-box and inactivity timeout are
--    Pro-only, so the existing Custom Access Token hook `private.session_age_token_hook` (000030, the only body so far)
--    also refuses to mint a token for a session that is more than 14 days old (`auth.sessions.created_at`) or whose
--    previous refresh is more than 7 days old (`auth.sessions.refreshed_at`, or `created_at` when never refreshed).
--    GoTrue calls the hook inside the refresh transaction BEFORE it moves `refreshed_at` (verified on the local stack,
--    GoTrue v2.197.0: the hook reads the previous refresh), so "previous refresh older than 7 days" is the inactivity
--    rule. The hook also adds `sess_iat` (the session's creation, epoch seconds) to the claims so `proxy.ts` ends a
--    14-day session between refreshes from the claims alone (no database call per request).
--    A session row the hook cannot find (an event built by hand, a session deleted mid-refresh) keeps the 000030
--    behaviour: the amr rule applies, no claim is added (GoTrue itself refuses a refresh of a deleted session).
-- 2. Auth events (D-10, FT-07, AUTH §4.5): `ops.auth_events` (no API role reaches `ops`), written only by
--    `public.log_auth_event` (DEFINER, closed event/method/aal lists, coarse UA class, actor = auth.uid(); a tenant is
--    stored only when the caller is an active member of it). No IP, no email, no free text. Size budget: 200,000 rows
--    (`ops.auth_events_cap()`) and 50 events per user per rolling day; past either, the event only increments
--    `ops.auth_events_overflow` (per UTC day). Retention 180 days in `ops.cleanup()` (overflow rows 180 days too).
-- 3. `public.my_account_security()` (DEFINER): the caller's own `auth.users.last_sign_in_at` and newest verified TOTP
--    factor (id, since) for Profile > Security in one call (the plan's last-sign-in function, widened: 11-NOTES E-47).
-- 4. `public.my_totp_enrolled()` (DEFINER): whether the caller has a verified TOTP factor (`requireRecentAuth`, D-11;
--    `auth.mfa_factors` is unreadable to API roles). The caller's own row only.
-- Expand only: one table pair in ops, new functions, two replaced bodies (the hook; ops.cleanup from the 000164 body) with the same
-- signatures, volatility, definer flags and ACLs.

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Session policy constants and the hook
-- ---------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION private.session_policy_max_age_seconds()
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 14 * 86400;
$$;

COMMENT ON FUNCTION private.session_policy_max_age_seconds() IS
    'V2-11 11-04 (D-8, AUTH-D2): a session lives at most 14 days from its creation (= lib/auth/session-policy.ts SESSION_MAX_AGE_SECONDS).';

CREATE FUNCTION private.session_policy_idle_seconds()
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 7 * 86400;
$$;

COMMENT ON FUNCTION private.session_policy_idle_seconds() IS
    'V2-11 11-04 (D-8, AUTH-D2): a session not refreshed for 7 days is not refreshed again (= lib/auth/session-policy.ts SESSION_IDLE_SECONDS).';

CREATE OR REPLACE FUNCTION private.session_age_token_hook(event JSONB)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_claims JSONB := event -> 'claims';
    v_amr JSONB := event -> 'claims' -> 'amr';
    v_non_mailbox TEXT[] := private.session_age_non_mailbox_methods();
    v_entry JSONB;
    v_method TEXT;
    v_ts NUMERIC;
    v_newest_mailbox NUMERIC;
    v_newest_password NUMERIC;
    v_deadline NUMERIC;
    v_session_id UUID;
    v_created TIMESTAMPTZ;
    v_last_refresh TIMESTAMPTZ;
    v_refused CONSTANT JSONB := jsonb_build_object(
        'error', jsonb_build_object('http_code', 403, 'message', 'Session expired. Sign in again.')
    );
BEGIN
    IF jsonb_typeof(v_claims) IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_amr) IS DISTINCT FROM 'array'
       OR jsonb_array_length(v_amr) = 0 THEN
        RETURN v_refused;
    END IF;

    FOR v_entry IN SELECT e.value FROM jsonb_array_elements(v_amr) AS e(value) LOOP
        IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_entry -> 'method') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_entry -> 'timestamp') IS DISTINCT FROM 'number' THEN
            RETURN v_refused;
        END IF;
        v_method := v_entry ->> 'method';
        v_ts := (v_entry ->> 'timestamp')::NUMERIC;
        IF v_method = ANY (v_non_mailbox) THEN
            IF v_method = 'password' THEN
                v_newest_password := greatest(v_newest_password, v_ts);
            END IF;
        ELSE
            v_newest_mailbox := greatest(v_newest_mailbox, v_ts);
        END IF;
    END LOOP;

    -- 03-13e: an emailed-code session lives 600 s after the code unless a later password sign-in superseded it.
    IF v_newest_mailbox IS NOT NULL AND (v_newest_password IS NULL OR v_newest_password <= v_newest_mailbox) THEN
        v_deadline := v_newest_mailbox + private.session_age_fresh_seconds();
        IF extract(epoch FROM now()) > v_deadline THEN
            RETURN v_refused;
        END IF;
    END IF;

    -- 11-04 (D-8): the session's age and its previous refresh. `refreshed_at` is a timestamp without time zone in UTC.
    IF (v_claims ->> 'session_id') ~ '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' THEN
        v_session_id := (v_claims ->> 'session_id')::UUID;
        SELECT s.created_at, coalesce(s.refreshed_at AT TIME ZONE 'UTC', s.created_at)
          INTO v_created, v_last_refresh
          FROM auth.sessions s
         WHERE s.id = v_session_id;
        IF FOUND AND v_created IS NOT NULL THEN
            IF extract(epoch FROM (now() - v_created)) > private.session_policy_max_age_seconds() THEN
                RETURN v_refused;
            END IF;
            IF extract(epoch FROM (now() - v_last_refresh)) > private.session_policy_idle_seconds() THEN
                RETURN v_refused;
            END IF;
            RETURN jsonb_set(event, '{claims,sess_iat}', to_jsonb(floor(extract(epoch FROM v_created))::BIGINT));
        END IF;
    END IF;
    RETURN event;
END;
$$;

COMMENT ON FUNCTION private.session_age_token_hook(JSONB) IS
    'V2-03 03-13e (H-AUTH), V2-11 11-04 (D-8): Supabase Auth Custom Access Token hook. Refuses to mint a token for an emailed-code '
    'session more than 600 s after the code (unknown amr methods count as emailed codes; unreadable amr refused), for a session '
    'older than 14 days, and for a session whose previous refresh is older than 7 days; otherwise adds sess_iat (the session''s '
    'creation, epoch seconds) when the session row is found.';

REVOKE ALL ON FUNCTION private.session_policy_max_age_seconds() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.session_policy_idle_seconds() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.session_age_token_hook(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.session_policy_max_age_seconds() TO supabase_auth_admin;
GRANT EXECUTE ON FUNCTION private.session_policy_idle_seconds() TO supabase_auth_admin;
GRANT EXECUTE ON FUNCTION private.session_age_token_hook(JSONB) TO supabase_auth_admin;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Auth events
-- ---------------------------------------------------------------------------------------------------------------------

CREATE TABLE ops.auth_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id UUID NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    tenant_id UUID REFERENCES public.tenants (id) ON DELETE SET NULL,
    event TEXT NOT NULL,
    method TEXT,
    aal TEXT,
    ua_class TEXT,
    CONSTRAINT auth_events_event_check CHECK (event IN (
        'auth.sign_in', 'auth.sign_out_all', 'auth.password_changed', 'auth.password_reset_completed',
        'auth.reauthenticated', 'auth.email_changed', 'auth.mfa_enrolled', 'auth.mfa_unenrolled'
    )),
    CONSTRAINT auth_events_method_check CHECK (method IS NULL OR method IN ('password', 'totp', 'email_code')),
    CONSTRAINT auth_events_aal_check CHECK (aal IS NULL OR aal IN ('aal1', 'aal2')),
    CONSTRAINT auth_events_ua_check CHECK (ua_class IS NULL OR ua_class ~ '^[A-Za-z]{1,20}( on [A-Za-z ]{1,20})?$')
);

CREATE INDEX idx_auth_events_user_at ON ops.auth_events (user_id, at DESC);
CREATE INDEX idx_auth_events_at ON ops.auth_events (at);
CREATE INDEX idx_auth_events_tenant ON ops.auth_events (tenant_id);

COMMENT ON TABLE ops.auth_events IS
    'V2-11 11-04 (D-10, FT-07, AUTH §4.5): sign-in and account-security events. User id, optional clinic, event, method, aal and a '
    'coarse user-agent class ("Chrome on Android") only: no IP, email or free text. Written only by public.log_auth_event; 180 days '
    '(ops.cleanup); at most ops.auth_events_cap() rows (the rest counted in ops.auth_events_overflow). DPDP erasure: by user_id (V2-13).';

CREATE TABLE ops.auth_events_overflow (
    day DATE PRIMARY KEY,
    dropped BIGINT NOT NULL DEFAULT 0
);

COMMENT ON TABLE ops.auth_events_overflow IS
    'V2-11 11-04 (D-10): auth events not stored per UTC day because the table cap or the per-user daily cap was reached.';

ALTER TABLE ops.auth_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops.auth_events_overflow ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ops.auth_events, ops.auth_events_overflow FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION ops.auth_events_cap()
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 200000;
$$;

COMMENT ON FUNCTION ops.auth_events_cap() IS
    'V2-11 11-04 (D-10): rows ops.auth_events may hold (Free 500 MB budget); later events only increment ops.auth_events_overflow.';

CREATE FUNCTION ops.auth_events_user_daily_cap()
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 50;
$$;

COMMENT ON FUNCTION ops.auth_events_user_daily_cap() IS
    'V2-11 11-04 (D-10): events one user may add in a rolling 24 hours (a signed-in user cannot fill the table); the rest is overflow.';

REVOKE ALL ON FUNCTION ops.auth_events_cap() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.auth_events_user_daily_cap() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.log_auth_event(
    p_user_id UUID,
    p_event TEXT,
    p_method TEXT DEFAULT NULL,
    p_aal TEXT DEFAULT NULL,
    p_ua_class TEXT DEFAULT NULL,
    p_tenant_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_tenant UUID;
    v_full BOOLEAN := false;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = 'P0001';
    END IF;
    IF p_user_id IS DISTINCT FROM v_uid THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = 'P0001';
    END IF;
    IF p_event IS NULL OR p_event NOT IN (
        'auth.sign_in', 'auth.sign_out_all', 'auth.password_changed', 'auth.password_reset_completed',
        'auth.reauthenticated', 'auth.email_changed', 'auth.mfa_enrolled', 'auth.mfa_unenrolled'
    ) OR (p_method IS NOT NULL AND p_method NOT IN ('password', 'totp', 'email_code'))
      OR (p_aal IS NOT NULL AND p_aal NOT IN ('aal1', 'aal2'))
      OR (p_ua_class IS NOT NULL AND p_ua_class !~ '^[A-Za-z]{1,20}( on [A-Za-z ]{1,20})?$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- A clinic is kept only when the caller is an active member of it; otherwise the event has no clinic.
    IF p_tenant_id IS NOT NULL THEN
        SELECT m.tenant_id INTO v_tenant
          FROM public.memberships m
         WHERE m.user_id = v_uid AND m.tenant_id = p_tenant_id AND m.status = 'active'
         LIMIT 1;
    END IF;

    -- The table cap (a count bounded by the cap: auth events are rare, one per sign-in or account change), then the
    -- caller's rolling day (index on user_id, at).
    v_full := (SELECT count(*) FROM (SELECT 1 FROM ops.auth_events LIMIT ops.auth_events_cap()) s) >= ops.auth_events_cap();
    IF NOT v_full THEN
        v_full := (SELECT count(*) FROM ops.auth_events e WHERE e.user_id = v_uid AND e.at > now() - INTERVAL '1 day')
                  >= ops.auth_events_user_daily_cap();
    END IF;

    IF v_full THEN
        INSERT INTO ops.auth_events_overflow (day, dropped) VALUES ((now() AT TIME ZONE 'utc')::date, 1)
        ON CONFLICT (day) DO UPDATE SET dropped = ops.auth_events_overflow.dropped + 1;
        RETURN false;
    END IF;

    INSERT INTO ops.auth_events (user_id, tenant_id, event, method, aal, ua_class)
    VALUES (v_uid, v_tenant, p_event, p_method, p_aal, p_ua_class);
    RETURN true;
END;
$$;

COMMENT ON FUNCTION public.log_auth_event(UUID, TEXT, TEXT, TEXT, TEXT, UUID) IS
    'V2-11 11-04 (D-10): writes one auth event for the caller (p_user_id must be auth.uid()). Closed event, method and aal lists; '
    'coarse UA class only; the clinic kept only for an active membership. True when stored, false when counted as overflow.';

REVOKE ALL ON FUNCTION public.log_auth_event(UUID, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.log_auth_event(UUID, TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. The caller's own account facts
-- ---------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION public.my_account_security()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT CASE WHEN auth.uid() IS NULL THEN NULL ELSE jsonb_build_object(
        'last_sign_in_at', (SELECT u.last_sign_in_at FROM auth.users u WHERE u.id = auth.uid()),
        'totp', (SELECT jsonb_build_object('factor_id', f.id, 'since', f.created_at)
                   FROM auth.mfa_factors f
                  WHERE f.user_id = auth.uid() AND f.factor_type = 'totp' AND f.status = 'verified'
                  ORDER BY f.created_at DESC
                  LIMIT 1)
    ) END;
$$;

COMMENT ON FUNCTION public.my_account_security() IS
    'V2-11 11-04 (AUTH §3.6, §4.6): the caller''s own last sign-in (auth.users.last_sign_in_at) and newest verified TOTP factor '
    '(id, since) for Profile > Security, in one call; NULL without a session. Nothing of any other user.';

CREATE FUNCTION public.my_totp_enrolled()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM auth.mfa_factors f
         WHERE f.user_id = auth.uid() AND f.factor_type = 'totp' AND f.status = 'verified'
    );
$$;

COMMENT ON FUNCTION public.my_totp_enrolled() IS
    'V2-11 11-04 (D-11): whether the caller has a verified TOTP factor (requireRecentAuth asks for aal2 then). Own row only.';

REVOKE ALL ON FUNCTION public.my_account_security() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.my_totp_enrolled() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_security() TO authenticated;
GRANT EXECUTE ON FUNCTION public.my_totp_enrolled() TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Retention: ops.cleanup() (body of 000164, the latest after 000160-000169) also removes auth events and their overflow rows
--    past 180 days (renumbered from 000174 above 000169: 11-NOTES E-69)
-- ---------------------------------------------------------------------------------------------------------------------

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

    -- V2-11 11-04 (D-10, FT-07): auth events and their overflow counter, 180 days (on top of the 000164 body).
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
    'V2-04 04-06 (R-2, V2-03 R-27), V2-09e 09E-02, V2-11 11-04, V2-12A 12A-02 + 12A-06a: deletes ops rows past their '
    'retention (jobs done/cancelled 7 d, dead 30 d; runner runs 14 d; inbound events 30 d; resolved alerts 180 d; heartbeats 90 d; quota '
    'snapshots and backup runs 400 d; error events 180 d; real-user timing rows rum_daily and rum_overflow 90 d; auth events and their '
    'overflow 180 d; rate-limit buckets 1 d; idempotency keys 24 h), clears expired previous webhook signing secrets, and returns the '
    'counts. Keeps the newest heartbeat, snapshot, ok runner run and backup run per environment. pg_cron daily; postgres only.';

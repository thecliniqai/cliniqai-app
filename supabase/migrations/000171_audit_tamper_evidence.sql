-- V2-13 13-04 (P2-11, D-6, D-7): tamper-evident audit.
--
-- 1. private.retention_active(): true only inside private.retention_execute (000172), which writes a random token for its
--    transaction into private.retention_tx (no API role can read or write it) and sets the transaction-local GUC
--    clinicos.retention to it. A role that sets the GUC itself, or a postgres-owned definer function that is not retention_execute,
--    has no matching row and is refused.
-- 2. audit_logs and platform_audit_log: BEFORE UPDATE/DELETE (row) and BEFORE TRUNCATE (statement) triggers raise AUDIT_IMMUTABLE
--    for every role, service_role included, unless retention_active(). Two narrow exceptions keep referential actions working:
--    a DELETE of an audit_logs row (or seal) whose clinic no longer exists (the FK cascade of a tenant purge, V2-13c; same rule as
--    the 000107 sealed-visit trigger). The audit_logs -> api_keys FK loses ON DELETE SET NULL (it would rewrite a hashed row):
--    NO ACTION, checked at the end of the statement, so a tenant purge still cascades and a lone key delete with audit rows fails
--    (keys are revoked, never deleted). service_role also loses UPDATE/DELETE/TRUNCATE on both tables (belt and braces).
-- 3. row_hash: sha256 of the canonical jsonb of the row (UTC timestamps, row_hash excluded), filled BEFORE INSERT by the last
--    trigger; occurred_at is forced to now() for every writer except the owner role (a backdated row would land in a sealed day).
-- 4. ops.audit_seals: one seal per (scope, clinic, IST day): count, first/last id, root_hash = sha256 of the day's row hashes in id
--    order, prev_seal_hash (the chain per scope and clinic) and seal_hash. Seals are immutable like the audit rows (retention
--    marks a day purged; a tenant purge cascades). ops.seal_audit_day(day) seals every clinic and the platform log for one
--    closed IST day (idempotent, ON CONFLICT DO NOTHING, advisory lock). ops.verify_audit_seals(from, to) recomputes row hashes,
--    roots and the chain and returns the mismatching seals. ops.audit_seal_checks keeps each verification's outcome.
-- 5. Job audit.seal: pg_cron audit-seal at 19:00 UTC (00:30 IST) enqueues one job per IST day (dedupe audit-seal:<day>); the
--    handler calls public.audit_seal_system(p_now): seals every unsealed closed day of the last 31, verifies the last 7 sealed
--    days and records the check. Alert rule audit_seal_mismatch (critical) and the readiness flag audit_seal_mismatch read the
--    newest check.

-- 1. The retention gate ------------------------------------------------------------------------------------------------------------------
-- The retention token of the running transaction: private.retention_execute inserts (its transaction id, a random token) and sets the
-- transaction-local GUC clinicos.retention to the token; nobody else can write this table or know the token.
CREATE TABLE private.retention_tx (
    xid xid8 PRIMARY KEY,
    token text NOT NULL
);
REVOKE ALL ON private.retention_tx FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.retention_tx IS
    'V2-13 13-04 (D-7): the token of a transaction inside private.retention_execute (row removed when the executor returns). postgres only.';

CREATE FUNCTION private.retention_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM private.retention_tx t
         WHERE t.xid = pg_catalog.pg_current_xact_id_if_assigned()
           AND t.token = current_setting('clinicos.retention', true)
    );
$$;
REVOKE ALL ON FUNCTION private.retention_active() FROM PUBLIC, anon, authenticated, service_role;
-- The guard triggers run as the writer: every role may ask (true only inside retention_execute's executor call).
GRANT EXECUTE ON FUNCTION private.retention_active() TO anon, authenticated, service_role;
COMMENT ON FUNCTION private.retention_active() IS
    'V2-13 13-04 (D-7): true only inside private.retention_execute: this transaction holds a row in private.retention_tx whose token equals the transaction-local clinicos.retention. A role that sets the GUC itself has no row (and cannot write one), so a flag alone opens nothing. Answers a boolean only.';

-- 2. Immutability triggers -----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.audit_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF private.retention_active() THEN
        IF TG_LEVEL = 'STATEMENT' THEN
            RETURN NULL;
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_LEVEL = 'ROW' AND TG_OP = 'DELETE' THEN
        IF TG_TABLE_NAME IN ('audit_logs', 'audit_seals') THEN
            -- The FK cascade of a tenant purge: the clinic row is already gone.
            IF OLD.tenant_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
                RETURN OLD;
            END IF;
        END IF;
    END IF;
    RAISE EXCEPTION 'AUDIT_IMMUTABLE' USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION private.audit_immutable_guard() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.audit_immutable_guard() IS
    'V2-13 13-04 (D-7): refuses UPDATE, DELETE and TRUNCATE of audit rows and seals for every role (AUDIT_IMMUTABLE), except inside private.retention_execute (retention_active) and the FK cascade of a deleted clinic (DELETE of a row whose tenant is gone).';

CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON public.audit_logs
    FOR EACH ROW EXECUTE FUNCTION private.audit_immutable_guard();
CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON public.audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION private.audit_immutable_guard();
CREATE TRIGGER platform_audit_log_immutable BEFORE UPDATE OR DELETE ON public.platform_audit_log
    FOR EACH ROW EXECUTE FUNCTION private.audit_immutable_guard();
CREATE TRIGGER platform_audit_log_no_truncate BEFORE TRUNCATE ON public.platform_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION private.audit_immutable_guard();

REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM service_role;
ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_tenant_api_key_fkey;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_tenant_api_key_fkey
    FOREIGN KEY (tenant_id, api_key_id) REFERENCES public.api_keys (tenant_id, id);
REVOKE UPDATE, DELETE, TRUNCATE ON public.platform_audit_log FROM service_role;

-- 3. Row hashes ----------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.audit_logs ADD COLUMN row_hash text;
ALTER TABLE public.platform_audit_log ADD COLUMN row_hash text;

-- Canonical form: jsonb of the row without row_hash, timestamps in UTC (the function pins TimeZone, so the session's zone never
-- changes the text). jsonb output orders keys deterministically.
CREATE FUNCTION private.audit_log_hash(p_row public.audit_logs)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
SET TimeZone = 'UTC'
AS $$
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_strip_nulls(to_jsonb(p_row) - 'row_hash')::text, 'UTF8')), 'hex');
$$;
REVOKE ALL ON FUNCTION private.audit_log_hash(public.audit_logs) FROM PUBLIC, anon, authenticated, service_role;
-- Called by the BEFORE INSERT trigger as the writer (a pure function of the row being written).
GRANT EXECUTE ON FUNCTION private.audit_log_hash(public.audit_logs) TO anon, authenticated, service_role;

CREATE FUNCTION private.platform_audit_hash(p_row public.platform_audit_log)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
SET TimeZone = 'UTC'
AS $$
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_strip_nulls(to_jsonb(p_row) - 'row_hash')::text, 'UTF8')), 'hex');
$$;
REVOKE ALL ON FUNCTION private.platform_audit_hash(public.platform_audit_log) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.platform_audit_hash(public.platform_audit_log) TO anon, authenticated, service_role;

CREATE FUNCTION private.audit_row_hash_fill()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user <> 'postgres' THEN
        -- 13-05a: the statement's clock (not the transaction start), so a long transaction cannot land a row in a closed day.
        NEW.occurred_at := clock_timestamp();
    END IF;
    IF TG_TABLE_NAME = 'audit_logs' THEN
        NEW.row_hash := private.audit_log_hash(NEW);
    ELSE
        NEW.row_hash := private.platform_audit_hash(NEW);
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.audit_row_hash_fill() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.audit_row_hash_fill() IS
    'V2-13 13-04 (D-6): BEFORE INSERT, last trigger (zz_ prefix): occurred_at := now() for every writer but the owner role, then row_hash := sha256 of the canonical row.';

-- Existing rows get their hash before the triggers exist (the UPDATE trigger would refuse afterwards).
ALTER TABLE public.audit_logs DISABLE TRIGGER USER;
UPDATE public.audit_logs a SET row_hash = private.audit_log_hash(a);
ALTER TABLE public.audit_logs ENABLE TRIGGER USER;
ALTER TABLE public.platform_audit_log DISABLE TRIGGER USER;
UPDATE public.platform_audit_log a SET row_hash = private.platform_audit_hash(a);
ALTER TABLE public.platform_audit_log ENABLE TRIGGER USER;

-- The default '' is never stored: the BEFORE INSERT trigger always replaces it (it only keeps the column optional for writers).
ALTER TABLE public.audit_logs ALTER COLUMN row_hash SET NOT NULL, ALTER COLUMN row_hash SET DEFAULT '';
ALTER TABLE public.platform_audit_log ALTER COLUMN row_hash SET NOT NULL, ALTER COLUMN row_hash SET DEFAULT '';

CREATE TRIGGER zz_audit_logs_row_hash BEFORE INSERT ON public.audit_logs
    FOR EACH ROW EXECUTE FUNCTION private.audit_row_hash_fill();
CREATE TRIGGER zz_platform_audit_log_row_hash BEFORE INSERT ON public.platform_audit_log
    FOR EACH ROW EXECUTE FUNCTION private.audit_row_hash_fill();

-- Day scans for sealing and retention.
CREATE INDEX idx_audit_logs_occurred ON public.audit_logs (occurred_at);
CREATE INDEX idx_platform_audit_log_occurred ON public.platform_audit_log (occurred_at);

-- 4. Seals ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.audit_seals (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope text NOT NULL CHECK (scope IN ('clinic', 'platform')),
    tenant_id uuid REFERENCES public.tenants (id) ON DELETE CASCADE,
    day date NOT NULL,
    row_count bigint NOT NULL CHECK (row_count >= 0),
    first_id text,
    last_id text,
    root_hash text NOT NULL,
    prev_seal_hash text,
    seal_hash text NOT NULL,
    sealed_at timestamptz NOT NULL DEFAULT now(),
    purged_at timestamptz,
    CHECK ((scope = 'clinic') = (tenant_id IS NOT NULL))
);
CREATE UNIQUE INDEX audit_seals_scope_tenant_day ON ops.audit_seals (scope, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), day);
CREATE INDEX audit_seals_tenant ON ops.audit_seals (tenant_id);
CREATE INDEX audit_seals_day ON ops.audit_seals (day);
REVOKE ALL ON ops.audit_seals FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.audit_seals IS
    'V2-13 13-04 (P2-11, D-6): one seal per scope (clinic = audit_logs of one tenant, platform = platform_audit_log), clinic and closed IST day: row count, first/last id, root_hash = sha256 of the row hashes in id order, prev_seal_hash chains the seals of the same scope and clinic. Immutable except purged_at (set by the audit retention rules) and the tenant-purge cascade. No API grant.';

CREATE TRIGGER audit_seals_immutable BEFORE UPDATE OR DELETE ON ops.audit_seals
    FOR EACH ROW EXECUTE FUNCTION private.audit_immutable_guard();
CREATE TRIGGER audit_seals_no_truncate BEFORE TRUNCATE ON ops.audit_seals
    FOR EACH STATEMENT EXECUTE FUNCTION private.audit_immutable_guard();

CREATE TABLE ops.audit_seal_checks (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    checked_at timestamptz NOT NULL DEFAULT now(),
    from_day date NOT NULL,
    to_day date NOT NULL,
    seals_checked integer NOT NULL,
    mismatches integer NOT NULL,
    details jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX audit_seal_checks_checked ON ops.audit_seal_checks (checked_at DESC, id DESC);
REVOKE ALL ON ops.audit_seal_checks FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.audit_seal_checks IS
    'V2-13 13-04: outcome of each seal verification (scope, clinic id and day of each mismatching seal; no audit content). Read by the audit_seal_mismatch alert rule and the readiness probe.';

-- The IST day of an instant, and the bounds of an IST day.
CREATE FUNCTION private.ist_day(p_at timestamptz)
RETURNS date
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT (p_at AT TIME ZONE 'Asia/Kolkata')::date;
$$;
REVOKE ALL ON FUNCTION private.ist_day(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.ist_day_start(p_day date)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT p_day::timestamp AT TIME ZONE 'Asia/Kolkata';
$$;
REVOKE ALL ON FUNCTION private.ist_day_start(date) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.audit_seal_hash(p_scope text, p_tenant uuid, p_day date, p_count bigint, p_root text, p_prev text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        concat_ws('|', p_scope, coalesce(p_tenant::text, '-'), p_day::text, p_count::text, p_root, coalesce(p_prev, '-')), 'UTF8')), 'hex');
$$;
REVOKE ALL ON FUNCTION private.audit_seal_hash(text, uuid, date, bigint, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- The day's facts recomputed from the rows: per clinic for audit_logs, one row for the platform log.
CREATE FUNCTION private.audit_day_facts(p_day date)
RETURNS TABLE (scope text, tenant_id uuid, row_count bigint, first_id text, last_id text, root_hash text, rehash_failures bigint)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    WITH b AS (SELECT private.ist_day_start(p_day) AS lo, private.ist_day_start(p_day + 1) AS hi)
    SELECT 'clinic', a.tenant_id, count(*), min(a.id)::text, max(a.id)::text,
           pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(string_agg(a.row_hash, '' ORDER BY a.id), 'UTF8')), 'hex'),
           count(*) FILTER (WHERE a.row_hash IS DISTINCT FROM private.audit_log_hash(a))
      FROM public.audit_logs a, b
     WHERE a.occurred_at >= b.lo AND a.occurred_at < b.hi
     GROUP BY a.tenant_id
    UNION ALL
    SELECT 'platform', NULL::uuid, count(*), NULL, NULL,
           pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
               string_agg(p.row_hash, '' ORDER BY p.occurred_at, p.id), 'UTF8')), 'hex'),
           count(*) FILTER (WHERE p.row_hash IS DISTINCT FROM private.platform_audit_hash(p))
      FROM public.platform_audit_log p, b
     WHERE p.occurred_at >= b.lo AND p.occurred_at < b.hi
    HAVING count(*) > 0;
$$;
REVOKE ALL ON FUNCTION private.audit_day_facts(date) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION ops.seal_audit_day(p_day date)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    r record;
    v_prev text;
    v_n integer := 0;
    v_id bigint;
BEGIN
    IF p_day IS NULL OR p_day >= private.ist_day(now()) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- One sealer at a time (two runners, or the job and a manual call): the chain is read and extended under the lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ops.seal_audit_day'));
    FOR r IN SELECT * FROM private.audit_day_facts(p_day) f ORDER BY f.scope, f.tenant_id LOOP
        CONTINUE WHEN EXISTS (
            SELECT 1 FROM ops.audit_seals s
             WHERE s.scope = r.scope AND s.tenant_id IS NOT DISTINCT FROM r.tenant_id AND s.day = p_day
        );
        SELECT s.seal_hash INTO v_prev
          FROM ops.audit_seals s
         WHERE s.scope = r.scope AND s.tenant_id IS NOT DISTINCT FROM r.tenant_id AND s.day < p_day
         ORDER BY s.day DESC
         LIMIT 1;
        INSERT INTO ops.audit_seals (scope, tenant_id, day, row_count, first_id, last_id, root_hash, prev_seal_hash, seal_hash)
        VALUES (r.scope, r.tenant_id, p_day, r.row_count, r.first_id, r.last_id, r.root_hash, v_prev,
                private.audit_seal_hash(r.scope, r.tenant_id, p_day, r.row_count, r.root_hash, v_prev))
        ON CONFLICT DO NOTHING
        RETURNING id INTO v_id;
        IF v_id IS NOT NULL THEN
            v_n := v_n + 1;
        END IF;
        v_prev := NULL;
        v_id := NULL;
    END LOOP;
    RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION ops.seal_audit_day(date) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.seal_audit_day(date) IS
    'V2-13 13-04 (D-6): seals one closed IST day (before today): one seal per clinic with audit rows that day and one for the platform log, chained to the previous seal of the same scope and clinic. Idempotent (an existing seal is kept). Returns the number of seals written. postgres only.';

CREATE FUNCTION ops.verify_audit_seals(p_from date, p_to date)
RETURNS TABLE (scope text, tenant_id uuid, day date, problem text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    WITH s AS (
        SELECT s.*,
               lag(s.seal_hash) OVER (PARTITION BY s.scope, s.tenant_id ORDER BY s.day) AS chain_prev,
               lag(s.day) OVER (PARTITION BY s.scope, s.tenant_id ORDER BY s.day) AS chain_prev_day
          FROM ops.audit_seals s
    ),
    days AS (SELECT DISTINCT s.day FROM s WHERE s.day BETWEEN p_from AND p_to AND s.purged_at IS NULL),
    f AS (SELECT d.day, x.* FROM days d CROSS JOIN LATERAL private.audit_day_facts(d.day) x)
    SELECT s.scope, s.tenant_id, s.day,
           CASE
               WHEN s.seal_hash IS DISTINCT FROM private.audit_seal_hash(s.scope, s.tenant_id, s.day, s.row_count, s.root_hash, s.prev_seal_hash)
                   THEN 'seal_hash'
               WHEN s.chain_prev_day IS NOT NULL AND s.prev_seal_hash IS DISTINCT FROM s.chain_prev THEN 'chain'
               WHEN f.row_count IS NULL THEN 'rows_missing'
               WHEN f.row_count <> s.row_count THEN 'row_count'
               WHEN f.rehash_failures > 0 THEN 'row_hash'
               WHEN f.root_hash IS DISTINCT FROM s.root_hash THEN 'root_hash'
           END
      FROM s
      LEFT JOIN f ON f.day = s.day AND f.scope = s.scope AND f.tenant_id IS NOT DISTINCT FROM s.tenant_id
     WHERE s.day BETWEEN p_from AND p_to
       AND s.purged_at IS NULL
       AND (s.seal_hash IS DISTINCT FROM private.audit_seal_hash(s.scope, s.tenant_id, s.day, s.row_count, s.root_hash, s.prev_seal_hash)
            OR (s.chain_prev_day IS NOT NULL AND s.prev_seal_hash IS DISTINCT FROM s.chain_prev)
            OR f.row_count IS NULL OR f.row_count <> s.row_count OR f.rehash_failures > 0
            OR f.root_hash IS DISTINCT FROM s.root_hash)
    UNION ALL
    -- Rows written into a sealed day of a clinic that had no seal that day (a backdated insert by the owner role).
    SELECT f.scope, f.tenant_id, f.day, 'unsealed_rows'
      FROM f
     WHERE NOT EXISTS (SELECT 1 FROM ops.audit_seals s
                        WHERE s.scope = f.scope AND s.tenant_id IS NOT DISTINCT FROM f.tenant_id AND s.day = f.day);
$$;
REVOKE ALL ON FUNCTION ops.verify_audit_seals(date, date) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.verify_audit_seals(date, date) IS
    'V2-13 13-04 (P2-11): recomputes every unpurged seal of the IST days p_from..p_to: seal hash, chain link, row count, each row hash and the root. Returns one row per problem (seal_hash, chain, rows_missing, row_count, row_hash, root_hash, unsealed_rows); none = intact. postgres only.';

-- 5. The seal job ------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.audit_seal_run(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    -- 13-05a: a day is sealed once it closed over two hours ago (a transaction open across midnight has committed by then).
    v_today date := private.ist_day(p_now - INTERVAL '2 hours');
    v_day date;
    v_sealed integer := 0;
    v_checked integer;
    v_bad jsonb;
    v_mismatches integer;
BEGIN
    -- Catch up: every closed day of the last 31 (a missed night is sealed the next night).
    FOR v_day IN SELECT g::date FROM generate_series(v_today - 31, v_today - 1, INTERVAL '1 day') g LOOP
        v_sealed := v_sealed + ops.seal_audit_day(v_day);
    END LOOP;
    SELECT count(*) INTO v_checked FROM ops.audit_seals s WHERE s.day BETWEEN v_today - 7 AND v_today - 1 AND s.purged_at IS NULL;
    SELECT coalesce(jsonb_agg(jsonb_build_object('scope', v.scope, 'tenant_id', v.tenant_id, 'day', v.day, 'problem', v.problem)
                              ORDER BY v.day, v.scope, v.tenant_id), '[]'::jsonb),
           count(*)
      INTO v_bad, v_mismatches
      FROM ops.verify_audit_seals(v_today - 7, v_today - 1) v;
    INSERT INTO ops.audit_seal_checks (from_day, to_day, seals_checked, mismatches, details)
    VALUES (v_today - 7, v_today - 1, v_checked, v_mismatches, v_bad);
    RETURN jsonb_build_object('sealed', v_sealed, 'checked', v_checked, 'mismatches', v_mismatches);
END;
$$;
REVOKE ALL ON FUNCTION private.audit_seal_run(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_seal_system(p_now timestamptz)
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
    IF p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '3 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN private.audit_seal_run(least(p_now, now()));
END;
$$;
REVOKE ALL ON FUNCTION public.audit_seal_system(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_seal_system(timestamptz) TO service_role;
COMMENT ON FUNCTION public.audit_seal_system(timestamptz) IS
    'V2-13 13-04: the audit.seal job''s entry (service role, no session): seals every closed IST day of the last 31 not yet sealed, verifies the last 7 sealed days and records the outcome in ops.audit_seal_checks. Never seals the current IST day (p_now is capped at now()). Returns {sealed, checked, mismatches}.';

CREATE FUNCTION ops.enqueue_audit_seal()
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT ops.enqueue_job('audit.seal', NULL, '{}'::jsonb,
                           'audit-seal:' || to_char(private.ist_day(now()), 'YYYYMMDD'), now(), 3);
$$;
REVOKE ALL ON FUNCTION ops.enqueue_audit_seal() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_audit_seal() IS
    'V2-13 13-04: enqueues the audit.seal job of the IST day (dedupe audit-seal:<YYYYMMDD IST>, no tenant, 3 attempts). pg_cron audit-seal at 19:00 UTC (00:30 IST). postgres only.';

SELECT cron.schedule('audit-seal', '0 19 * * *', 'select ops.enqueue_audit_seal()');

-- Alert rule and readiness flag: the newest verification found a mismatch.
CREATE FUNCTION ops.alert_rule_audit_seal_mismatch(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH c AS (SELECT k.* FROM ops.audit_seal_checks k ORDER BY k.checked_at DESC, k.id DESC LIMIT 1)
    SELECT coalesce((SELECT c.mismatches > 0 FROM c), false),
           jsonb_build_object('checked_at', (SELECT ops.utc_text(c.checked_at) FROM c),
                              'mismatches', (SELECT c.mismatches FROM c),
                              'seals', (SELECT jsonb_path_query_array(c.details, '$[*] ? (@.problem != null)') FROM c));
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_audit_seal_mismatch(jsonb) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO ops.alert_rules (rule, severity, fn, enabled, cooldown_minutes, params, description)
VALUES ('audit_seal_mismatch', 'critical', 'ops.alert_rule_audit_seal_mismatch', true, 1440, '{}'::jsonb,
        'The newest audit seal verification found a changed, missing or unsealed audit row (P2-11).');

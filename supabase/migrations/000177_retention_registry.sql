-- V2-13 13-01 (P1-17, C28, D-1, D-3; 12B FF-2): the retention registry, its executors and the daily sweep.
--
-- 1. private.retention_rules: one row per rule of the adopted schedule (DATA_HANDLING §5, 13-PLAN "Retention schedule"): key, category,
--    horizon, legal basis, the executor (a named private function, never SQL text), mode dry_run|live, the proposer and the approval
--    (approved_run_id names the reviewed dry run). Seeded all dry_run, proposed by this migration. Only platform.approve_retention_rule
--    (000179) makes a rule live; platform.suspend_retention_rule puts it back.
-- 2. public.tenant_retention_settings: the clinic's clinical retention in years (3..10, default 7; C29 floor 3); read by members with
--    privacy:request, set by the owner through public.retention_settings_set (000178).
-- 3. ops.retention_runs: one row per rule run (counts only: tenants, rows, objects; never a patient id). The sweep keeps one run per
--    rule and IST day (source sweep) and resumes it batch by batch.
-- 4. Executors private.ret_<rule>(p_mode, p_now, p_batch): one function per rule, one WHERE for both modes. dry_run counts the whole
--    candidate set and changes nothing; live processes at most p_batch rows selected FOR UPDATE SKIP LOCKED and refuses to run unless
--    private.retention_active() (only private.retention_execute sets it, and only for an approved live rule).
-- 5. private.retention_execute(rule, mode, now, batch): the single entry point; private.retention_sweep_step(now, batch): one batch of
--    the next unfinished run of the day; public.retention_sweep_system (service role) for the retention.sweep job (pg_cron
--    retention-sweep 20:30 UTC = 02:00 IST, dedupe retention-sweep:<IST day>); platform.retention_dry_run_all (platform admin) runs
--    every rule in dry_run now and returns the run ids.
-- 6. Moved here (no rule runs twice): rate_limit_buckets 1 d, idempotency_keys 24 h, error_events (now 30 d) leave ops.cleanup;
--    ops.ai_housekeeping (reservations, ai_calls 90 d rollup) and its schedule are replaced by rules. Until a platform admin approves
--    these rules they only count (PO action after deploy).
-- 7. patients gain anonymised_at and files_purged_at (set by the horizon rules, 000179).

-- 1. Registry --------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE private.retention_rules (
    key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{3,48}$'),
    sort integer NOT NULL UNIQUE,
    category text NOT NULL CHECK (category IN ('clinical', 'billing', 'identity', 'communications', 'consent', 'share_tokens',
                                               'ai_metadata', 'command_replay', 'rate_limits', 'clinic_audit', 'platform_logs',
                                               'error_events', 'removed_staff', 'backups')),
    description text NOT NULL,
    horizon interval,
    horizon_note text NOT NULL,
    basis text NOT NULL,
    action text NOT NULL CHECK (action IN ('delete', 'anonymise', 'null_columns', 'delete_objects', 'keep', 'external')),
    executor regprocedure NOT NULL,
    mode text NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('dry_run', 'live')),
    proposed_by text NOT NULL,
    approved_run_id uuid,
    approved_by uuid,
    approved_at timestamptz,
    approval_note text,
    housekeeping boolean NOT NULL DEFAULT false,
    CHECK ((mode = 'live') = (approved_run_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
REVOKE ALL ON private.retention_rules FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.retention_rules IS
    'V2-13 13-01 (P1-17, C28): the retention registry, the only list the sweep reads. A live rule names the approved dry run (approved_run_id) and its approver (<> proposed_by). housekeeping = in the D-3 set approved at the V2-13 gate. postgres only.';

-- 2. Clinic setting ----------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.tenant_retention_settings (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
    clinical_years integer NOT NULL DEFAULT 7 CHECK (clinical_years BETWEEN 3 AND 10),
    updated_by uuid REFERENCES auth.users (id),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tenant_retention_settings_updated_by ON public.tenant_retention_settings (updated_by);
ALTER TABLE public.tenant_retention_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_retention_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.tenant_retention_settings TO authenticated;
GRANT SELECT ON public.tenant_retention_settings TO service_role;
COMMENT ON TABLE public.tenant_retention_settings IS
    'V2-13 13-01 (D-1, C29): the clinic''s clinical-record retention in years after the last visit (3..10, default 7 when no row). Written only by public.retention_settings_set (owner); read by members with privacy:request (policy in 000178).';

-- The clinic's clinical years (7 when unset).
CREATE FUNCTION private.clinical_years(p_tenant uuid)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((SELECT s.clinical_years FROM public.tenant_retention_settings s WHERE s.tenant_id = p_tenant), 7);
$$;
REVOKE ALL ON FUNCTION private.clinical_years(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 3. Runs --------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.retention_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_key text NOT NULL REFERENCES private.retention_rules (key),
    mode text NOT NULL CHECK (mode IN ('dry_run', 'live')),
    source text NOT NULL CHECK (source IN ('sweep', 'manual')),
    run_day date NOT NULL,
    as_of timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed', 'cancelled')),
    tenant_count integer NOT NULL DEFAULT 0,
    row_count bigint NOT NULL DEFAULT 0,
    object_count bigint NOT NULL DEFAULT 0,
    batches integer NOT NULL DEFAULT 0,
    requested_by uuid,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    error_code text CHECK (char_length(error_code) <= 64)
);
CREATE UNIQUE INDEX retention_runs_sweep_day ON ops.retention_runs (rule_key, run_day) WHERE source = 'sweep';
CREATE INDEX retention_runs_open ON ops.retention_runs (run_day, status) WHERE status = 'running';
CREATE INDEX retention_runs_rule_started ON ops.retention_runs (rule_key, started_at DESC);
REVOKE ALL ON ops.retention_runs FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.retention_runs IS
    'V2-13 13-01: one row per retention rule run: mode, source (sweep: one per rule and IST day, resumed batch by batch; manual: platform.retention_dry_run_all), the instant the rule was evaluated at (as_of) and counts only (tenants, rows, objects); tenant_count of a live run sums its batches. No patient ids. postgres only.';

-- 4. Patient lifecycle columns -------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.patients ADD COLUMN anonymised_at timestamptz;
ALTER TABLE public.patients ADD COLUMN files_purged_at timestamptz;
COMMENT ON COLUMN public.patients.anonymised_at IS 'V2-13: set when the patient_identity_horizon rule anonymised the identity columns (name, phone, address, ids, guardian, DOB -> year).';
COMMENT ON COLUMN public.patients.files_purged_at IS 'V2-13: set when the clinical_files_horizon rule queued the patient''s storage objects for deletion.';

-- 5. Storage deletion queue (D-8; the job is added in 000179) ------------------------------------------------------------------------------------
CREATE TABLE ops.storage_deletions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket text NOT NULL CHECK (bucket IN ('prescriptions', 'clinic-records')),
    path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 1024),
    tenant_id uuid,
    reason text NOT NULL CHECK (reason ~ '^[a-z0-9_.:-]{1,64}$'),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    claimed_at timestamptz,
    done_at timestamptz,
    last_error text CHECK (char_length(last_error) <= 64),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bucket, path)
);
CREATE INDEX storage_deletions_pending ON ops.storage_deletions (created_at) WHERE status IN ('pending', 'processing');
REVOKE ALL ON ops.storage_deletions FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.storage_deletions IS
    'V2-13 13-01/13-03 (D-8): storage objects queued for deletion by retention and erasure executors (unique per bucket and path, so a rerun queues nothing new). The storage.delete job deletes them through the Storage API (404 = done). postgres only.';

-- 6. Executor helpers --------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.retention_check(p_mode text, p_now timestamptz, p_batch integer)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
    IF p_mode IS NULL OR p_mode NOT IN ('dry_run', 'live') OR p_now IS NULL OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 10000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_mode = 'live' AND NOT private.retention_active() THEN
        RAISE EXCEPTION 'RETENTION_LIVE_REFUSED' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.retention_check(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.retention_check(text, timestamptz, integer) IS
    'V2-13 13-01: the first statement of every executor: valid mode/now/batch, and live only inside private.retention_execute (RETENTION_LIVE_REFUSED otherwise).';

CREATE FUNCTION private.retention_result(p_rows bigint, p_tenants bigint, p_objects bigint, p_more boolean)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT jsonb_build_object('rows', coalesce(p_rows, 0), 'tenants', coalesce(p_tenants, 0), 'objects', coalesce(p_objects, 0),
                              'more', coalesce(p_more, false));
$$;
REVOKE ALL ON FUNCTION private.retention_result(bigint, bigint, bigint, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- The clinical horizon of every patient (13-PLAN schedule, D-1, C-1): the clinic's years after the last visit (or registration when
-- there is none); a patient under 18 at that visit is kept until their 21st birthday as well; a patient with invoices is kept until
-- 8 years after the newest invoice (billing basis, GST/IT), so the identity never disappears before the statutory billing record.
CREATE FUNCTION private.patient_horizons(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, patient_id uuid, horizon_at timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT p.tenant_id, p.id,
           greatest(
               coalesce(v.last_visit, p.created_at) + make_interval(years => private.clinical_years(p.tenant_id)),
               CASE
                   WHEN coalesce(p.date_of_birth, (p.created_at - make_interval(years => p.age))::date) IS NULL THEN NULL
                   WHEN coalesce(v.last_visit, p.created_at)
                        < (coalesce(p.date_of_birth, (p.created_at - make_interval(years => p.age))::date) + INTERVAL '18 years')
                       THEN (coalesce(p.date_of_birth, (p.created_at - make_interval(years => p.age))::date) + INTERVAL '21 years')::timestamptz
               END,
               i.last_invoice + INTERVAL '8 years'
           )
      FROM public.patients p
      LEFT JOIN LATERAL (
          SELECT max(greatest(coalesce(x.scheduled_at, x.created_at), x.created_at)) AS last_visit
            FROM public.visits x WHERE x.tenant_id = p.tenant_id AND x.patient_id = p.id
      ) v ON true
      LEFT JOIN LATERAL (
          SELECT max(y.created_at) AS last_invoice FROM public.invoices y WHERE y.tenant_id = p.tenant_id AND y.patient_id = p.id
      ) i ON true;
$$;
REVOKE ALL ON FUNCTION private.patient_horizons(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.patient_horizons(timestamptz) IS
    'V2-13 13-01 (D-1, C29): per patient, the instant the clinical record reaches its horizon: greatest(last visit (or registration) + the clinic''s clinical years, the 21st birthday when under 18 at the last visit (DOB, else registration minus age), newest invoice + 8 years).';

-- 7. Executors -----------------------------------------------------------------------------------------------------------------------------------
-- Clinical files: the patient's prescription PDFs, referral letters and uploaded documents are queued for deletion at the horizon.
CREATE FUNCTION private.ret_clinical_files_horizon(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
    v_objects bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        WITH c AS (
            SELECT h.tenant_id, h.patient_id
              FROM private.patient_horizons(p_now) h
              JOIN public.patients p ON p.id = h.patient_id
             WHERE h.horizon_at <= p_now AND p.files_purged_at IS NULL
        ), o AS (
            SELECT 1 FROM c JOIN public.prescriptions r ON r.tenant_id = c.tenant_id AND r.patient_id = c.patient_id WHERE r.pdf_storage_path IS NOT NULL
            UNION ALL
            SELECT 1 FROM c JOIN public.referrals r ON r.tenant_id = c.tenant_id AND r.patient_id = c.patient_id WHERE r.pdf_storage_path IS NOT NULL
            UNION ALL
            SELECT 1 FROM c JOIN public.patient_documents d ON d.tenant_id = c.tenant_id AND d.patient_id = c.patient_id
        )
        SELECT (SELECT count(*) FROM c), (SELECT count(DISTINCT c.tenant_id) FROM c), (SELECT count(*) FROM o)
          INTO v_rows, v_tenants, v_objects;
        RETURN private.retention_result(v_rows, v_tenants, v_objects, false);
    END IF;

    CREATE TEMP TABLE IF NOT EXISTS ret_batch (tenant_id uuid, patient_id uuid) ON COMMIT DROP;
    TRUNCATE ret_batch;
    INSERT INTO ret_batch
    SELECT p.tenant_id, p.id
      FROM public.patients p
     WHERE p.files_purged_at IS NULL
       AND p.id IN (SELECT h.patient_id FROM private.patient_horizons(p_now) h WHERE h.horizon_at <= p_now)
     ORDER BY p.id
     LIMIT p_batch
       FOR UPDATE OF p SKIP LOCKED;

    WITH o AS (
        SELECT 'prescriptions'::text AS bucket, r.pdf_storage_path AS path, r.tenant_id
          FROM ret_batch b JOIN public.prescriptions r ON r.tenant_id = b.tenant_id AND r.patient_id = b.patient_id
         WHERE r.pdf_storage_path IS NOT NULL
        UNION ALL
        SELECT 'clinic-records', r.pdf_storage_path, r.tenant_id
          FROM ret_batch b JOIN public.referrals r ON r.tenant_id = b.tenant_id AND r.patient_id = b.patient_id
         WHERE r.pdf_storage_path IS NOT NULL
        UNION ALL
        SELECT 'clinic-records', d.storage_path, d.tenant_id
          FROM ret_batch b JOIN public.patient_documents d ON d.tenant_id = b.tenant_id AND d.patient_id = b.patient_id
    ), ins AS (
        INSERT INTO ops.storage_deletions (bucket, path, tenant_id, reason)
        SELECT o.bucket, o.path, o.tenant_id, 'retention:clinical_files_horizon' FROM o
         -- 13-05a (A-8): only a path under the clinic's own prefix is ever queued (legacy rows are not trusted).
         WHERE o.path ~ ('^(tenants/)?' || o.tenant_id::text || '/[A-Za-z0-9_./-]+$') AND o.path !~ '\.\.'
        ON CONFLICT (bucket, path) DO NOTHING
        RETURNING 1
    )
    SELECT count(*) INTO v_objects FROM ins;

    UPDATE public.patients p SET files_purged_at = p_now FROM ret_batch b WHERE p.id = b.patient_id AND p.tenant_id = b.tenant_id;
    SELECT count(*), count(DISTINCT b.tenant_id) INTO v_rows, v_tenants FROM ret_batch b;
    RETURN private.retention_result(v_rows, v_tenants, v_objects, v_rows = p_batch);
END;
$$;

-- Patient identity: anonymised at the horizon (C-1: identity columns only; sealed clinical rows are not changed).
CREATE FUNCTION private.ret_patient_identity_horizon(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT p.tenant_id) INTO v_rows, v_tenants
          FROM public.patients p
         WHERE p.anonymised_at IS NULL
           AND p.id IN (SELECT h.patient_id FROM private.patient_horizons(p_now) h WHERE h.horizon_at <= p_now);
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;

    WITH c AS (
        SELECT p.id, p.tenant_id
          FROM public.patients p
         WHERE p.anonymised_at IS NULL
           AND p.id IN (SELECT h.patient_id FROM private.patient_horizons(p_now) h WHERE h.horizon_at <= p_now)
         ORDER BY p.id
         LIMIT p_batch
           FOR UPDATE OF p SKIP LOCKED
    ), u AS (
        UPDATE public.patients p
           SET full_name = 'Erased patient',
               phone = '',
               address = NULL,
               abha_id = NULL,
               national_health_id = NULL,
               hfr_facility_id = NULL,
               emergency_contact = NULL,
               guardian_name = NULL,
               guardian_phone = NULL,
               guardian_relationship = NULL,
               date_of_birth = CASE WHEN p.date_of_birth IS NULL THEN NULL ELSE date_trunc('year', p.date_of_birth)::date END,
               erasure_reason = NULL,
               status = 'erased',
               erased_at = coalesce(p.erased_at, p_now),
               anonymised_at = p_now
          FROM c
         WHERE p.id = c.id
        RETURNING p.tenant_id, p.id
    ), r AS (
        INSERT INTO private.restricted_patients (tenant_id, patient_id, reason, restricted_at)
        SELECT u.tenant_id, u.id, 'retention:patient_identity_horizon', p_now FROM u
        ON CONFLICT (tenant_id, patient_id) DO NOTHING
        RETURNING 1
    )
    SELECT count(*), count(DISTINCT u.tenant_id) INTO v_rows, v_tenants FROM u;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Billing: invoices carry no identity columns (only patient_id); their linkage is removed when the identity is anonymised, which
-- patient_horizons never schedules before 8 years after the newest invoice. The rule reports the invoices past 8 years and keeps them.
CREATE FUNCTION private.ret_billing_8y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'live' THEN
        RETURN private.retention_result(0, 0, 0, false);
    END IF;
    SELECT count(*), count(DISTINCT i.tenant_id) INTO v_rows, v_tenants
      FROM public.invoices i WHERE i.created_at < p_now - INTERVAL '8 years';
    RETURN private.retention_result(v_rows, v_tenants, 0, false);
END;
$$;

-- Communications: queue rows (terminal) and appointment reminders older than 12 months.
CREATE FUNCTION private.ret_communications_12m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint := 0;
    v_tenants bigint := 0;
    v_n bigint;
    v_t bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT x.tenant_id) INTO v_n, v_t FROM (
            SELECT r.tenant_id FROM public.appointment_reminders r WHERE r.created_at < p_now - INTERVAL '12 months'
            UNION ALL
            SELECT q.tenant_id FROM public.communication_queue q
             WHERE q.created_at < p_now - INTERVAL '12 months'
               AND q.status IN ('sent', 'delivered', 'read', 'failed', 'cancelled', 'dead_letter')
               -- 13-05a (dry-run review): the same set as the live branch (a row a newer reminder still references stays).
               AND NOT EXISTS (SELECT 1 FROM public.appointment_reminders r
                                WHERE r.queue_id = q.id AND r.created_at >= p_now - INTERVAL '12 months')
        ) x;
        RETURN private.retention_result(v_n, v_t, 0, false);
    END IF;

    -- Reminders first (they reference queue rows).
    WITH c AS (
        SELECT r.id FROM public.appointment_reminders r WHERE r.created_at < p_now - INTERVAL '12 months'
         ORDER BY r.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.appointment_reminders r USING c WHERE r.id = c.id RETURNING r.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_n, v_t FROM d;
    v_rows := v_n;
    v_tenants := v_t;
    IF v_rows < p_batch THEN
        WITH c AS (
            SELECT q.id FROM public.communication_queue q
             WHERE q.created_at < p_now - INTERVAL '12 months'
               AND q.status IN ('sent', 'delivered', 'read', 'failed', 'cancelled', 'dead_letter')
               AND NOT EXISTS (SELECT 1 FROM public.appointment_reminders r WHERE r.queue_id = q.id)
             ORDER BY q.id LIMIT p_batch - v_rows FOR UPDATE SKIP LOCKED
        ), d AS (
            DELETE FROM public.communication_queue q USING c WHERE q.id = c.id RETURNING q.tenant_id
        )
        SELECT count(*), count(DISTINCT d.tenant_id) INTO v_n, v_t FROM d;
        v_rows := v_rows + v_n;
        v_tenants := v_tenants + v_t;
    END IF;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Communications PHI (05b N-4): the phone, parameters and error text of terminal rows are nulled 30 days after the last change.
CREATE FUNCTION private.ret_communications_phi_30d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT q.tenant_id) INTO v_rows, v_tenants
          FROM public.communication_queue q
         WHERE q.updated_at < p_now - INTERVAL '30 days'
           AND q.status IN ('sent', 'delivered', 'read', 'failed', 'cancelled', 'dead_letter')
           AND (q.recipient_phone IS NOT NULL OR q.template_params <> '{}'::jsonb OR q.error_message IS NOT NULL OR q.metadata IS NOT NULL);
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT q.id FROM public.communication_queue q
         WHERE q.updated_at < p_now - INTERVAL '30 days'
           AND q.status IN ('sent', 'delivered', 'read', 'failed', 'cancelled', 'dead_letter')
           AND (q.recipient_phone IS NOT NULL OR q.template_params <> '{}'::jsonb OR q.error_message IS NOT NULL OR q.metadata IS NOT NULL)
         ORDER BY q.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE public.communication_queue q
           SET recipient_phone = NULL, template_params = '{}'::jsonb, error_message = NULL, metadata = NULL
          FROM c WHERE q.id = c.id
        RETURNING q.tenant_id
    )
    SELECT count(*), count(DISTINCT u.tenant_id) INTO v_rows, v_tenants FROM u;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_notifications_12m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT n.tenant_id) INTO v_rows, v_tenants
          FROM public.in_app_notifications n WHERE n.created_at < p_now - INTERVAL '12 months';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT n.id FROM public.in_app_notifications n WHERE n.created_at < p_now - INTERVAL '12 months'
         ORDER BY n.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.in_app_notifications n USING c WHERE n.id = c.id RETURNING n.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Consent proof: kept for the life of the record + 1 year (the tombstone after erasure); deleted a year after anonymisation.
CREATE FUNCTION private.ret_consent_records_1y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT c.tenant_id) INTO v_rows, v_tenants
          FROM public.consent_records c JOIN public.patients p ON p.id = c.patient_id AND p.tenant_id = c.tenant_id
         WHERE p.anonymised_at < p_now - INTERVAL '1 year';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT c.id FROM public.consent_records c JOIN public.patients p ON p.id = c.patient_id AND p.tenant_id = c.tenant_id
         WHERE p.anonymised_at < p_now - INTERVAL '1 year'
         ORDER BY c.id LIMIT p_batch FOR UPDATE OF c SKIP LOCKED
    ), d AS (
        DELETE FROM public.consent_records r USING c WHERE r.id = c.id RETURNING r.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_share_tokens_30d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT t.tenant_id) INTO v_rows, v_tenants
          FROM public.document_share_tokens t
         WHERE least(t.expires_at, coalesce(t.revoked_at, 'infinity'::timestamptz)) < p_now - INTERVAL '30 days';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT t.id FROM public.document_share_tokens t
         WHERE least(t.expires_at, coalesce(t.revoked_at, 'infinity'::timestamptz)) < p_now - INTERVAL '30 days'
         ORDER BY t.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.document_share_tokens t USING c WHERE t.id = c.id RETURNING t.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- AI metadata (AI §4.7, 12B FF-2): detail rows live 90 days, then only the platform aggregate (no tenant or user id) keeps them.
CREATE FUNCTION private.ret_ai_calls_90d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT c.tenant_id) INTO v_rows, v_tenants
          FROM public.ai_calls c WHERE c.created_at < p_now - INTERVAL '90 days';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT c.id FROM public.ai_calls c WHERE c.created_at < p_now - INTERVAL '90 days'
         ORDER BY c.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), gone AS (
        DELETE FROM public.ai_calls x USING c WHERE x.id = c.id
        RETURNING x.tenant_id, x.created_at, x.feature, x.model, x.input_tokens, x.output_tokens, x.cost_estimate_paise
    ), agg AS (
        SELECT to_char(g.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS period, g.feature::text AS feature, g.model::text AS model,
               count(*) AS calls, sum(g.input_tokens + g.output_tokens) AS tokens, sum(g.cost_estimate_paise) AS cost_paise
          FROM gone g GROUP BY 1, 2, 3
    ), ins AS (
        INSERT INTO ops.ai_usage_platform_monthly AS p (period, feature, model, calls, tokens, cost_paise)
        SELECT a.period, a.feature, a.model, a.calls, a.tokens, a.cost_paise FROM agg a
        ON CONFLICT (period, feature, model) DO UPDATE
            SET calls = p.calls + excluded.calls, tokens = p.tokens + excluded.tokens,
                cost_paise = p.cost_paise + excluded.cost_paise, updated_at = now()
        RETURNING 1
    )
    SELECT (SELECT count(*) FROM gone), (SELECT count(DISTINCT g.tenant_id) FROM gone g) INTO v_rows, v_tenants;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_ai_usage_monthly_13m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
    v_cutoff text := to_char((p_now - INTERVAL '13 months') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT u.tenant_id) INTO v_rows, v_tenants FROM public.ai_usage_monthly u WHERE u.period < v_cutoff;
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT u.ctid AS row_ref FROM public.ai_usage_monthly u WHERE u.period < v_cutoff
         ORDER BY u.tenant_id, u.period, u.feature LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.ai_usage_monthly u WHERE u.ctid IN (SELECT c.row_ref FROM c) RETURNING u.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Expired reservations stopped counting at expires_at (AI §4.6); a minute's margin keeps a commit racing its expiry deterministic.
CREATE FUNCTION private.ret_ai_reservations_expired(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT r.tenant_id) INTO v_rows, v_tenants
          FROM public.ai_quota_reservations r WHERE r.expires_at < p_now - INTERVAL '1 minute';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT r.id FROM public.ai_quota_reservations r WHERE r.expires_at < p_now - INTERVAL '1 minute'
         ORDER BY r.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.ai_quota_reservations r USING c WHERE r.id = c.id RETURNING r.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_command_results_30d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT c.tenant_id) INTO v_rows, v_tenants
          FROM private.command_results c WHERE c.created_at < p_now - INTERVAL '30 days';
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT c.ctid AS row_ref FROM private.command_results c WHERE c.created_at < p_now - INTERVAL '30 days'
         ORDER BY c.created_at LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM private.command_results r WHERE r.ctid IN (SELECT c.row_ref FROM c) RETURNING r.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_rate_limit_buckets_1d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM private.rate_limit_buckets b WHERE b.window_start < p_now - INTERVAL '1 day';
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT b.ctid AS row_ref FROM private.rate_limit_buckets b WHERE b.window_start < p_now - INTERVAL '1 day'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM private.rate_limit_buckets b WHERE b.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_idempotency_keys_24h(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM private.idempotency_keys k WHERE k.created_at < p_now - INTERVAL '24 hours';
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT k.ctid AS row_ref FROM private.idempotency_keys k WHERE k.created_at < p_now - INTERVAL '24 hours'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM private.idempotency_keys k WHERE k.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_api_key_usage_13m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT u.tenant_id) INTO v_rows, v_tenants
          FROM public.api_key_usage_daily u WHERE u.date < (p_now - INTERVAL '13 months')::date;
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT u.ctid AS row_ref FROM public.api_key_usage_daily u WHERE u.date < (p_now - INTERVAL '13 months')::date
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.api_key_usage_daily u WHERE u.ctid IN (SELECT c.row_ref FROM c) RETURNING u.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_rows, v_tenants FROM d;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Error events (no PHI by design): 30 days after the last occurrence, with the overflow counters.
CREATE FUNCTION private.ret_error_events_30d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT (SELECT count(*) FROM ops.error_events e WHERE e.last_seen < p_now - INTERVAL '30 days')
             + (SELECT count(*) FROM ops.error_event_overflow o WHERE o.day < ((p_now - INTERVAL '30 days') AT TIME ZONE 'UTC')::date)
          INTO v_rows;
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT e.id FROM ops.error_events e WHERE e.last_seen < p_now - INTERVAL '30 days'
         ORDER BY e.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM ops.error_events e USING c WHERE e.id = c.id RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    IF v_rows < p_batch THEN
        WITH c AS (
            SELECT o.ctid AS row_ref FROM ops.error_event_overflow o
             WHERE o.day < ((p_now - INTERVAL '30 days') AT TIME ZONE 'UTC')::date
             LIMIT p_batch - v_rows FOR UPDATE SKIP LOCKED
        ), d AS (
            DELETE FROM ops.error_event_overflow o WHERE o.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
        )
        SELECT v_rows + count(*) INTO v_rows FROM d;
    END IF;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

-- Audit (D-7): whole sealed IST days past the horizon are deleted, and their seals marked purged; an unsealed day is never deleted.
CREATE FUNCTION private.ret_audit_days(p_scope text, p_horizon interval, p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_cut date := private.ist_day(p_now - p_horizon);
    v_day date;
    v_rows bigint := 0;
    v_tenants bigint := 0;
    v_n bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        IF p_scope = 'clinic' THEN
            SELECT count(*), count(DISTINCT a.tenant_id) INTO v_rows, v_tenants
              FROM public.audit_logs a
             WHERE a.occurred_at < private.ist_day_start(v_cut)
               AND EXISTS (SELECT 1 FROM ops.audit_seals s WHERE s.scope = 'clinic' AND s.tenant_id = a.tenant_id
                              AND s.day = private.ist_day(a.occurred_at) AND s.purged_at IS NULL);
        ELSE
            SELECT count(*) INTO v_rows
              FROM public.platform_audit_log a
             WHERE a.occurred_at < private.ist_day_start(v_cut)
               AND EXISTS (SELECT 1 FROM ops.audit_seals s WHERE s.scope = 'platform'
                              AND s.day = private.ist_day(a.occurred_at) AND s.purged_at IS NULL);
        END IF;
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;

    -- Live: one sealed day at a time (oldest first), the seal rows locked so two runners never purge the same day.
    FOR v_day IN
        SELECT DISTINCT s.day FROM ops.audit_seals s
         WHERE s.scope = p_scope AND s.day < v_cut AND s.purged_at IS NULL
         ORDER BY s.day
    LOOP
        EXIT WHEN v_rows >= p_batch;
        CONTINUE WHEN NOT EXISTS (
            SELECT 1 FROM ops.audit_seals s WHERE s.scope = p_scope AND s.day = v_day AND s.purged_at IS NULL
        );
        -- 13-05a: another runner holding this day's seals: skip the day (it purges it).
        CONTINUE WHEN NOT EXISTS (
            SELECT 1 FROM ops.audit_seals s WHERE s.scope = p_scope AND s.day = v_day AND s.purged_at IS NULL FOR UPDATE SKIP LOCKED
        );
        IF p_scope = 'clinic' THEN
            WITH sealed AS (
                SELECT s.id, s.tenant_id FROM ops.audit_seals s
                 WHERE s.scope = 'clinic' AND s.day = v_day AND s.purged_at IS NULL FOR UPDATE SKIP LOCKED
            ), d AS (
                DELETE FROM public.audit_logs a USING sealed
                 WHERE a.tenant_id = sealed.tenant_id
                   AND a.occurred_at >= private.ist_day_start(v_day) AND a.occurred_at < private.ist_day_start(v_day + 1)
                RETURNING a.tenant_id
            ), m AS (
                UPDATE ops.audit_seals s SET purged_at = p_now FROM sealed WHERE s.id = sealed.id RETURNING s.tenant_id
            )
            SELECT (SELECT count(*) FROM d), v_tenants + (SELECT count(*) FROM m) INTO v_n, v_tenants;
        ELSE
            WITH sealed AS (
                SELECT s.id FROM ops.audit_seals s
                 WHERE s.scope = 'platform' AND s.day = v_day AND s.purged_at IS NULL FOR UPDATE SKIP LOCKED
            ), d AS (
                DELETE FROM public.platform_audit_log a
                 WHERE EXISTS (SELECT 1 FROM sealed)
                   AND a.occurred_at >= private.ist_day_start(v_day) AND a.occurred_at < private.ist_day_start(v_day + 1)
                RETURNING 1
            ), m AS (
                UPDATE ops.audit_seals s SET purged_at = p_now FROM sealed WHERE s.id = sealed.id RETURNING 1
            )
            SELECT (SELECT count(*) FROM d) INTO v_n;
        END IF;
        v_rows := v_rows + v_n;
    END LOOP;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows >= p_batch);
END;
$$;

CREATE FUNCTION private.ret_audit_logs_3y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT private.ret_audit_days('clinic', INTERVAL '3 years', p_mode, p_now, p_batch);
$$;

CREATE FUNCTION private.ret_platform_audit_1y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT private.ret_audit_days('platform', INTERVAL '1 year', p_mode, p_now, p_batch);
$$;

-- Removed staff: the profile of a member removed over a year ago is anonymised (actor ids stay on audit and clinical rows).
CREATE FUNCTION private.ret_removed_staff_1y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*), count(DISTINCT m.tenant_id) INTO v_rows, v_tenants
          FROM public.memberships m
         WHERE m.status = 'removed' AND m.removed_at < p_now - INTERVAL '1 year'
           AND (m.full_name IS NOT NULL OR m.phone IS NOT NULL OR m.qualifications IS NOT NULL
                OR m.medical_council_reg_no IS NOT NULL OR m.signature_url IS NOT NULL);
        RETURN private.retention_result(v_rows, v_tenants, 0, false);
    END IF;
    WITH c AS (
        SELECT m.id FROM public.memberships m
         WHERE m.status = 'removed' AND m.removed_at < p_now - INTERVAL '1 year'
           AND (m.full_name IS NOT NULL OR m.phone IS NOT NULL OR m.qualifications IS NOT NULL
                OR m.medical_council_reg_no IS NOT NULL OR m.signature_url IS NOT NULL)
         ORDER BY m.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE public.memberships m
           SET full_name = NULL, phone = NULL, qualifications = NULL, medical_council_reg_no = NULL, signature_url = NULL,
               availability_schedule = NULL
          FROM c WHERE m.id = c.id
        RETURNING m.tenant_id
    )
    SELECT count(*), count(DISTINCT u.tenant_id) INTO v_rows, v_tenants FROM u;
    RETURN private.retention_result(v_rows, v_tenants, 0, v_rows = p_batch);
END;
$$;

-- Backups live outside the database (FT-02 dumps, PITR: 30 days rolling by bucket lifecycle); the rule records the category.
CREATE FUNCTION private.ret_backups_30d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    RETURN private.retention_result(0, 0, 0, false);
END;
$$;

DO $$
DECLARE
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY[
        'ret_clinical_files_horizon', 'ret_patient_identity_horizon', 'ret_billing_8y', 'ret_communications_12m',
        'ret_communications_phi_30d', 'ret_notifications_12m', 'ret_consent_records_1y', 'ret_share_tokens_30d', 'ret_ai_calls_90d',
        'ret_ai_usage_monthly_13m', 'ret_ai_reservations_expired', 'ret_command_results_30d', 'ret_rate_limit_buckets_1d',
        'ret_idempotency_keys_24h', 'ret_api_key_usage_13m', 'ret_error_events_30d', 'ret_audit_logs_3y', 'ret_platform_audit_1y',
        'ret_removed_staff_1y', 'ret_backups_30d']
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION private.%I(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role', f);
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION private.ret_audit_days(text, interval, text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

-- 8. Seed (all dry_run, proposed by this migration; D-1 schedule) ---------------------------------------------------------------------------------
INSERT INTO private.retention_rules (key, sort, category, description, horizon, horizon_note, basis, action, executor, proposed_by, housekeeping) VALUES
    ('clinical_files_horizon', 10, 'clinical', 'Prescription PDFs, referral letters and uploaded documents of a patient past the clinical horizon are queued for deletion from Storage.',
     INTERVAL '7 years', '7 years after the last visit (clinic setting 3..10); under 18 at the last visit: also not before the 21st birthday; not before 8 years after the newest invoice',
     'IMC (Professional Conduct) Regulations 2002 reg. 1.3.1 (floor 3 years); DPDP Act s.8(7)', 'delete_objects',
     'private.ret_clinical_files_horizon(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('patient_identity_horizon', 20, 'identity', 'The patient row is anonymised at the clinical horizon (name, phone, address, ids, guardian; date of birth kept as the year); de-identified clinical rows stay.',
     INTERVAL '7 years', 'follows the clinical record', 'DPDP Act s.8(7); C-1 (sealed clinical rows unchanged)', 'anonymise',
     'private.ret_patient_identity_horizon(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('billing_8y', 30, 'billing', 'Invoices, items and payments are kept 8 years after the invoice date; they hold no identity columns and lose their link when the identity is anonymised (never before 8 years after the newest invoice).',
     INTERVAL '8 years', '8 years after the invoice date', 'CGST Act s.36 / Income-tax Act s.44AA (books of account)', 'keep',
     'private.ret_billing_8y(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('communications_12m', 40, 'communications', 'Finished message queue rows and appointment reminders older than 12 months are deleted.',
     INTERVAL '12 months', '12 months after creation', 'DPDP Act s.8(7) (purpose served)', 'delete',
     'private.ret_communications_12m(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('communications_phi_30d', 50, 'communications', 'The recipient phone, template parameters and error text of finished message rows are cleared 30 days after their last change (05b N-4).',
     INTERVAL '30 days', '30 days after the last change of a finished row', 'DPDP Act s.8(7); data minimisation', 'null_columns',
     'private.ret_communications_phi_30d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('notifications_12m', 60, 'communications', 'In-app notifications older than 12 months are deleted.',
     INTERVAL '12 months', '12 months after creation', 'DPDP Act s.8(7)', 'delete',
     'private.ret_notifications_12m(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('consent_records_1y', 70, 'consent', 'Consent records (the tombstone after erasure) are deleted one year after the patient was anonymised.',
     INTERVAL '1 year', 'life of the patient record + 1 year', 'DPDP Act s.6(10) (proof of consent)', 'delete',
     'private.ret_consent_records_1y(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('share_tokens_30d', 80, 'share_tokens', 'Document share tokens are deleted 30 days after they expired or were revoked.',
     INTERVAL '30 days', 'expiry or revocation + 30 days', 'DPDP Act s.8(7)', 'delete',
     'private.ret_share_tokens_30d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('ai_calls_90d', 90, 'ai_metadata', 'AI call metadata older than 90 days is rolled into the platform monthly aggregate (no clinic or user id) and deleted.',
     INTERVAL '90 days', '90 days after the call', 'AI_STRATEGY §4.7; 12B FF-2', 'delete',
     'private.ret_ai_calls_90d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('ai_usage_monthly_13m', 100, 'ai_metadata', 'Per-clinic monthly AI usage counters older than 13 months are deleted.',
     INTERVAL '13 months', '13 months after the month', 'AI_STRATEGY §4.7; 12B FF-2', 'delete',
     'private.ret_ai_usage_monthly_13m(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('ai_reservations_expired', 110, 'ai_metadata', 'AI quota reservations are deleted a minute after they expired.',
     INTERVAL '1 minute', 'expiry + 1 minute', 'AI_STRATEGY §4.6', 'delete',
     'private.ret_ai_reservations_expired(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('command_results_30d', 120, 'command_replay', 'Stored command results (request replay) older than 30 days are deleted.',
     INTERVAL '30 days', '30 days after the command', 'DPDP Act s.8(7); V2-07 hand-off', 'delete',
     'private.ret_command_results_30d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('rate_limit_buckets_1d', 130, 'rate_limits', 'Rate-limit counters older than a day are deleted.',
     INTERVAL '1 day', '1 day after the window', 'operational', 'delete',
     'private.ret_rate_limit_buckets_1d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('idempotency_keys_24h', 140, 'rate_limits', 'API idempotency keys and their stored answers older than 24 hours are deleted.',
     INTERVAL '24 hours', '24 hours after the request', 'operational', 'delete',
     'private.ret_idempotency_keys_24h(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('api_key_usage_13m', 150, 'rate_limits', 'Daily API key usage counters older than 13 months are deleted.',
     INTERVAL '13 months', '13 months after the day', 'operational', 'delete',
     'private.ret_api_key_usage_13m(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('error_events_30d', 160, 'error_events', 'Error events (no personal data by design) and the overflow counters are deleted 30 days after the last occurrence.',
     INTERVAL '30 days', '30 days after the last occurrence', 'operational; DATA_HANDLING §5', 'delete',
     'private.ret_error_events_30d(text, timestamptz, integer)', 'migration:000177_retention_registry', true),
    ('audit_logs_3y', 170, 'clinic_audit', 'Clinic audit rows are deleted 3 years after their day, whole sealed IST days only; the seal is kept and marked purged.',
     INTERVAL '3 years', '3 years (>= 1 year required; aligned with the clinical floor)', 'DPDP Rules (logs >= 1 year); roadmap C28', 'delete',
     'private.ret_audit_logs_3y(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('platform_audit_1y', 180, 'platform_logs', 'Platform audit rows are deleted 1 year after their day, whole sealed IST days only.',
     INTERVAL '1 year', '1 year (>= 180 days, CERT-In)', 'CERT-In directions 2022 (180 days); roadmap C28', 'delete',
     'private.ret_platform_audit_1y(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('removed_staff_1y', 190, 'removed_staff', 'The profile of a staff member removed over a year ago (name, phone, qualifications, council number, signature, schedule) is cleared; actor ids stay.',
     INTERVAL '1 year', 'removal + 1 year', 'DPDP Act s.8(7)', 'anonymise',
     'private.ret_removed_staff_1y(text, timestamptz, integer)', 'migration:000177_retention_registry', false),
    ('backups_30d', 200, 'backups', 'Backups (FT-02 dumps, PITR) roll over in 30 days by bucket lifecycle outside the database; an erasure reaches backups within 30 days.',
     INTERVAL '30 days', '30 days rolling', 'DATA_HANDLING §5 (notice)', 'external',
     'private.ret_backups_30d(text, timestamptz, integer)', 'migration:000177_retention_registry', false);

-- 9. Execution ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.retention_rule_live(p_rule private.retention_rules)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT p_rule.mode = 'live' AND p_rule.approved_run_id IS NOT NULL AND p_rule.approved_by IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION private.retention_rule_live(private.retention_rules) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.retention_execute(p_rule text, p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_rule private.retention_rules;
    v_result jsonb;
    v_token text;
BEGIN
    SELECT * INTO v_rule FROM private.retention_rules r WHERE r.key = p_rule FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'RETENTION_RULE_UNKNOWN' USING ERRCODE = 'P0002';
    END IF;
    IF p_mode IS NULL OR p_mode NOT IN ('dry_run', 'live') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_mode = 'live' THEN
        IF NOT private.retention_rule_live(v_rule) THEN
            RAISE EXCEPTION 'RETENTION_NOT_APPROVED' USING ERRCODE = '42501';
        END IF;
        v_token := gen_random_uuid()::text;
        INSERT INTO private.retention_tx (xid, token) VALUES (pg_catalog.pg_current_xact_id(), v_token)
        ON CONFLICT (xid) DO UPDATE SET token = excluded.token;
        PERFORM set_config('clinicos.retention', v_token, true);
    ELSE
        PERFORM set_config('clinicos.retention', '', true);
    END IF;
    -- The executor is a regprocedure (an OID reference checked at seed time), never SQL text.
    EXECUTE format('SELECT %s($1, $2, $3)', v_rule.executor::regproc) INTO v_result USING p_mode, p_now, p_batch;
    PERFORM set_config('clinicos.retention', '', true);
    DELETE FROM private.retention_tx t WHERE t.xid = pg_catalog.pg_current_xact_id();
    RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION private.retention_execute(text, text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.retention_execute(text, text, timestamptz, integer) IS
    'V2-13 13-01/13-04 (D-7): the single entry point of retention. Runs one rule''s executor once (dry_run: counts; live: one batch). Live only for a rule whose mode is live with an approval (RETENTION_NOT_APPROVED otherwise); only here is a retention token written for the transaction (private.retention_tx) and the transaction-local clinicos.retention set to it (both cleared after the call), which opens the audit and seal triggers and the live executors. postgres only.';

-- One step of the daily sweep: the next unfinished run of the IST day (created for every rule on the first step), one batch.
CREATE FUNCTION private.retention_sweep_step(p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_day date := private.ist_day(p_now);
    v_run ops.retention_runs;
    v_rule private.retention_rules;
    v_res jsonb;
    v_rows bigint;
BEGIN
    INSERT INTO ops.retention_runs (rule_key, mode, source, run_day, as_of)
    SELECT r.key, CASE WHEN private.retention_rule_live(r) THEN 'live' ELSE 'dry_run' END, 'sweep', v_day, p_now
      FROM private.retention_rules r
    ON CONFLICT (rule_key, run_day) WHERE source = 'sweep' DO NOTHING;

    SELECT x.* INTO v_run
      FROM ops.retention_runs x JOIN private.retention_rules r ON r.key = x.rule_key
     WHERE x.source = 'sweep' AND x.run_day = v_day AND x.status = 'running'
     ORDER BY r.sort
     LIMIT 1
       FOR UPDATE OF x SKIP LOCKED;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('done', true);
    END IF;

    SELECT * INTO v_rule FROM private.retention_rules r WHERE r.key = v_run.rule_key;
    IF v_run.mode = 'live' AND NOT private.retention_rule_live(v_rule) THEN
        -- Suspended since the run was created: nothing irreversible runs.
        UPDATE ops.retention_runs x SET status = 'cancelled', finished_at = now(), error_code = 'suspended' WHERE x.id = v_run.id;
        RETURN jsonb_build_object('done', false, 'rule', v_run.rule_key, 'mode', v_run.mode, 'rows', 0);
    END IF;

    -- 13-05a (A-4): a live run that grows past twice its approved dry run (at least 1000 rows) stops and suspends its rule: what
    -- the reviewer counted bounds what runs (a lowered clinic setting or a data change needs a fresh dry run and approval).
    IF v_run.mode = 'live' AND v_run.row_count >= greatest(1000, 2 * coalesce(
           (SELECT x.row_count FROM ops.retention_runs x WHERE x.id = v_rule.approved_run_id), 0)) THEN
        UPDATE ops.retention_runs x SET status = 'failed', finished_at = now(), error_code = 'deviation' WHERE x.id = v_run.id;
        UPDATE private.retention_rules r
           SET mode = 'dry_run', approved_run_id = NULL, approved_by = NULL, approved_at = NULL, approval_note = NULL
         WHERE r.key = v_run.rule_key;
        RETURN jsonb_build_object('done', false, 'rule', v_run.rule_key, 'mode', v_run.mode, 'rows', 0);
    END IF;

    v_res := private.retention_execute(v_run.rule_key, v_run.mode, v_run.as_of, p_batch);
    v_rows := (v_res ->> 'rows')::bigint;
    UPDATE ops.retention_runs x
       SET row_count = CASE WHEN x.mode = 'dry_run' THEN v_rows ELSE x.row_count + v_rows END,
           tenant_count = CASE WHEN x.mode = 'dry_run' THEN (v_res ->> 'tenants')::int ELSE x.tenant_count + (v_res ->> 'tenants')::int END,
           object_count = CASE WHEN x.mode = 'dry_run' THEN (v_res ->> 'objects')::bigint ELSE x.object_count + (v_res ->> 'objects')::bigint END,
           batches = x.batches + 1,
           status = CASE WHEN x.mode = 'dry_run' OR NOT (v_res ->> 'more')::boolean THEN 'done' ELSE 'running' END,
           finished_at = CASE WHEN x.mode = 'dry_run' OR NOT (v_res ->> 'more')::boolean THEN now() END
     WHERE x.id = v_run.id;
    RETURN jsonb_build_object('done', false, 'rule', v_run.rule_key, 'mode', v_run.mode, 'rows', v_rows);
END;
$$;
REVOKE ALL ON FUNCTION private.retention_sweep_step(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.retention_sweep_step(timestamptz, integer) IS
    'V2-13 13-01 (shared rules): one batch of the next unfinished sweep run of p_now''s IST day, rules in sort order; the run row is locked FOR UPDATE SKIP LOCKED (two runners take different rules) and records the counts, so a crash resumes at the next batch. A live run whose rule was suspended is cancelled. Returns {done} or {done:false, rule, mode, rows}.';

CREATE FUNCTION public.retention_sweep_system(p_now timestamptz, p_batch integer)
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
    IF p_now IS NULL OR p_now < now() - INTERVAL '1 day' OR p_now > now() + INTERVAL '3 days'
       OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 5000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 13-05a (A-7): never ahead of the database clock.
    RETURN private.retention_sweep_step(least(p_now, now()), p_batch);
END;
$$;
REVOKE ALL ON FUNCTION public.retention_sweep_system(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retention_sweep_system(timestamptz, integer) TO service_role;
COMMENT ON FUNCTION public.retention_sweep_system(timestamptz, integer) IS
    'V2-13 13-01: the retention.sweep job''s entry (service role, no session): one private.retention_sweep_step at p_now (within -1 day..+3 days of now(); the runner''s clock), p_batch 1..5000.';

CREATE FUNCTION ops.enqueue_retention_sweep()
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT ops.enqueue_job('retention.sweep', NULL, '{}'::jsonb,
                           'retention-sweep:' || to_char(private.ist_day(now()), 'YYYYMMDD'), now(), 5);
$$;
REVOKE ALL ON FUNCTION ops.enqueue_retention_sweep() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_retention_sweep() IS
    'V2-13 13-01: enqueues the retention.sweep job of the IST day (dedupe retention-sweep:<YYYYMMDD IST>, 5 attempts). pg_cron retention-sweep at 20:30 UTC (02:00 IST). postgres only.';

SELECT cron.schedule('retention-sweep', '30 20 * * *', 'select ops.enqueue_retention_sweep()');

-- A dry run of every rule now (platform admin; the report script and the PO's production review).
CREATE FUNCTION platform.retention_dry_run_all(p_actor uuid DEFAULT NULL)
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
    r private.retention_rules;
    v_res jsonb;
    v_id uuid;
    v_out jsonb := '[]'::jsonb;
    v_now timestamptz := now();
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    FOR r IN SELECT * FROM private.retention_rules ORDER BY sort LOOP
        v_res := private.retention_execute(r.key, 'dry_run', v_now, 1);
        INSERT INTO ops.retention_runs (rule_key, mode, source, run_day, as_of, status, tenant_count, row_count, object_count,
                                        batches, requested_by, finished_at)
        VALUES (r.key, 'dry_run', 'manual', private.ist_day(v_now), v_now, 'done', (v_res ->> 'tenants')::int,
                (v_res ->> 'rows')::bigint, (v_res ->> 'objects')::bigint, 1, v_actor, clock_timestamp())
        RETURNING id INTO v_id;
        v_out := v_out || jsonb_build_object('rule', r.key, 'run_id', v_id, 'rows', (v_res ->> 'rows')::bigint,
                                             'tenants', (v_res ->> 'tenants')::int, 'objects', (v_res ->> 'objects')::bigint);
    END LOOP;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'retention.dry_run_all', NULL, jsonb_build_object('rules', jsonb_array_length(v_out)));
    RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION platform.retention_dry_run_all(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.retention_dry_run_all(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.retention_dry_run_all(uuid) IS
    'V2-13 13-01: platform admin (private.platform_actor): one dry run of every retention rule at now(), recorded in ops.retention_runs (source manual); returns [{rule, run_id, rows, tenants, objects}] for the review and the approval. Audited (retention.dry_run_all).';

-- 10. Housekeeping moved into the registry ---------------------------------------------------------------------------------------------------
SELECT cron.unschedule('ai-housekeeping');
DROP FUNCTION ops.ai_housekeeping();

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
$$;
COMMENT ON FUNCTION ops.cleanup() IS
    'V2-04 04-06, V2-09e 09E-02, V2-11 11-04, V2-12A 12A-02/12A-06a, V2-13 13-01: deletes ops rows past their retention (jobs done/cancelled 7 d, dead 30 d; runner '
    'runs 14 d; inbound events 30 d; resolved alerts 180 d; heartbeats 90 d; quota snapshots and backup runs 400 d; rum_daily and rum_overflow 90 d; auth events and their overflow 180 d; '
    'retention runs 400 d (newest per rule and approved runs kept); finished storage deletions 30 d; seal checks 400 d), clears expired previous '
    'webhook signing secrets, and returns the counts. Rate-limit buckets, idempotency keys and error events moved to the retention registry (V2-13). '
    'pg_cron daily; postgres only.';

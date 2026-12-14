-- Migration: 000204_review_fixes_14.sql
-- V2-14 close, PR-2 fix round of the adversarial review (.planning/phases/14-security-verification/reviews/v214-review-adversarial.md).
-- Restated functions take their latest applied body (pg_get_functiondef on the stack at 000203); only the lines marked 000204
-- change. CREATE OR REPLACE keeps owner, ACL and comments. Proof: supabase/tests/database/review_fixes_14.test.sql.
--
-- 1. ADV-01 (Medium): `authenticated` held table-level UPDATE on public.patients, so any patients:edit user (receptionist) could
--    PATCH the retention / erasure markers (anonymised_at, files_purged_at, erased_at, erasure_reason, status, is_deleted) and
--    the system columns (id, tenant_id, created_*, the AI-objection stamp) past the DPDP flow and the retention registry.
--    Design (both layers; the column grant is the control, the trigger is defence in depth):
--    a. The table-level grant is replaced by a column grant of exactly the fields the app writes through the user client:
--       features/patients/service.ts updatePatient (full_name, phone, date_of_birth, age, sex, address, chronic_conditions,
--       emergency_contact, abha_id, updated_at), features/terminology/service.ts (chronic_conditions, updated_at),
--       features/patients/profile-service.ts setPatientAiObjection (ai_processing_objected; the stamp trigger fills
--       objected_at / objection_recorded_by). `allergies` stays granted: it has its own guard (patients_clinical_fields_guard,
--       000055) and the clinical roles' direct write is an approved, tested path (domain_policies.test.sql); the app itself
--       writes it through record_patient_allergies.
--    b. BEFORE UPDATE trigger patients_lifecycle_guard refuses a change to a lifecycle / system column while current_user is
--       an API role (authenticated, anon). Every legitimate writer of those columns runs as the owner: the definer commands
--       (privacy_request_decide -> private.restrict_patient, execute_privacy_request, privacy_request_withdraw,
--       patient_restriction_lift, patient_reply_opt_out_apply) and the retention / purge executors (postgres-only, invoked by
--       private.retention_execute / the job runner), so current_user is postgres there and the guard never fires for them.
--       A column grant cannot break them either (the owner is not subject to it).
-- 2. ADV-02 (Medium): the same on public.tenants under clinic:manage (purged_at removed a clinic from the purge pipeline; id,
--    created_at). Column grant of exactly what features/clinics/profile.ts, features/settings/service.ts and
--    features/referrals/service.ts write; tenants_lifecycle_guard refuses purged_at / id / created_at from an API role. The
--    platform portal, onboarding (create_clinic_with_owner) and the purge executor (private.purge_finish_tenant via
--    private.ret_tenant_purge, postgres) are definer / owner paths. phone, email, logo_url and registration_number are not
--    written by any request path today, so they are not granted (re-grant with the feature that edits them).
-- 3. ADV-04 (Info): EXECUTE on private.* is revoked from anon and PUBLIC wherever it was held (restricted_lookup,
--    retention_active, privacy_active, audit_log_hash, platform_audit_hash). anon has no USAGE on schema private, so no caller
--    loses a working path; authenticated / service_role keep theirs (RLS helpers and triggers).
-- 4. ADV-03 (Low): CSP violation reports (error_code CSP_VIOLATION, the anonymous /api/csp-report sink) get their own daily cap
--    of new fingerprints (ops.error_sink_csp_daily_cap(), 100) and their own overflow counter
--    (ops.error_event_overflow.csp_dropped); real errors count only non-CSP fingerprints against ops.error_sink_daily_cap()
--    (500). A CSP flood can no longer push genuine errors into overflow, and does not fire the error_sink_overflow alert
--    (which sums `dropped`, the real-error drops, unchanged).
-- 5. 000203 DST edge (integration note I-4): a slot that starts before the spring-forward gap and ends inside it on the wall
--    clock overlapped the first slot after the gap when the slot length does not divide the hour (45-minute slots: 01:30 EST
--    ends 03:15 EDT, 03:00 EDT starts inside it). The grid of available_slots_core / slot_board_core now drops a slot whose
--    real end is after the start of the next slot of the same shift; slots that end exactly at the gap (30-minute slots) stay.

-- 1. ADV-01 patients ----------------------------------------------------------------------------------------------------------
REVOKE UPDATE ON public.patients FROM authenticated, anon;
GRANT UPDATE (full_name, phone, date_of_birth, age, sex, address, abha_id, emergency_contact, chronic_conditions, allergies,
              ai_processing_objected, updated_at) ON public.patients TO authenticated;

CREATE FUNCTION private.patients_lifecycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user IN ('authenticated', 'anon')
       AND (NEW.id IS DISTINCT FROM OLD.id
            OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
            OR NEW.created_at IS DISTINCT FROM OLD.created_at
            OR NEW.is_deleted IS DISTINCT FROM OLD.is_deleted
            OR NEW.status IS DISTINCT FROM OLD.status
            OR NEW.erased_at IS DISTINCT FROM OLD.erased_at
            OR NEW.erasure_reason IS DISTINCT FROM OLD.erasure_reason
            OR NEW.anonymised_at IS DISTINCT FROM OLD.anonymised_at
            OR NEW.files_purged_at IS DISTINCT FROM OLD.files_purged_at) THEN
        RAISE EXCEPTION 'LIFECYCLE_COLUMN_READONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.patients_lifecycle_guard() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.patients_lifecycle_guard() IS
    'V2-14 ADV-01 (000204): defence in depth behind the patients column grant: an API role (authenticated, anon) cannot change id, tenant_id, created_at or the lifecycle markers (is_deleted, status, erased_at, erasure_reason, anonymised_at, files_purged_at); the definer commands and retention executors run as the owner.';
CREATE TRIGGER patients_lifecycle_guard
    BEFORE UPDATE ON public.patients
    FOR EACH ROW EXECUTE FUNCTION private.patients_lifecycle_guard();

-- 2. ADV-02 tenants -----------------------------------------------------------------------------------------------------------
REVOKE UPDATE ON public.tenants FROM authenticated, anon;
GRANT UPDATE (name, address, specialties, timezone, working_hours, owner_is_practicing_doctor, default_consultation_fee,
              default_followup_fee, accepted_payment_methods, clinical_establishment_reg_no, state_medical_council_reg_no, gstin,
              drug_license_no, rx_paper_size, rx_letterhead_mode, letterhead_top_margin, letterhead_bottom_margin,
              referral_directory_listed, updated_at) ON public.tenants TO authenticated;

CREATE FUNCTION private.tenants_lifecycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF current_user IN ('authenticated', 'anon')
       AND (NEW.id IS DISTINCT FROM OLD.id
            OR NEW.created_at IS DISTINCT FROM OLD.created_at
            OR NEW.purged_at IS DISTINCT FROM OLD.purged_at) THEN
        RAISE EXCEPTION 'LIFECYCLE_COLUMN_READONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.tenants_lifecycle_guard() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.tenants_lifecycle_guard() IS
    'V2-14 ADV-02 (000204): defence in depth behind the tenants column grant: an API role (authenticated, anon) cannot change id, created_at or purged_at; the purge executor and the platform commands run as the owner.';
CREATE TRIGGER tenants_lifecycle_guard
    BEFORE UPDATE ON public.tenants
    FOR EACH ROW EXECUTE FUNCTION private.tenants_lifecycle_guard();

-- 3. ADV-04 private.* EXECUTE from anon / PUBLIC -------------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION private.restricted_lookup(uuid, uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION private.retention_active() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION private.privacy_active() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION private.audit_log_hash(public.audit_logs) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION private.platform_audit_hash(public.platform_audit_log) FROM PUBLIC, anon;

-- 4. ADV-03 CSP cap -----------------------------------------------------------------------------------------------------------
ALTER TABLE ops.error_event_overflow ADD COLUMN csp_dropped INTEGER NOT NULL DEFAULT 0 CHECK (csp_dropped >= 0);
COMMENT ON COLUMN ops.error_event_overflow.csp_dropped IS
    'V2-14 ADV-03 (000204): CSP violation reports dropped this UTC day because their own new-fingerprint cap (ops.error_sink_csp_daily_cap()) was reached. `dropped` counts real errors only.';

CREATE FUNCTION ops.error_sink_csp_daily_cap()
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT 100;
$$;
REVOKE ALL ON FUNCTION ops.error_sink_csp_daily_cap() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.error_sink_csp_daily_cap() IS
    'V2-14 ADV-03 (000204): new CSP_VIOLATION fingerprints stored per UTC day; beyond it the day''s csp_dropped counter increments. Separate from ops.error_sink_daily_cap(), which counts only non-CSP fingerprints.';

CREATE OR REPLACE FUNCTION public.ops_ingest_error(p_ingest_key text, p_event jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '1s'
AS $function$
DECLARE
    v_expected TEXT;
    v_today DATE := (now() AT TIME ZONE 'UTC')::date;
    v_key TEXT;
    v_environment TEXT;
    v_release TEXT;
    v_route_path TEXT;
    v_route_type TEXT;
    v_method TEXT;
    v_error_name TEXT;
    v_error_code TEXT;
    v_digest TEXT;
    v_message TEXT;
    v_frames TEXT[] := '{}';
    v_frame TEXT;
    v_frame_json JSONB;
    v_segment TEXT;
    v_request_id UUID;
    v_tenant_id UUID;
    v_user_id UUID;
    v_fingerprint TEXT;
    v_new_today INTEGER;
    v_is_csp BOOLEAN; -- 000204 (ADV-03)
BEGIN
    -- Authentication: the key's SHA-256 against the vault secret. The key itself is never stored or echoed.
    SELECT lower(btrim(s.decrypted_secret)) INTO v_expected
    FROM vault.decrypted_secrets s
    WHERE s.name = 'ops_error_ingest_key_sha256'
    ORDER BY s.created_at DESC
    LIMIT 1;

    IF v_expected IS NULL OR v_expected !~ '^[0-9a-f]{64}$'
       OR p_ingest_key IS NULL OR char_length(p_ingest_key) < 32 OR char_length(p_ingest_key) > 256
       OR encode(extensions.digest(p_ingest_key, 'sha256'), 'hex') <> v_expected THEN
        RAISE EXCEPTION 'ingest_refused' USING ERRCODE = '42501';
    END IF;

    -- Shape: a JSON object of at most 16 KiB with known keys only.
    IF p_event IS NULL OR jsonb_typeof(p_event) <> 'object' OR pg_column_size(p_event) > 16384 THEN
        RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_event) LOOP
        IF v_key NOT IN ('environment', 'release', 'route_path', 'route_type', 'method', 'error_name', 'error_code',
                         'digest', 'message', 'frames', 'request_id', 'tenant_id', 'user_id') THEN
            RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
        END IF;
        IF v_key <> 'frames' AND jsonb_typeof(p_event -> v_key) NOT IN ('string', 'null') THEN
            RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
        END IF;
    END LOOP;

    v_environment := p_event ->> 'environment';
    v_release := p_event ->> 'release';
    v_route_path := p_event ->> 'route_path';
    v_route_type := p_event ->> 'route_type';
    v_method := p_event ->> 'method';
    v_error_name := p_event ->> 'error_name';
    v_error_code := p_event ->> 'error_code';
    v_digest := p_event ->> 'digest';
    v_message := coalesce(p_event ->> 'message', '');

    -- error_name and error_code are checked for type and size only here; their content is decided below.
    IF v_environment IS NULL OR v_environment NOT IN ('development', 'test', 'e2e', 'ci', 'staging', 'production')
       OR (v_release IS NOT NULL AND v_release !~ '^[0-9a-f]{7,40}$')
       OR (v_route_path IS NOT NULL AND v_route_path !~ '^/[A-Za-z0-9_./()\[\]@~+-]{0,199}$')
       OR (v_route_type IS NOT NULL AND v_route_type NOT IN ('render', 'route', 'action', 'proxy'))
       OR (v_method IS NOT NULL AND v_method !~ '^[A-Z]{1,10}$')
       OR v_error_name IS NULL OR char_length(v_error_name) NOT BETWEEN 1 AND 200
       OR (v_error_code IS NOT NULL AND char_length(v_error_code) > 200)
       OR (v_digest IS NOT NULL AND v_digest !~ '^[A-Za-z0-9_-]{1,64}$')
       OR char_length(v_message) > 2000 THEN
        RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
    END IF;

    IF p_event ? 'frames' AND jsonb_typeof(p_event -> 'frames') <> 'null' THEN
        IF jsonb_typeof(p_event -> 'frames') <> 'array' OR jsonb_array_length(p_event -> 'frames') > 20 THEN
            RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
        END IF;
        FOR v_frame_json IN SELECT f FROM jsonb_array_elements(p_event -> 'frames') AS a(f) LOOP
            IF jsonb_typeof(v_frame_json) <> 'string' THEN
                RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
            END IF;
            v_frame := v_frame_json #>> '{}';
            IF v_frame !~ '^[A-Za-z0-9_./()\[\]@~+:-]{1,200}:[0-9]{1,7}$' THEN
                RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
            END IF;
            v_frames := v_frames || v_frame;
        END LOOP;
    END IF;

    BEGIN
        v_request_id := (p_event ->> 'request_id')::uuid;
        v_tenant_id := (p_event ->> 'tenant_id')::uuid;
        v_user_id := (p_event ->> 'user_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'invalid_event' USING ERRCODE = '22023';
    END;

    -- Second scrub behind the app's (lib/observability/scrub.ts), then the cut (never cut first: a cut can split a
    -- value the scrub would have caught, and the scrub can lengthen text past the column CHECK).
    v_message := left(ops.scrub_text(v_message), 500);

    -- error_name / error_code as lib/observability/error-event.ts keeps them (NAME_PATTERN, CODE_PATTERN,
    -- IDENTIFIER_SHAPED): a name that is not name-shaped or could carry an identifier becomes the class default
    -- `Error`; a code that is not a SQLSTATE, a PostgREST code or an upper-snake constant is not stored.
    IF v_error_name !~ '^[A-Za-z0-9_.$-]{1,80}$' OR v_error_name ~ '[0-9]{6,}|@' THEN
        v_error_name := 'Error';
    END IF;
    IF v_error_code IS NOT NULL AND (
        v_error_code !~ '^([0-9A-Z]{5}|PGRST[0-9]{1,4}|[A-Z][A-Z0-9_]{2,39})$' OR v_error_code ~ '[0-9]{6,}|@'
    ) THEN
        v_error_code := NULL;
    END IF;
    -- route_path as routePattern (lib/observability/scrub.ts) keeps it: every segment a dynamic segment, a route group,
    -- a slot or a lower-case static slug whose only digits are a short version suffix (`v1`). A concrete path (an id,
    -- phone or token segment) is not stored.
    IF v_route_path IS NOT NULL AND v_route_path <> '/' THEN
        FOREACH v_segment IN ARRAY string_to_array(substr(v_route_path, 2), '/') LOOP
            IF v_segment !~ '^(\[{1,2}(\.\.\.)?[A-Za-z0-9_]{1,40}\]{1,2}|\([a-z0-9_.-]{1,40}\)|@[a-z][a-z0-9_-]{0,39}|[a-z0-9_.-]{1,40})$'
               OR (left(v_segment, 1) <> '[' AND v_segment ~ '[0-9]' AND v_segment !~ '^[a-z]{1,6}[0-9]{1,2}$') THEN
                v_route_path := NULL;
                EXIT;
            END IF;
        END LOOP;
    END IF;

    v_fingerprint := encode(extensions.digest(concat_ws(chr(31),
        v_environment, coalesce(v_route_path, ''), coalesce(v_route_type, ''), coalesce(v_method, ''),
        v_error_name, coalesce(v_error_code, ''), v_message, array_to_string(v_frames[1:5], chr(30))
    ), 'sha256'), 'hex');

    -- A repeat of today's fingerprint: count it.
    UPDATE ops.error_events e
       SET count = e.count + 1,
           last_seen = now(),
           release = coalesce(v_release, e.release),
           digest = coalesce(v_digest, e.digest),
           request_id = coalesce(v_request_id, e.request_id),
           tenant_id = coalesce(v_tenant_id, e.tenant_id),
           user_id = coalesce(v_user_id, e.user_id)
     WHERE e.fingerprint = v_fingerprint AND e.occurred_on = v_today;
    IF FOUND THEN
        RETURN;
    END IF;

    -- A new fingerprint: serialise the cap check per day so concurrent callers cannot overshoot it.
    PERFORM pg_advisory_xact_lock(hashtext('ops.error_events.new'), (v_today - DATE '2000-01-01'));
    -- 000204 (ADV-03): CSP violation reports (the anonymous /api/csp-report sink) have their own cap and overflow counter;
    -- real errors count only non-CSP fingerprints, so a CSP flood can never push a genuine error into overflow.
    v_is_csp := v_error_code IS NOT DISTINCT FROM 'CSP_VIOLATION';
    SELECT count(*) INTO v_new_today FROM ops.error_events e
     WHERE e.occurred_on = v_today AND (e.error_code IS NOT DISTINCT FROM 'CSP_VIOLATION') = v_is_csp;
    IF v_is_csp AND v_new_today >= ops.error_sink_csp_daily_cap() THEN
        INSERT INTO ops.error_event_overflow AS o (day, csp_dropped) VALUES (v_today, 1)
        ON CONFLICT (day) DO UPDATE SET csp_dropped = o.csp_dropped + 1;
        RETURN;
    END IF;
    IF NOT v_is_csp AND v_new_today >= ops.error_sink_daily_cap() THEN
        INSERT INTO ops.error_event_overflow AS o (day, dropped) VALUES (v_today, 1)
        ON CONFLICT (day) DO UPDATE SET dropped = o.dropped + 1;
        RETURN;
    END IF;

    INSERT INTO ops.error_events AS e (
        fingerprint, occurred_on, environment, release, route_path, route_type, method, error_name, error_code,
        digest, message, frames, request_id, tenant_id, user_id
    ) VALUES (
        v_fingerprint, v_today, v_environment, v_release, v_route_path, v_route_type, v_method, v_error_name,
        v_error_code, v_digest, v_message, v_frames, v_request_id, v_tenant_id, v_user_id
    )
    ON CONFLICT (fingerprint, occurred_on) DO UPDATE
       SET count = e.count + 1,
           last_seen = now(),
           release = coalesce(excluded.release, e.release),
           digest = coalesce(excluded.digest, e.digest),
           request_id = coalesce(excluded.request_id, e.request_id),
           tenant_id = coalesce(excluded.tenant_id, e.tenant_id),
           user_id = coalesce(excluded.user_id, e.user_id);
END;
$function$;

-- 5a. available_slots_core (000203 body; grid filter) ------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.available_slots_core(p_tenant_id uuid, p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(slot_start timestamp with time zone, slot_end timestamp with time zone)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_step integer;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule, greatest(coalesce(m.default_slot_duration_minutes, 15), 5)
      INTO v_sched, v_step
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    -- Not a clinician of the clinic (G-9): there are no hours to list. A stored NULL schedule is the default (G-3).
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN;
    END IF;
    v_sched := private.effective_schedule(v_sched);
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM p_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false) THEN
        RETURN;
    END IF;

    -- Back-to-back slots of the doctor's slot length inside each shift, in the clinic's zone (a 02:00 IST slot belongs to
    -- its IST date, not the UTC one), minus blocks and booked visits (the visit being moved excepted), none before now().
    RETURN QUERY
    WITH shifts AS (
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end,
               s.ord AS s_no -- 000204
          FROM jsonb_array_elements(v_day -> 'shifts') WITH ORDINALITY s(value, ord)
    ),
    grid AS (
        -- 000203 (09E N7): only slots whose clinic-local start exists (none starts in the spring-forward gap) and whose range
        -- is not empty; a shift across the missing hour has no slots there instead of failing the whole read with 22000.
        -- 000204 (I-4): and none whose real end is after the start of the next kept slot of its shift (a slot that starts
        -- before the gap and ends inside it on the wall clock, when the slot length does not divide the hour); a slot that
        -- ends exactly where the next one starts stays.
        SELECT DISTINCT y.g_start, y.g_end
          FROM (SELECT x.g_start, x.g_end, lead(x.g_start) OVER (PARTITION BY x.s_no ORDER BY x.n) AS next_start
                  FROM (SELECT ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
                               ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end,
                               sh.s_start + make_interval(mins => n * v_step) AS l_start,
                               sh.s_no, n
                          FROM shifts sh
                         CROSS JOIN LATERAL generate_series(
                               0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n) x
                 WHERE x.g_end > x.g_start
                   AND (x.g_start AT TIME ZONE v_tz) = x.l_start) y
         WHERE y.next_start IS NULL OR y.next_start >= y.g_end
    )
    SELECT g.g_start, g.g_end
      FROM grid g
     WHERE g.g_start >= now()
       AND NOT EXISTS (SELECT 1 FROM public.schedule_blocks b
                        WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL)
                          AND b.start_time < g.g_end AND b.end_time > g.g_start)
       AND NOT EXISTS (SELECT 1 FROM public.visits v
                        WHERE v.tenant_id = p_tenant_id AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
                          AND v.scheduled_at IS NOT NULL AND NOT v.is_overbooked AND v.status NOT IN ('cancelled', 'no_show')
                          AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
                          AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes) && tstzrange(g.g_start, g.g_end, '[)'))
     ORDER BY g.g_start;
END;
$function$;

-- 5b. slot_board_core (000203 body; grid filter) -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.slot_board_core(p_tenant_id uuid, p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(slot_start timestamp with time zone, slot_end timestamp with time zone, booked integer, held boolean)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_step integer;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule, greatest(coalesce(m.default_slot_duration_minutes, 15), 5)
      INTO v_sched, v_step
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN;
    END IF;
    v_sched := private.effective_schedule(v_sched);
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM p_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false) THEN
        RETURN;
    END IF;

    -- The grid of private.available_slots_core (the doctor's slot length inside each shift, clinic zone, minus blocks, none before
    -- now()), without its visits filter: each slot carries the count of the doctor's scheduled, not cancelled / no-show visits that
    -- overlap it (overbooked ones included; the visit being moved excepted) and whether one of them is not overbooked (held: the
    -- condition available_slots_core leaves the slot out on).
    RETURN QUERY
    WITH shifts AS (
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end,
               s.ord AS s_no -- 000204
          FROM jsonb_array_elements(v_day -> 'shifts') WITH ORDINALITY s(value, ord)
    ),
    grid AS (
        -- 000203 (09E N7): only slots whose clinic-local start exists (none starts in the spring-forward gap) and whose range
        -- is not empty; a shift across the missing hour has no slots there instead of failing the whole read with 22000.
        -- 000204 (I-4): and none whose real end is after the start of the next kept slot of its shift (a slot that starts
        -- before the gap and ends inside it on the wall clock, when the slot length does not divide the hour); a slot that
        -- ends exactly where the next one starts stays.
        SELECT DISTINCT y.g_start, y.g_end
          FROM (SELECT x.g_start, x.g_end, lead(x.g_start) OVER (PARTITION BY x.s_no ORDER BY x.n) AS next_start
                  FROM (SELECT ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
                               ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end,
                               sh.s_start + make_interval(mins => n * v_step) AS l_start,
                               sh.s_no, n
                          FROM shifts sh
                         CROSS JOIN LATERAL generate_series(
                               0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n) x
                 WHERE x.g_end > x.g_start
                   AND (x.g_start AT TIME ZONE v_tz) = x.l_start) y
         WHERE y.next_start IS NULL OR y.next_start >= y.g_end
    ),
    -- The slot's range is built once per slot (000203: the grid holds only non-empty slots, so this never raises 22000).
    ranged AS MATERIALIZED (
        SELECT g0.g_start, g0.g_end, tstzrange(g0.g_start, g0.g_end, '[)') AS g_range FROM grid g0
    )
    SELECT g.g_start, g.g_end, ld.n_booked, ld.n_held
      FROM ranged g
     CROSS JOIN LATERAL (
           SELECT count(*)::integer AS n_booked, coalesce(bool_or(NOT v.is_overbooked), false) AS n_held
             FROM public.visits v
            WHERE v.tenant_id = p_tenant_id AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
              AND v.scheduled_at IS NOT NULL AND v.status NOT IN ('cancelled', 'no_show')
              AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
              -- 000196 (M-1): a sargable bound on idx_visits_tenant_doctor_sched before the exact overlap; visits_duration_range
              -- caps a visit at 480 minutes, so a visit that overlaps the slot starts in (g_start - 480 min, g_end).
              AND v.scheduled_at < g.g_end AND v.scheduled_at > g.g_start - interval '480 minutes'
              AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes) && g.g_range) ld
     WHERE g.g_start >= now()
       AND NOT EXISTS (SELECT 1 FROM public.schedule_blocks b
                        WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL)
                          AND b.start_time < g.g_end AND b.end_time > g.g_start)
     ORDER BY g.g_start;
END;
$function$;

-- V2-13 13-02 (P1-11, P1-12 remainder, P1-17 restrict-vs-erase, D-2, D-4, D-5, D-9, D-10, D-11): privacy requests, patient restriction.
--
-- 1. Permissions privacy:request (owner, admin, doctor, receptionist) and privacy:decide (owner) in the matrix (000046 pattern; the TS
--    matrix lib/permissions/matrix.ts changes in the same commit).
-- 2. private.restricted_patients (tenant, patient) primary key: the one list of restricted patients (a restriction decision, an
--    erasure decision, or anonymisation at the horizon). private.patient_is_restricted (12A hook) reads it.
-- 3. RLS (D-5): authz.hidden_patient_ids() / authz.hidden_visit_ids() return the restricted patients (and their visits) of the
--    caller's clinics where the caller lacks privacy:decide (every role but the owner). Every SELECT/UPDATE/DELETE policy of the
--    patient-linked tables gains "not hidden": patients, visits, consultations, consultation_diagnoses, clinical_notes,
--    visit_revisions, prescriptions, patient_documents, referrals, invoices, follow_ups, waitlist_entries, consent_records,
--    communication_queue, queue_tokens, appointment_reminders. Invoker reads (search_patients, today_board, schedule_range, the
--    patient record) inherit it.
-- 4. Writes refused (PATIENT_RESTRICTED) for every actor on the clinical tables of a restricted patient, the owner included
--    (read-only record); patient rows refuse member edits. Only the privacy commands and the retention executors pass (owner role +
--    their transaction-local flag).
-- 5. Definer reads exclude restricted patients: find_patient_duplicates, api_v1_patient_lookup, api_v1_appointments_list; the API
--    maps PATIENT_RESTRICTED to NOT_FOUND; no webhook is queued about a restricted patient; the inbound reply route treats a
--    restricted patient's reply as unmatched (patients.status = 'restricted'). Messages: private.message_governance already blocks
--    PATIENT_RESTRICTED through private.patient_is_restricted.
-- 6. public.privacy_requests (kind access|correction|erasure|grievance|consent_withdrawal; status received|scheduled|executed|
--    withdrawn|rejected; decision restrict|erase|reject|fulfil; due_at = received + 30 days, D-9) with commands
--    privacy_request_create (privacy:request), privacy_request_decide (privacy:decide), privacy_request_withdraw (privacy:request),
--    patient_restriction_lift (privacy:decide), retention_settings_set (privacy:decide). A restriction revokes the patient's share
--    links at once. An erase decision restricts at once and schedules private.execute_privacy_request (000179) through the
--    privacy.execute job at cooloff_until (24 h when the owner is also the requester, D-2).
-- 7. Guardian consent (D-11): consent_records gain guardian_name/guardian_relation; record_consent takes them (defaulting to the
--    patient's guardian fields) and refuses GUARDIAN_REQUIRED when appointment_communications is granted for a minor without them.

-- 1. Permissions -------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION authz.permission_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'clinic:manage', 'clinic:view',
        'staff:invite', 'staff:view',
        'billing:view', 'billing:collect', 'billing:refund',
        'patients:view', 'patients:edit',
        'appointments:view', 'appointments:edit',
        'prescriptions:view', 'prescriptions:edit',
        'consultations:view', 'consultations:edit',
        'vitals:view', 'vitals:edit',
        'labs:view', 'labs:edit',
        'reports:view',
        'exports:create',
        'privacy:request', 'privacy:decide'
    ]::TEXT[]
$$;

CREATE OR REPLACE FUNCTION authz.role_has_permission(p_role text, p_perm text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT COALESCE(CASE p_role
        WHEN 'owner' THEN p_perm = ANY (authz.permission_keys())
        WHEN 'admin' THEN p_perm = ANY (ARRAY[
            'clinic:manage', 'clinic:view', 'staff:invite', 'staff:view', 'billing:view', 'billing:collect', 'billing:refund',
            'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit', 'reports:view', 'privacy:request'
        ]::TEXT[])
        WHEN 'doctor' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit',
            'prescriptions:view', 'prescriptions:edit', 'consultations:view', 'consultations:edit', 'vitals:view',
            'vitals:edit', 'labs:view', 'labs:edit', 'privacy:request'
        ]::TEXT[])
        WHEN 'receptionist' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'billing:view', 'billing:collect', 'patients:view', 'patients:edit',
            'appointments:view', 'appointments:edit', 'privacy:request'
        ]::TEXT[])
        WHEN 'nurse' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit',
            'consultations:view', 'vitals:view', 'vitals:edit', 'labs:view', 'labs:edit'
        ]::TEXT[])
        ELSE FALSE
    END, FALSE)
$$;

-- 2. Restricted patients ----------------------------------------------------------------------------------------------------------------------
CREATE TABLE private.restricted_patients (
    tenant_id uuid NOT NULL,
    patient_id uuid NOT NULL,
    request_id uuid,
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
    restricted_at timestamptz NOT NULL DEFAULT now(),
    restricted_by uuid,
    prior_status text,
    PRIMARY KEY (tenant_id, patient_id),
    FOREIGN KEY (tenant_id) REFERENCES public.tenants (id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, patient_id) REFERENCES public.patients (tenant_id, id) ON DELETE RESTRICT
);
REVOKE ALL ON private.restricted_patients FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.restricted_patients IS
    'V2-13 13-02 (D-4, D-5): patients restricted by a privacy decision (restrict or erase) or anonymised at the horizon. Hidden from every role but the owner (authz.hidden_patient_ids), never messaged, read-only. Written only by the privacy commands and the retention executors. No API grant.';

CREATE OR REPLACE FUNCTION private.patient_is_restricted(p_tenant uuid, p_patient uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (SELECT 1 FROM private.restricted_patients r WHERE r.tenant_id = p_tenant AND r.patient_id = p_patient)
        OR coalesce((
            SELECT p.status IN ('restricted', 'erased') OR p.erased_at IS NOT NULL OR p.is_deleted
              FROM public.patients p
             WHERE p.id = p_patient AND p.tenant_id = p_tenant
        ), true);
$$;
COMMENT ON FUNCTION private.patient_is_restricted(uuid, uuid) IS
    'V2-12A hook, V2-13 13-02 body: true for a patient in private.restricted_patients, a restricted, erased or deleted patient, or one not in the clinic. message_governance blocks PATIENT_RESTRICTED on it.';

-- The privacy commands' own write flag (owner role + transaction-local clinicos.privacy).
CREATE FUNCTION private.privacy_active()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT current_user = 'postgres' AND coalesce(current_setting('clinicos.privacy', true), '') = 'on';
$$;
REVOKE ALL ON FUNCTION private.privacy_active() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.privacy_active() TO anon, authenticated, service_role;

-- The write trigger's lookup (runs as the writer, who cannot read private.restricted_patients, and may not see a hidden visit).
CREATE FUNCTION private.restricted_lookup(p_tenant uuid, p_patient uuid, p_visit uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM private.restricted_patients r
         WHERE r.tenant_id = p_tenant
           AND r.patient_id = coalesce(p_patient, (SELECT v.patient_id FROM public.visits v WHERE v.id = p_visit AND v.tenant_id = p_tenant))
    );
$$;
REVOKE ALL ON FUNCTION private.restricted_lookup(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.restricted_lookup(uuid, uuid, uuid) TO anon, authenticated, service_role;
COMMENT ON FUNCTION private.restricted_lookup(uuid, uuid, uuid) IS
    'V2-13 13-02: is the patient (or the visit''s patient) of the clinic restricted? For the write-refusal trigger, which runs as the writer. Answers a boolean only.';

-- 3. RLS -------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION authz.hidden_patient_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT r.patient_id
      FROM private.restricted_patients r
     WHERE r.tenant_id IN (SELECT authz.member_tenant_ids())
       AND NOT EXISTS (SELECT 1 FROM authz.tenant_ids_with('privacy:decide') t WHERE t = r.tenant_id)
$$;
REVOKE ALL ON FUNCTION authz.hidden_patient_ids() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION authz.hidden_patient_ids() TO authenticated;
COMMENT ON FUNCTION authz.hidden_patient_ids() IS
    'V2-13 13-02 (D-5): restricted patients of the caller''s clinics where the caller lacks privacy:decide (everyone but the owner). One evaluation per query (uncorrelated subquery in the policies).';

CREATE FUNCTION authz.hidden_visit_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT v.id
      FROM private.restricted_patients r
      JOIN public.visits v ON v.tenant_id = r.tenant_id AND v.patient_id = r.patient_id
     WHERE r.tenant_id IN (SELECT authz.member_tenant_ids())
       AND NOT EXISTS (SELECT 1 FROM authz.tenant_ids_with('privacy:decide') t WHERE t = r.tenant_id)
$$;
REVOKE ALL ON FUNCTION authz.hidden_visit_ids() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION authz.hidden_visit_ids() TO authenticated;
COMMENT ON FUNCTION authz.hidden_visit_ids() IS
    'V2-13 13-02 (D-5): the visits of authz.hidden_patient_ids() (for the visit-linked tables).';

-- 13-05a (review H-1, A-1, A-2, A-3): the child rows of a hidden patient's prescriptions, invoices and referrals (items, payments, refunds,
-- storage objects) are hidden through their parent ids.
CREATE FUNCTION authz.hidden_prescription_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT x.id FROM public.prescriptions x
     WHERE x.patient_id IN (SELECT authz.hidden_patient_ids())
$$;
CREATE FUNCTION authz.hidden_invoice_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT x.id FROM public.invoices x
     WHERE x.patient_id IN (SELECT authz.hidden_patient_ids())
$$;
CREATE FUNCTION authz.hidden_referral_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT x.id FROM public.referrals x
     WHERE x.patient_id IN (SELECT authz.hidden_patient_ids())
$$;
REVOKE ALL ON FUNCTION authz.hidden_prescription_ids() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION authz.hidden_invoice_ids() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION authz.hidden_referral_ids() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION authz.hidden_prescription_ids() TO authenticated;
GRANT EXECUTE ON FUNCTION authz.hidden_invoice_ids() TO authenticated;
GRANT EXECUTE ON FUNCTION authz.hidden_referral_ids() TO authenticated;
COMMENT ON FUNCTION authz.hidden_prescription_ids() IS 'V2-13 13-05a: the prescriptions of authz.hidden_patient_ids() (prescription_items, Rx PDFs).';
COMMENT ON FUNCTION authz.hidden_invoice_ids() IS 'V2-13 13-05a: the invoices of authz.hidden_patient_ids() (items, payments, refunds, receipts).';
COMMENT ON FUNCTION authz.hidden_referral_ids() IS 'V2-13 13-05a: the referrals of authz.hidden_patient_ids() (referral letters).';

DO $$
DECLARE
    r record;
    v_clause text;
BEGIN
    FOR r IN
        SELECT p.tablename, p.policyname, p.qual, t.col
          FROM pg_policies p
          JOIN (VALUES ('patients', 'id'), ('visits', 'patient_id'), ('consultations', 'patient_id'),
                       ('consultation_diagnoses', 'patient_id'), ('prescriptions', 'patient_id'), ('patient_documents', 'patient_id'),
                       ('referrals', 'patient_id'), ('invoices', 'patient_id'), ('follow_ups', 'patient_id'),
                       ('waitlist_entries', 'patient_id'), ('consent_records', 'patient_id'), ('communication_queue', 'patient_id'),
                       ('clinical_notes', 'visit_id'), ('visit_revisions', 'visit_id'), ('queue_tokens', 'visit_id'),
                       ('appointment_reminders', 'visit_id'), ('prescription_items', 'prescription_id'),
                       ('invoice_items', 'invoice_id'), ('payments', 'invoice_id'), ('invoice_refunds', 'invoice_id'),
                       ('in_app_notifications', 'metadata')) AS t(tab, col) ON t.tab = p.tablename
         WHERE p.schemaname = 'public' AND p.cmd IN ('SELECT', 'UPDATE', 'DELETE', 'ALL') AND p.qual IS NOT NULL
           -- in_app_notifications: reads only (its UPDATE policy keeps WITH CHECK = USING for the recipient's read state).
           AND NOT (p.tablename = 'in_app_notifications' AND p.cmd <> 'SELECT')
    LOOP
        v_clause := CASE
            WHEN r.col = 'id' THEN '(id <> ALL (ARRAY(SELECT authz.hidden_patient_ids())))'
            WHEN r.col = 'patient_id' THEN '(patient_id IS NULL OR patient_id <> ALL (ARRAY(SELECT authz.hidden_patient_ids())))'
            WHEN r.col = 'prescription_id' THEN '(prescription_id <> ALL (ARRAY(SELECT authz.hidden_prescription_ids())))'
            WHEN r.col = 'invoice_id' THEN '(invoice_id <> ALL (ARRAY(SELECT authz.hidden_invoice_ids())))'
            WHEN r.col = 'metadata' THEN '(coalesce(metadata ->> ''patient_id'', '''') <> ALL (ARRAY(SELECT h::text FROM authz.hidden_patient_ids() h)))'
            ELSE '(visit_id IS NULL OR visit_id <> ALL (ARRAY(SELECT authz.hidden_visit_ids())))'
        END;
        -- communication_queue: also a row with no patient but an appointment of a hidden patient.
        IF r.tablename = 'communication_queue' THEN
            v_clause := v_clause || ' AND (appointment_id IS NULL OR appointment_id <> ALL (ARRAY(SELECT authz.hidden_visit_ids())))';
        END IF;
        EXECUTE format('ALTER POLICY %I ON public.%I USING ((%s) AND %s)', r.policyname, r.tablename, r.qual, v_clause);
    END LOOP;
    -- Storage objects of a hidden patient (13-05a A-2): Rx PDFs by visit, receipts by invoice, lab files by patient, letters by referral.
    FOR r IN
        SELECT p.policyname, p.qual FROM pg_policies p
         WHERE p.schemaname = 'storage' AND p.tablename = 'objects' AND p.cmd = 'SELECT'
           AND p.policyname IN ('prescriptions_rx_select', 'prescriptions_receipt_select', 'clinic_records_lab_select',
                                'clinic_records_referral_letter_select')
    LOOP
        v_clause := CASE r.policyname
            WHEN 'prescriptions_rx_select' THEN
                '(split_part(name, ''/'', 2) <> ALL (ARRAY(SELECT h::text FROM authz.hidden_visit_ids() h)))'
            WHEN 'prescriptions_receipt_select' THEN
                '(split_part(name, ''/'', 3) <> ALL (ARRAY(SELECT ''inv_'' || h::text || ''.pdf'' FROM authz.hidden_invoice_ids() h)))'
            WHEN 'clinic_records_lab_select' THEN
                '(split_part(name, ''/'', 4) <> ALL (ARRAY(SELECT h::text FROM authz.hidden_patient_ids() h)))'
            ELSE '(split_part(name, ''/'', 4) <> ALL (ARRAY(SELECT h::text FROM authz.hidden_referral_ids() h)))'
        END;
        EXECUTE format('ALTER POLICY %I ON storage.objects USING ((%s) AND %s)', r.policyname, r.qual, v_clause);
    END LOOP;
END;
$$;

-- 4. Writes to a restricted patient's records ----------------------------------------------------------------------------------------------
CREATE FUNCTION private.refuse_restricted_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF private.retention_active() OR private.privacy_active() THEN
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'patients' THEN
        -- Member edits only: the system paths on a patient row (an opt-out reply) stay open.
        IF auth.uid() IS NOT NULL AND private.restricted_lookup(NEW.tenant_id, NEW.id, NULL) THEN
            RAISE EXCEPTION 'PATIENT_RESTRICTED' USING ERRCODE = 'P0001';
        END IF;
    ELSIF TG_ARGV[0] = 'visit' THEN
        IF NEW.visit_id IS NOT NULL AND private.restricted_lookup(NEW.tenant_id, NULL, NEW.visit_id) THEN
            RAISE EXCEPTION 'PATIENT_RESTRICTED' USING ERRCODE = 'P0001';
        END IF;
    ELSIF NEW.patient_id IS NOT NULL AND private.restricted_lookup(NEW.tenant_id, NEW.patient_id, NULL) THEN
        RAISE EXCEPTION 'PATIENT_RESTRICTED' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.refuse_restricted_write() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.refuse_restricted_write() IS
    'V2-13 13-02 (D-4): BEFORE INSERT/UPDATE on the clinical tables: PATIENT_RESTRICTED for a restricted patient''s rows, for every actor (the owner reads, never writes); patients: member edits only. Passes inside the privacy commands and retention executors.';

DO $$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT * FROM (VALUES ('patients', 'patient'), ('visits', 'patient'), ('consultations', 'patient'),
                              ('consultation_diagnoses', 'patient'), ('prescriptions', 'patient'), ('patient_documents', 'patient'),
                              ('referrals', 'patient'), ('invoices', 'patient'), ('follow_ups', 'patient'),
                              ('waitlist_entries', 'patient'), ('clinical_notes', 'visit'), ('visit_revisions', 'visit'),
                              ('queue_tokens', 'visit')) AS t(tab, link)
    LOOP
        EXECUTE format('CREATE TRIGGER %I BEFORE %s ON public.%I FOR EACH ROW EXECUTE FUNCTION private.refuse_restricted_write(%L)',
                       r.tab || '_restricted_write', CASE WHEN r.tab = 'patients' THEN 'UPDATE' ELSE 'INSERT OR UPDATE' END,
                       r.tab, r.link);
    END LOOP;
END;
$$;

-- 5. Definer reads ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.api_v1_refusal(p_message text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_message = 'SLOT_TAKEN' THEN 'SLOT_TAKEN'
        WHEN p_message IN ('SLOT_OFF_DUTY', 'SLOT_BLOCKED', 'SLOT_IN_PAST') THEN 'SLOT_UNAVAILABLE'
        WHEN p_message = 'ROW_CHANGED' THEN 'ROW_CHANGED'
        WHEN p_message IN ('VISIT_NOT_FOUND', 'PATIENT_NOT_FOUND', 'DOCTOR_NOT_FOUND', 'NOT_FOUND', 'SUBJECT_MISMATCH',
                           'PATIENT_RESTRICTED') THEN 'NOT_FOUND'
        WHEN p_message = 'INPUT_INVALID' THEN 'VALIDATION_FAILED'
        WHEN p_message IN ('VISIT_NOT_RESCHEDULABLE', 'VISIT_NOT_CANCELLABLE') THEN 'INVALID_STATE'
        WHEN p_message = 'IDEMPOTENCY_MISMATCH' THEN 'IDEMPOTENCY_MISMATCH'
        WHEN p_message = 'FORBIDDEN' THEN 'SCOPE_DENIED'
        ELSE NULL
    END
$$;

-- find_patient_duplicates, api_v1_patient_lookup, api_v1_appointments_list (restricted patients excluded) and
-- enqueue_webhook_internal (no webhook about a restricted patient): bodies of 000163/000164 plus the V2-13 lines.
CREATE OR REPLACE FUNCTION public.find_patient_duplicates(p_phone text, p_name text, p_dob date, p_age integer)
 RETURNS TABLE(id uuid, full_name text, sex text, age integer, date_of_birth date, phone_last4 text, last_visit_at timestamp with time zone, reasons text[], strength text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_tenant uuid := (SELECT authz.full_tenant_ids() LIMIT 1);
    v_digits text := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
    v_mobile text;
    v_name text := lower(btrim(coalesce(p_name, '')));
    v_nname text;
    v_assist boolean;
BEGIN
    IF v_tenant IS NULL THEN
        RETURN;
    END IF;
    IF NOT public.has_permission(v_tenant, 'patients:view') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- A mobile number is the last ten digits of what was typed, and an Indian mobile starts with 6-9 (the registration rule).
    IF char_length(v_digits) >= 10 AND right(v_digits, 10) ~ '^[6-9][0-9]{9}$' THEN
        v_mobile := right(v_digits, 10);
    END IF;
    IF v_mobile IS NULL AND char_length(v_name) < 3 THEN
        RETURN;
    END IF;

    v_assist := coalesce((SELECT e.enabled FROM public.my_entitlements(v_tenant) e WHERE e.key = 'assist.duplicates'), false);

    IF NOT v_assist THEN
        -- The 08-02 rules: same mobile; the same name with the same date of birth or an age within two years.
        RETURN QUERY
        SELECT m.id, m.full_name, m.sex, m.age, m.date_of_birth, m.phone_last4, m.last_visit_at, m.reasons, 'possible'::text
          FROM (
                SELECT p.id, p.full_name, p.sex, p.age, p.date_of_birth,
                       CASE WHEN char_length(regexp_replace(coalesce(p.phone, ''), '\D', '', 'g')) >= 4
                            THEN right(regexp_replace(p.phone, '\D', '', 'g'), 4) END AS phone_last4,
                       (SELECT max(coalesce(v.scheduled_at, v.created_at))
                          FROM public.visits v
                         WHERE v.tenant_id = v_tenant AND v.patient_id = p.id
                           AND v.status IN ('waiting', 'in_consultation', 'completed')) AS last_visit_at,
                       array_remove(ARRAY[
                           CASE WHEN v_mobile IS NOT NULL
                                     AND right(regexp_replace(coalesce(p.phone, ''), '\D', '', 'g'), 10) = v_mobile
                                THEN 'same_mobile' END,
                           CASE WHEN char_length(v_name) >= 3 AND lower(btrim(p.full_name)) = v_name
                                     AND p_dob IS NOT NULL AND p.date_of_birth = p_dob
                                THEN 'same_name_dob' END,
                           CASE WHEN char_length(v_name) >= 3 AND lower(btrim(p.full_name)) = v_name
                                     AND p_age IS NOT NULL AND p.age IS NOT NULL AND abs(p.age - p_age) <= 2
                                THEN 'same_name_age' END
                       ], NULL) AS reasons
                  FROM public.patients p
                 WHERE p.tenant_id = v_tenant AND NOT p.is_deleted AND p.erased_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM private.restricted_patients rp WHERE rp.tenant_id = p.tenant_id AND rp.patient_id = p.id)
               ) m
         WHERE cardinality(m.reasons) > 0
         ORDER BY (m.reasons @> ARRAY['same_mobile']) DESC, m.last_visit_at DESC NULLS LAST, m.full_name, m.id
         LIMIT 10;
        RETURN;
    END IF;

    -- Smart Assist rules (AI-14). The candidate set is the union of two separately planned lookups (an OR over both made the
    -- planner scan the whole clinic): the mobile (phone trigram index or a short scan) and the normalised name
    -- (idx_patients_name_normalized_trgm, `%` at the default 0.3 threshold, below the 0.6 the rule then applies).
    v_nname := private.name_normalize(p_name);
    RETURN QUERY
    SELECT m.id, m.full_name, m.sex, m.age, m.date_of_birth, m.phone_last4, m.last_visit_at, m.reasons,
           CASE WHEN (m.same_mobile AND m.name_ok) OR (m.name_ok AND m.same_dob) THEN 'strong' ELSE 'possible' END
      FROM (
            SELECT c.id, c.full_name, c.sex, c.age, c.date_of_birth, c.phone_last4, c.last_visit_at,
                   c.same_mobile, c.name_ok, c.same_dob,
                   array_remove(ARRAY[
                       CASE WHEN c.same_mobile THEN 'same_mobile' END,
                       CASE WHEN c.name_ok AND c.same_dob THEN 'same_name_dob' END,
                       CASE WHEN c.name_ok AND c.age_near THEN 'same_name_age' END
                   ], NULL) AS reasons
              FROM (
                    SELECT p.id, p.full_name, p.sex, p.age, p.date_of_birth,
                           CASE WHEN char_length(regexp_replace(coalesce(p.phone, ''), '\D', '', 'g')) >= 4
                                THEN right(regexp_replace(p.phone, '\D', '', 'g'), 4) END AS phone_last4,
                           (SELECT max(coalesce(v.scheduled_at, v.created_at))
                              FROM public.visits v
                             WHERE v.tenant_id = v_tenant AND v.patient_id = p.id
                               AND v.status IN ('waiting', 'in_consultation', 'completed')) AS last_visit_at,
                           (v_mobile IS NOT NULL
                            AND right(regexp_replace(coalesce(p.phone, ''), '\D', '', 'g'), 10) = v_mobile) AS same_mobile,
                           (char_length(v_nname) >= 3
                            AND public.similarity(private.name_normalize(p.full_name), v_nname) >= 0.6) AS name_ok,
                           (p_dob IS NOT NULL AND p.date_of_birth = p_dob) AS same_dob,
                           (p_age IS NOT NULL AND p.age IS NOT NULL AND abs(p.age - p_age) <= 2) AS age_near
                      FROM public.patients p
                     WHERE p.tenant_id = v_tenant AND NOT p.is_deleted AND p.erased_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM private.restricted_patients rp WHERE rp.tenant_id = p.tenant_id AND rp.patient_id = p.id)
                       AND p.id IN (
                           SELECT m1.id FROM public.patients m1
                            WHERE v_mobile IS NOT NULL AND m1.tenant_id = v_tenant AND m1.phone LIKE '%' || v_mobile
                           UNION
                           SELECT m2.id FROM public.patients m2
                            WHERE char_length(v_nname) >= 3 AND m2.tenant_id = v_tenant
                              AND private.name_normalize(m2.full_name) OPERATOR(public.%) v_nname
                       )
                   ) c
           ) m
     WHERE cardinality(m.reasons) > 0
     ORDER BY ((m.same_mobile AND m.name_ok) OR (m.name_ok AND m.same_dob)) DESC, m.same_mobile DESC,
              m.last_visit_at DESC NULLS LAST, m.full_name, m.id
     LIMIT 10;
END;
$function$;

CREATE OR REPLACE FUNCTION public.api_v1_patient_lookup(p_key_hash text, p_mobile text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_p record;
    v_national text := private.indian_mobile_national(p_mobile);
    v_rows jsonb;
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'patients:lookup');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    IF v_national IS NULL THEN
        PERFORM private.api_usage_error(v_p.o_tenant_id, v_p.o_key_id);
        RETURN private.api_v1_answer('VALIDATION_FAILED');
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', x.id,
               'first_name', x.first_name,
               'last_initial', x.last_initial,
               'birth_year', x.birth_year) ORDER BY x.created_at, x.id), '[]'::jsonb)
      INTO v_rows
      FROM (SELECT p.id, p.created_at,
                   left(split_part(btrim(p.full_name), ' ', 1), 60) AS first_name,
                   CASE WHEN btrim(p.full_name) ~ '\s' THEN upper(left(regexp_replace(btrim(p.full_name), '^.*\s', ''), 1)) END AS last_initial,
                   extract(year FROM p.date_of_birth)::integer AS birth_year
              FROM public.patients p
             WHERE p.tenant_id = v_p.o_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM private.restricted_patients rp WHERE rp.tenant_id = p.tenant_id AND rp.patient_id = p.id)
               AND p.phone LIKE '%' || v_national
               AND private.indian_mobile_national(p.phone) = v_national
             ORDER BY p.created_at, p.id
             LIMIT 10) x;
    RETURN private.api_v1_answer(NULL, jsonb_build_object('patients', v_rows));
END;
$function$;

CREATE OR REPLACE FUNCTION public.api_v1_appointments_list(p_key_hash text, p_from date, p_to date, p_patient_id uuid DEFAULT NULL::uuid, p_doctor_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_p record;
    v_to date := coalesce(p_to, p_from);
    v_tz text;
    v_rows jsonb;
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'appointments:read');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    IF p_from IS NULL OR v_to < p_from OR v_to - p_from > 30 THEN
        PERFORM private.api_usage_error(v_p.o_tenant_id, v_p.o_key_id);
        RETURN private.api_v1_answer('VALIDATION_FAILED');
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = v_p.o_tenant_id;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', v.id, 'patient_id', v.patient_id, 'doctor_id', v.doctor_id,
               'scheduled_at', private.api_v1_iso(v.scheduled_at), 'duration_minutes', v.estimated_duration_minutes,
               'status', v.status, 'version', v.row_version) ORDER BY v.scheduled_at, v.id), '[]'::jsonb)
      INTO v_rows
      FROM (SELECT v.* FROM public.visits v
             WHERE v.tenant_id = v_p.o_tenant_id AND v.origin_type = 'scheduled' AND v.scheduled_at IS NOT NULL
               AND v.scheduled_at >= (p_from::timestamp AT TIME ZONE v_tz)
               AND v.scheduled_at < ((v_to + 1)::timestamp AT TIME ZONE v_tz)
               AND (p_patient_id IS NULL OR v.patient_id = p_patient_id)
               AND NOT EXISTS (SELECT 1 FROM private.restricted_patients rp WHERE rp.tenant_id = v.tenant_id AND rp.patient_id = v.patient_id)
               AND (p_doctor_id IS NULL OR v.doctor_id = p_doctor_id)
             ORDER BY v.scheduled_at, v.id
             LIMIT 500) v;
    RETURN private.api_v1_answer(NULL, jsonb_build_object('appointments', v_rows));
END;
$function$;

CREATE OR REPLACE FUNCTION private.enqueue_webhook_internal(p_tenant_id uuid, p_event_type text, p_data jsonb, p_event_key text, p_subscription_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_body TEXT;
    v_patient UUID;
    v_ids UUID[];
BEGIN
    IF p_tenant_id IS NULL
        OR p_event_type IS NULL OR p_event_type !~ '^[a-z][a-z_]*(\.[a-z_]+)*$' OR char_length(p_event_type) > 64
        OR p_data IS NULL OR jsonb_typeof(p_data) <> 'object' OR octet_length(p_data::text) > 4096
        OR p_event_key IS NULL OR char_length(p_event_key) NOT BETWEEN 1 AND 200 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- V2-13 13-02: no webhook about a restricted or erased patient (the subject's patient, or the appointment's).
    v_patient := CASE WHEN coalesce(p_data ->> 'patient_id', '') ~ '^[0-9a-fA-F-]{36}$' THEN (p_data ->> 'patient_id')::uuid END;
    IF v_patient IS NULL AND coalesce(p_data ->> 'appointment_id', '') ~ '^[0-9a-fA-F-]{36}$' THEN
        SELECT v.patient_id INTO v_patient FROM public.visits v
         WHERE v.id = (p_data ->> 'appointment_id')::uuid AND v.tenant_id = p_tenant_id;
    END IF;
    IF v_patient IS NOT NULL AND EXISTS (
        SELECT 1 FROM private.restricted_patients rp WHERE rp.tenant_id = p_tenant_id AND rp.patient_id = v_patient
    ) THEN
        RETURN jsonb_build_object('queued', 0, 'delivery_ids', '[]'::jsonb, 'skipped', 'PATIENT_RESTRICTED');
    END IF;

    v_body := jsonb_build_object(
        'id', gen_random_uuid(),
        'event', p_event_type,
        'created_at', private.webhook_iso(now()),
        'data', p_data
    )::text;

    WITH inserted AS (
        INSERT INTO public.webhook_delivery_queue
            (tenant_id, subscription_id, event_type, payload, status, retry_count, max_retries, next_retry_at, event_key)
        SELECT p_tenant_id, s.id, p_event_type, v_body, 'pending', 0, 5, now(), p_event_key
          FROM public.webhook_subscriptions s
         WHERE s.tenant_id = p_tenant_id
           AND s.is_active
           AND CASE
                   WHEN p_subscription_id IS NULL THEN s.event_types @> ARRAY[p_event_type]
                   ELSE s.id = p_subscription_id
               END
        ON CONFLICT (subscription_id, event_key) WHERE event_key IS NOT NULL DO NOTHING
        RETURNING id
    )
    SELECT coalesce(array_agg(i.id), ARRAY[]::UUID[]) INTO v_ids FROM inserted i;

    RETURN jsonb_build_object('queued', cardinality(v_ids), 'delivery_ids', to_jsonb(v_ids));
END;
$function$;

-- 6. Privacy requests ------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.privacy_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    patient_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('access', 'correction', 'erasure', 'grievance', 'consent_withdrawal')),
    status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'scheduled', 'executed', 'withdrawn', 'rejected')),
    decision text CHECK (decision IN ('restrict', 'erase', 'reject', 'fulfil')),
    note text CHECK (char_length(note) <= 1000),
    decision_reason text CHECK (char_length(decision_reason) <= 500),
    requested_by uuid NOT NULL REFERENCES auth.users (id),
    decided_by uuid REFERENCES auth.users (id),
    withdrawn_by uuid REFERENCES auth.users (id),
    received_at timestamptz NOT NULL DEFAULT now(),
    due_at timestamptz NOT NULL,
    decided_at timestamptz,
    cooloff_until timestamptz,
    executed_at timestamptz,
    withdrawn_at timestamptz,
    execution jsonb,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, patient_id) REFERENCES public.patients (tenant_id, id) ON DELETE RESTRICT,
    CHECK ((decision IS NULL) = (decided_at IS NULL)),
    CHECK (decision IS NULL OR (kind = 'erasure') = (decision IN ('restrict', 'erase')) OR decision = 'reject'),
    CHECK ((status = 'scheduled') = (decision = 'erase' AND executed_at IS NULL AND withdrawn_at IS NULL))
);
CREATE INDEX privacy_requests_tenant_open ON public.privacy_requests (tenant_id, due_at) WHERE status IN ('received', 'scheduled');
CREATE INDEX privacy_requests_tenant_patient ON public.privacy_requests (tenant_id, patient_id, received_at DESC);
CREATE INDEX privacy_requests_tenant_received ON public.privacy_requests (tenant_id, received_at DESC, id DESC);
CREATE INDEX privacy_requests_requested_by ON public.privacy_requests (requested_by);
CREATE INDEX privacy_requests_decided_by ON public.privacy_requests (decided_by);
CREATE INDEX privacy_requests_withdrawn_by ON public.privacy_requests (withdrawn_by);
ALTER TABLE public.privacy_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.privacy_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.privacy_requests TO authenticated;
GRANT SELECT ON public.privacy_requests TO service_role;
CREATE POLICY privacy_requests_select ON public.privacy_requests FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.tenant_ids_with('privacy:request'))
           AND patient_id <> ALL (ARRAY(SELECT authz.hidden_patient_ids())));
COMMENT ON TABLE public.privacy_requests IS
    'V2-13 13-02 (P1-11, D-9): data principal rights requests (access, correction, erasure, grievance, consent withdrawal) with the 30-day decision due date; erasure decided restrict / erase / reject by the owner, other kinds fulfil / reject. Written only by the privacy commands. SELECT: privacy:request holders (owner, admin, doctor, receptionist), restricted patients hidden from non-owners.';

CREATE POLICY tenant_retention_settings_select ON public.tenant_retention_settings FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.tenant_ids_with('privacy:request')));

ALTER TABLE public.consent_records ADD COLUMN guardian_name text CHECK (char_length(guardian_name) <= 120);
ALTER TABLE public.consent_records ADD COLUMN guardian_relation text CHECK (char_length(guardian_relation) <= 60);

-- Shared checks of the privacy commands: actor, active clinic, permission. Returns the caller.
CREATE FUNCTION private.privacy_guard(p_tenant uuid, p_perm text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT public.has_permission(p_tenant, p_perm) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN v_uid;
END;
$$;
REVOKE ALL ON FUNCTION private.privacy_guard(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- The caller's role in the clinic (for the audit row).
CREATE FUNCTION private.privacy_actor_role(p_tenant uuid, p_user uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((SELECT m.role FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.user_id = p_user), 'system');
$$;
REVOKE ALL ON FUNCTION private.privacy_actor_role(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A restriction: the row, the patient status (read by the inbound reply route) and the patient's share links revoked.
CREATE FUNCTION private.restrict_patient(p_tenant uuid, p_patient uuid, p_request uuid, p_reason text, p_by uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
    PERFORM set_config('clinicos.privacy', 'on', true);
    INSERT INTO private.restricted_patients (tenant_id, patient_id, request_id, reason, restricted_by, prior_status)
    VALUES (p_tenant, p_patient, p_request, p_reason, p_by,
            (SELECT p.status FROM public.patients p WHERE p.tenant_id = p_tenant AND p.id = p_patient))
    ON CONFLICT (tenant_id, patient_id) DO NOTHING;
    UPDATE public.patients p SET status = 'restricted'
     WHERE p.tenant_id = p_tenant AND p.id = p_patient AND p.status IS DISTINCT FROM 'erased';
    UPDATE public.document_share_tokens s SET revoked_at = now()
     WHERE s.tenant_id = p_tenant AND s.revoked_at IS NULL
       AND s.id IN (SELECT x.id FROM private.patient_share_tokens(p_tenant, p_patient) x);
    PERFORM set_config('clinicos.privacy', 'off', true);
END;
$$;
REVOKE ALL ON FUNCTION private.restrict_patient(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The share tokens of every resource of a patient (documents, prescriptions, invoices, referrals, appointments).
CREATE FUNCTION private.patient_share_tokens(p_tenant uuid, p_patient uuid)
RETURNS TABLE (id uuid)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT s.id FROM public.document_share_tokens s
     WHERE s.tenant_id = p_tenant
       AND ((s.resource_type = 'patient_document' AND coalesce(s.resource_id, s.document_id) IN (
                 SELECT d.id FROM public.patient_documents d WHERE d.tenant_id = p_tenant AND d.patient_id = p_patient))
         OR (s.resource_type = 'prescription' AND s.resource_id IN (
                 SELECT r.id FROM public.prescriptions r WHERE r.tenant_id = p_tenant AND r.patient_id = p_patient))
         OR (s.resource_type = 'invoice' AND s.resource_id IN (
                 SELECT i.id FROM public.invoices i WHERE i.tenant_id = p_tenant AND i.patient_id = p_patient))
         OR (s.resource_type = 'referral' AND s.resource_id IN (
                 SELECT f.id FROM public.referrals f WHERE f.tenant_id = p_tenant AND f.patient_id = p_patient))
         OR (s.resource_type = 'appointment' AND s.resource_id IN (
                 SELECT v.id FROM public.visits v WHERE v.tenant_id = p_tenant AND v.patient_id = p_patient)));
$$;
REVOKE ALL ON FUNCTION private.patient_share_tokens(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.privacy_request_create(
    p_tenant_id uuid, p_patient_id uuid, p_kind text, p_note text, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:request');
    v_replay jsonb;
    v_id uuid;
    v_at timestamptz := now();
    v_note text := NULLIF(btrim(p_note), '');
BEGIN
    IF p_patient_id IS NULL OR p_kind IS NULL
       OR p_kind NOT IN ('access', 'correction', 'erasure', 'grievance', 'consent_withdrawal')
       OR char_length(v_note) > 1000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- A deleted patient, or a restricted one for a non-owner, reads like a foreign one.
    IF NOT EXISTS (SELECT 1 FROM public.patients p
                    WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted)
       OR (NOT public.has_permission(p_tenant_id, 'privacy:decide') AND private.patient_is_restricted(p_tenant_id, p_patient_id)) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.privacy_request_create',
                                      private.command_request_hash(jsonb_build_object('patient', p_patient_id, 'kind', p_kind,
                                                                                      'note', v_note)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    INSERT INTO public.privacy_requests (tenant_id, patient_id, kind, note, requested_by, received_at, due_at)
    VALUES (p_tenant_id, p_patient_id, p_kind, v_note, v_uid, v_at, v_at + INTERVAL '30 days')
    RETURNING id INTO v_id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, private.privacy_actor_role(p_tenant_id, v_uid), 'privacy.request.created', 'privacy_request', v_id,
            jsonb_build_object('kind', p_kind, 'patient_id', p_patient_id));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'request_id', v_id, 'status', 'received',
        'due_at', to_char((v_at + INTERVAL '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'replayed', false));
END;
$$;
REVOKE ALL ON FUNCTION public.privacy_request_create(uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.privacy_request_create(uuid, uuid, text, text, uuid) TO authenticated;
COMMENT ON FUNCTION public.privacy_request_create(uuid, uuid, text, text, uuid) IS
    'V2-13 13-02 (P1-11): records a rights request (access, correction, erasure, grievance, consent_withdrawal) for a patient of the active clinic; privacy:request. due_at = now + 30 days (D-9). Request-id replay. Audited privacy.request.created (kind and patient id; never the note).';

CREATE FUNCTION public.privacy_request_decide(
    p_tenant_id uuid, p_request_id uuid, p_decision text, p_reason text, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_req public.privacy_requests;
    v_reason text := NULLIF(btrim(p_reason), '');
    v_status text;
    v_cooloff timestamptz;
BEGIN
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
$$;
REVOKE ALL ON FUNCTION public.privacy_request_decide(uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.privacy_request_decide(uuid, uuid, text, text, uuid) TO authenticated;
COMMENT ON FUNCTION public.privacy_request_decide(uuid, uuid, text, text, uuid) IS
    'V2-13 13-02 (D-2, D-4): the owner (privacy:decide) decides a received request with a reason (3..500). Erasure: restrict (restricted now, executed), erase (restricted now, scheduled: privacy.execute job at cooloff_until = now, or now + 24 h when the owner also requested it), reject. Other kinds: fulfil or reject. A restriction revokes the patient''s share links. Request-id replay; audited privacy.request.decided.';

CREATE FUNCTION public.privacy_request_withdraw(p_tenant_id uuid, p_request_id uuid, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:request');
    v_replay jsonb;
    v_req public.privacy_requests;
BEGIN
    IF p_request_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.privacy_request_withdraw',
                                      private.command_request_hash(jsonb_build_object('request', p_request_id)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- The row lock serialises the withdrawal with the execution job (which re-checks the status under the same lock).
    SELECT * INTO v_req FROM public.privacy_requests r WHERE r.id = p_request_id AND r.tenant_id = p_tenant_id FOR UPDATE;
    IF NOT FOUND OR (NOT public.has_permission(p_tenant_id, 'privacy:decide')
                     AND private.patient_is_restricted(p_tenant_id, v_req.patient_id) AND v_req.status <> 'scheduled') THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- Only the requester or the owner withdraws.
    IF v_req.requested_by <> v_uid AND NOT public.has_permission(p_tenant_id, 'privacy:decide') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_req.status NOT IN ('received', 'scheduled') THEN
        RAISE EXCEPTION 'REQUEST_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF v_req.status = 'scheduled' THEN
        -- The erase decision's restriction goes with it (a separate restriction stays).
        PERFORM set_config('clinicos.privacy', 'on', true);
        -- 13-05a (A-6): another executed restrict (or scheduled erase) of the same patient keeps the restriction (it takes over the row).
        UPDATE private.restricted_patients x
           SET request_id = (SELECT r.id FROM public.privacy_requests r
                              WHERE r.tenant_id = p_tenant_id AND r.patient_id = v_req.patient_id AND r.id <> v_req.id
                                AND ((r.decision = 'restrict' AND r.status = 'executed') OR (r.decision = 'erase' AND r.status IN ('scheduled', 'executed')))
                              ORDER BY r.decided_at DESC LIMIT 1)
         WHERE x.tenant_id = p_tenant_id AND x.patient_id = v_req.patient_id AND x.request_id = v_req.id;
        WITH d AS (
            DELETE FROM private.restricted_patients x
             WHERE x.tenant_id = p_tenant_id AND x.patient_id = v_req.patient_id AND x.request_id IS NULL
               AND x.reason <> 'erasure' AND x.reason NOT LIKE 'retention:%'
               AND NOT EXISTS (SELECT 1 FROM public.privacy_requests r
                                WHERE r.tenant_id = p_tenant_id AND r.patient_id = v_req.patient_id AND r.id <> v_req.id
                                  AND ((r.decision = 'restrict' AND r.status = 'executed') OR (r.decision = 'erase' AND r.status IN ('scheduled', 'executed'))))
            RETURNING x.prior_status
        )
        UPDATE public.patients p SET status = coalesce((SELECT d.prior_status FROM d), 'active')
         WHERE p.tenant_id = p_tenant_id AND p.id = v_req.patient_id AND p.status = 'restricted'
           AND EXISTS (SELECT 1 FROM d);
        PERFORM set_config('clinicos.privacy', 'off', true);
        UPDATE ops.jobs j SET status = 'cancelled', finished_at = now(), updated_at = now()
         WHERE j.dedupe_key = 'privacy-execute:' || v_req.id::text AND j.status = 'pending';
    END IF;

    UPDATE public.privacy_requests r
       SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = v_uid
     WHERE r.id = v_req.id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, private.privacy_actor_role(p_tenant_id, v_uid), 'privacy.request.withdrawn', 'privacy_request', v_req.id,
            jsonb_build_object('kind', v_req.kind, 'patient_id', v_req.patient_id, 'was', v_req.status));

    RETURN private.command_complete(p_tenant_id, p_client_request_id,
                                    jsonb_build_object('request_id', v_req.id, 'status', 'withdrawn', 'replayed', false));
END;
$$;
REVOKE ALL ON FUNCTION public.privacy_request_withdraw(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.privacy_request_withdraw(uuid, uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.privacy_request_withdraw(uuid, uuid, uuid) IS
    'V2-13 13-02: the requester or the owner withdraws a received or scheduled (not yet executed) request; a scheduled erasure''s restriction is lifted and its job cancelled. Request-id replay; audited privacy.request.withdrawn.';

CREATE FUNCTION public.patient_restriction_lift(p_tenant_id uuid, p_patient_id uuid, p_reason text, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_reason text := NULLIF(btrim(p_reason), '');
    v_n integer;
BEGIN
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
$$;
REVOKE ALL ON FUNCTION public.patient_restriction_lift(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.patient_restriction_lift(uuid, uuid, text, uuid) TO authenticated;
COMMENT ON FUNCTION public.patient_restriction_lift(uuid, uuid, text, uuid) IS
    'V2-13 13-02 (D-4): the owner lifts a restriction with a reason (reversible); refused PATIENT_ERASED for an erased or anonymised patient or one with a scheduled erasure, PATIENT_NOT_RESTRICTED when there is none. Revoked share links stay revoked. Request-id replay; audited privacy.restriction.lifted.';

CREATE FUNCTION public.retention_settings_set(p_tenant_id uuid, p_clinical_years integer, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := private.privacy_guard(p_tenant_id, 'privacy:decide');
    v_replay jsonb;
    v_before integer := private.clinical_years(p_tenant_id);
BEGIN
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
$$;
REVOKE ALL ON FUNCTION public.retention_settings_set(uuid, integer, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retention_settings_set(uuid, integer, uuid) TO authenticated;
COMMENT ON FUNCTION public.retention_settings_set(uuid, integer, uuid) IS
    'V2-13 13-01/13-02 (D-1, C29): the owner sets the clinic''s clinical retention, 3..10 years after the last visit. Request-id replay; audited privacy.retention.updated (before/after).';

-- 7. Guardian consent (D-11) ----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.patient_is_minor(p_tenant uuid, p_patient uuid, p_at timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT CASE
                   WHEN p.date_of_birth IS NOT NULL THEN p.date_of_birth > (p_at - INTERVAL '18 years')::date
                   WHEN p.age IS NOT NULL THEN p.age + extract(year FROM age(p_at, p.created_at)) < 18
                   ELSE false
               END
          FROM public.patients p WHERE p.id = p_patient AND p.tenant_id = p_tenant), false);
$$;
REVOKE ALL ON FUNCTION private.patient_is_minor(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

DROP FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text);
CREATE FUNCTION public.record_consent(p_tenant_id uuid, p_patient_id uuid, p_purpose text, p_status text, p_notice_version text, p_evidence text, p_client_request_id uuid, p_language text DEFAULT 'en'::text, p_channel text DEFAULT NULL::text, p_guardian_name text DEFAULT NULL::text, p_guardian_relation text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_replay jsonb;
    v_notice text := coalesce(NULLIF(btrim(p_notice_version), ''), private.consent_notice_current());
    v_channel text := coalesce(p_channel, CASE WHEN p_purpose = 'appointment_communications' THEN 'whatsapp' END);
    v_guardian text := NULLIF(btrim(p_guardian_name), '');
    v_relation text := NULLIF(btrim(p_guardian_relation), '');
    v_id uuid;
    v_at timestamptz;
    v_result jsonb;
BEGIN
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then patients:edit there.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'patients:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- A member attests; patient_reply and patient_portal records have their own paths.
    IF p_patient_id IS NULL
       OR p_purpose IS NULL OR NOT (p_purpose = ANY (private.consent_purposes()))
       OR p_status IS NULL OR p_status NOT IN ('granted', 'withdrawn')
       OR p_evidence IS DISTINCT FROM 'staff_attestation'
       OR v_notice !~ '^[A-Za-z0-9._-]{1,32}$'
       OR (p_language IS NOT NULL AND p_language !~ '^[a-z]{2}$')
       OR (v_channel IS NOT NULL AND v_channel NOT IN ('whatsapp', 'sms'))
       OR char_length(v_guardian) > 120 OR char_length(v_relation) > 60 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- A soft-deleted or erased patient reads like a foreign one (P0-13, AR-L6); V2-13: so does a restricted one for a non-owner.
    IF NOT EXISTS (SELECT 1 FROM public.patients p
                    WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL)
       OR (NOT public.has_permission(p_tenant_id, 'privacy:decide')
           AND EXISTS (SELECT 1 FROM private.restricted_patients r WHERE r.tenant_id = p_tenant_id AND r.patient_id = p_patient_id)) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- V2-13 D-11: a minor's guardian attests; the guardian defaults to the one on the patient's record.
    IF private.patient_is_minor(p_tenant_id, p_patient_id, now()) THEN
        IF v_guardian IS NULL THEN
            SELECT NULLIF(btrim(p.guardian_name), ''), NULLIF(btrim(p.guardian_relationship), '')
              INTO v_guardian, v_relation
              FROM public.patients p WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id;
        END IF;
        IF p_status = 'granted' AND p_purpose = 'appointment_communications' AND (v_guardian IS NULL OR v_relation IS NULL) THEN
            RAISE EXCEPTION 'GUARDIAN_REQUIRED' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.record_consent',
                                      private.command_request_hash(jsonb_build_object(
                                          'patient', p_patient_id, 'purpose', p_purpose, 'status', p_status, 'notice', v_notice,
                                          'evidence', p_evidence, 'language', p_language, 'channel', v_channel,
                                          'guardian', v_guardian, 'relation', v_relation)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Append the record (recorded_by is forced by the trigger) and its audit row in the same transaction.
    INSERT INTO public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, notice_version, language, channel, evidence,
                                        guardian_name, guardian_relation)
    VALUES (p_tenant_id, p_patient_id, p_purpose, p_status, v_uid, v_notice, p_language, v_channel, p_evidence, v_guardian, v_relation)
    RETURNING id, recorded_at INTO v_id, v_at;

    PERFORM public.log_audit(p_tenant_id,
                             CASE WHEN p_status = 'granted' THEN 'patient.consent.granted' ELSE 'patient.consent.withdrawn' END,
                             'consent', v_id,
                             jsonb_build_object('consent_type', p_purpose, 'status', p_status, 'reason', p_evidence));

    v_result := jsonb_build_object(
        'consent_id', v_id,
        'purpose', p_purpose,
        'status', p_status,
        'recorded_at', to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;
REVOKE ALL ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text, text, text) TO authenticated;
COMMENT ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text, text, text) IS
    'V2-12A 12A-03 (P1-12, D-4) + V2-13 13-02 (D-11): appends one staff-attested consent record (patients:edit, active clinic; restricted patients hidden from non-owners). For a minor the guardian (name, relation; default: the patient record''s guardian) is stored, and granting appointment_communications without one is refused GUARDIAN_REQUIRED. Request-id replay.';

-- 8. Share links (13-05a A-1): no new link to a restricted patient; an existing one answers revoked. Bodies of 000090 / 000092 plus the
-- V2-13 lines.
CREATE FUNCTION private.share_resource_patient(p_tenant uuid, p_type text, p_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT CASE p_type
        WHEN 'patient_document' THEN (SELECT d.patient_id FROM public.patient_documents d WHERE d.tenant_id = p_tenant AND d.id = p_id)
        WHEN 'prescription' THEN (SELECT x.patient_id FROM public.prescriptions x WHERE x.tenant_id = p_tenant AND x.id = p_id)
        WHEN 'invoice' THEN (SELECT x.patient_id FROM public.invoices x WHERE x.tenant_id = p_tenant AND x.id = p_id)
        WHEN 'referral' THEN (SELECT x.patient_id FROM public.referrals x WHERE x.tenant_id = p_tenant AND x.id = p_id)
        WHEN 'appointment' THEN (SELECT x.patient_id FROM public.visits x WHERE x.tenant_id = p_tenant AND x.id = p_id)
    END;
$$;
REVOKE ALL ON FUNCTION private.share_resource_patient(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_share_token(p_resource_type text, p_resource_id uuid)
 RETURNS TABLE(token text, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_tenant UUID;
    v_role TEXT;
    v_id UUID;
    v_token TEXT := encode(extensions.gen_random_bytes(32), 'hex');
    v_expires TIMESTAMPTZ := now() + INTERVAL '7 days';
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
    END IF;

    IF p_resource_type IS NULL OR p_resource_type NOT IN ('patient_document', 'prescription', 'invoice', 'referral') THEN
        RAISE EXCEPTION 'invalid_resource_type' USING ERRCODE = '22023';
    END IF;

    v_tenant := public.share_resource_tenant(p_resource_type, p_resource_id);

    -- 05-02c (R-42): only a resource of the session's active clinic.
    IF v_tenant IS NOT NULL AND v_tenant = (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = v_tenant AND m.user_id = v_uid;
    END IF;

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    -- V2-13 13-05a (A-1): no new link to a restricted patient's record, for anyone (the record is read-only).
    IF private.restricted_lookup(v_tenant, private.share_resource_patient(v_tenant, p_resource_type, p_resource_id), NULL) THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    IF NOT (v_role = ANY (public.share_type_roles(p_resource_type)))
       OR (p_resource_type = 'invoice' AND NOT private.share_invoice_allowed(v_tenant, p_resource_id)) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.document_share_tokens
        (tenant_id, document_id, resource_type, resource_id, token_hash, expires_at, created_by)
    VALUES (
        v_tenant,
        CASE WHEN p_resource_type = 'patient_document' THEN p_resource_id END,
        p_resource_type,
        p_resource_id,
        public.share_token_hash(v_token),
        v_expires,
        v_uid
    )
    RETURNING id INTO v_id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (
        v_tenant,
        v_uid,
        v_role,
        'share_token.create',
        p_resource_type,
        p_resource_id,
        jsonb_build_object('token_id', v_id, 'expires_at', v_expires)
    );

    RETURN QUERY SELECT v_token, v_expires;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_share_token(p_token text, p_kinds text[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    t public.document_share_tokens;
    v_rid UUID;
    v_res JSONB;
    v_clinic JSONB;
    v_level TEXT;
    v_sub_status TEXT;
BEGIN
    IF p_token IS NULL OR length(p_token) < 32 OR length(p_token) > 128 THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    SELECT * INTO t FROM public.document_share_tokens s
    WHERE s.token_hash = public.share_token_hash(p_token)
    FOR UPDATE;

    IF NOT FOUND
       OR t.resource_type NOT IN ('patient_document', 'prescription', 'invoice', 'referral')
       OR p_kinds IS NULL
       OR NOT (t.resource_type = ANY (p_kinds)) THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    -- 05-10a (SUB-02, SUB-D6): the clinic's access level decides before anything of the resource is read.
    v_level := billing_internal.tenant_access_level(t.tenant_id, now());
    IF v_level IS DISTINCT FROM 'full' THEN
        SELECT st.status INTO v_sub_status FROM public.tenant_subscriptions st WHERE st.tenant_id = t.tenant_id;
        -- An expired clinic's prescription resolves to verification metadata only (no file, no access count); nothing
        -- else of a non-full clinic resolves, and nothing at all from `archived` on.
        IF NOT (t.resource_type = 'prescription' AND v_sub_status = 'expired'
                AND t.revoked_at IS NULL AND t.expires_at > now()) THEN
            RETURN jsonb_build_object('status', 'clinic_unavailable');
        END IF;
        -- 05-12 (IND L-4): exactly SUB §7.2's set: clinic name, doctor name and registration number, issue date,
        -- "valid prescription". No patient name, title, file name, MIME type or file.
        SELECT jsonb_build_object(
                   'status', 'ok',
                   'restricted', true,
                   'access', v_level,
                   'resource_type', 'prescription',
                   'clinic', jsonb_build_object('name', c.name),
                   'verification', jsonb_build_object(
                       'valid', r.status = 'active',
                       'doctor_name', nullif(btrim(m.full_name), ''),
                       'doctor_registration_number', nullif(btrim(m.medical_council_reg_no), ''),
                       'issued_on', to_char(public.tenant_local_date(r.tenant_id, coalesce(r.signed_at, r.created_at)), 'YYYY-MM-DD')))
          INTO v_res
          FROM public.prescriptions r
          JOIN public.tenants c ON c.id = r.tenant_id
          LEFT JOIN public.memberships m ON m.tenant_id = r.tenant_id AND m.user_id = r.doctor_id
         WHERE r.id = t.resource_id AND r.tenant_id = t.tenant_id;
        RETURN coalesce(v_res, jsonb_build_object('status', 'not_found'));
    END IF;

    v_rid := COALESCE(t.resource_id, CASE WHEN t.resource_type = 'patient_document' THEN t.document_id END);

    SELECT jsonb_build_object('name', c.name, 'phone', c.phone, 'address', c.address, 'logo_url', c.logo_url)
    INTO v_clinic
    FROM public.tenants c
    WHERE c.id = t.tenant_id;

    -- V2-13 13-05a (A-1): a restricted patient's link answers revoked (whenever it was made).
    IF t.revoked_at IS NOT NULL
       OR private.restricted_lookup(t.tenant_id, private.share_resource_patient(t.tenant_id, t.resource_type, v_rid), NULL) THEN
        RETURN jsonb_build_object('status', 'revoked', 'clinic', v_clinic - 'address' - 'logo_url');
    END IF;

    IF t.expires_at <= now() THEN
        RETURN jsonb_build_object('status', 'expired', 'clinic', v_clinic - 'address' - 'logo_url');
    END IF;

    v_res := public.share_token_resource(t.tenant_id, t.resource_type, v_rid);
    IF v_res IS NULL THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    UPDATE public.document_share_tokens
    SET access_count = access_count + 1,
        last_accessed_at = now()
    WHERE id = t.id;

    RETURN (v_res - '_bucket' - '_storage_path') || jsonb_build_object(
        'status', 'ok',
        'access', v_level,
        'resource_type', t.resource_type,
        'expires_at', t.expires_at,
        'clinic', v_clinic
    );
END;
$function$;

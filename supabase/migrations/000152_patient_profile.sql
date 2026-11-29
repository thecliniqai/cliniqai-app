-- Migration: 000152_patient_profile.sql
-- V2-11 11-02 (D-3, D-4, D-5; P2-05 patient profile and history; P1-24 documents, PO-5; 09A hand-off Q-5 / T-09A-11 document void; threat T-11-02
-- profile, history, documents; T-11-09 voided documents' share links).
--
-- 1. public.patient_documents gains voided_at, voided_by, void_reason (all three or none; reason 3-500 characters). A document is never deleted
--    (000110 append-only stays); a void keeps the row and the stored file, marks it, and revokes its share links.
-- 2. private.share_token_document_live: BEFORE INSERT on document_share_tokens, a patient document that is voided takes no new share link
--    (DOCUMENT_VOIDED). The document row is read FOR SHARE, so a link created concurrently with a void waits for the void and is then refused.
-- 3. public.patient_profile(p_tenant_id, p_patient_id, p_record_view): the record header and overview in ONE call (INVOKER; VOLATILE only because,
--    when p_record_view is true, it writes the `patient.view` audit row through public.log_audit in the same call: fail-closed, as
--    view_patient_record (09E-14a)). patients:view; NULL for another clinic, a forged tenant, no session, a NULL argument, a deleted patient.
--    Answers: patient (identity, contact, address, emergency contact; allergies and chronic conditions only with consultations:view; the AI
--    objection flag), consents (latest treatment and data_sharing), counts per tab (visits; documents with labs:view; invoices with billing:view,
--    each capped at 1,000), versions (the four clinic domains, same snapshot).
-- 4. public.patient_history_page(p_tenant_id, p_patient_id, p_filters, p_cursor, p_limit): the patient's visits, 20 per page by default, keyset
--    (created_at, id) newest first (lib/pagination/keyset.ts), filters type (scheduled | walk_in), doctor (uuid), from / to (clinic days,
--    YYYY-MM-DD). patients:view for the visit rows; the clinical parts per permission on top of RLS (clinical notes and diagnoses:
--    consultations:view; prescription with its lines: prescriptions:view; the bill: RLS of invoices). Answers the doctors of the patient's visits
--    (the filter's options) and a count capped at 1,000.
-- 5. public.patient_documents_page(p_tenant_id, p_patient_id, p_cursor, p_limit): the patient's documents (labs:view), 20 per page by default,
--    keyset (created_at, id) newest first; a voided document is listed with when, by whom and why.
-- 6. public.void_patient_document(p_tenant_id, p_document_id, p_reason, p_client_request_id): V2-07 command (SECURITY DEFINER: members hold no UPDATE
--    on patient_documents). labs:edit; guard block, command_claim replay before anything else, the row locked; a voided document refuses
--    (DOCUMENT_VOIDED); sets the void, revokes every unrevoked share link of the document, audit `patient_document.void` (metadata: new_status,
--    removed = the number of links revoked; never the reason text). No clinic_versions domain moves: no live screen shows documents.
-- 7. private.log_command_audit: the closed action list gains 'patient_document.void' (body as 000143 printed it, one line changed).
-- 8. Index: visits (tenant_id, patient_id, created_at, id) for the history keyset.
-- Per-migration checklist: every new function search_path ''; the reads INVOKER, EXECUTE authenticated only; the command DEFINER with lock_timeout 2s,
-- EXECUTE authenticated only; the trigger function DEFINER, no EXECUTE grant; three columns and one CHECK added (nullable: expand-safe); no policy
-- or grant change on existing objects. Synthetic data only in tests.

-- 1. Document void columns ----------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.patient_documents
    ADD COLUMN voided_at timestamptz,
    ADD COLUMN voided_by uuid REFERENCES auth.users (id),
    ADD COLUMN void_reason text;
ALTER TABLE public.patient_documents
    ADD CONSTRAINT patient_documents_void_shape CHECK (
        (voided_at IS NULL AND voided_by IS NULL AND void_reason IS NULL)
        OR (voided_at IS NOT NULL AND voided_by IS NOT NULL AND void_reason IS NOT NULL
            AND char_length(btrim(void_reason)) BETWEEN 3 AND 500));
CREATE INDEX idx_patient_documents_voided_by ON public.patient_documents (voided_by);
COMMENT ON COLUMN public.patient_documents.voided_at IS 'V2-11 11-02 (D-5): when the document was voided (public.void_patient_document). The row and the file are kept.';
COMMENT ON COLUMN public.patient_documents.void_reason IS 'V2-11 11-02 (D-5): why the document was voided (3-500 characters, entered by the member who voided it).';

-- 2. No share link for a voided document -------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.share_token_document_live()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_voided timestamptz;
BEGIN
    IF NEW.resource_type = 'patient_document' THEN
        -- FOR SHARE: a void in flight on this document is waited for, then its committed state is read (READ COMMITTED re-check).
        SELECT d.voided_at INTO v_voided
          FROM public.patient_documents d
         WHERE d.tenant_id = NEW.tenant_id AND d.id = coalesce(NEW.document_id, NEW.resource_id)
           FOR SHARE;
        IF v_voided IS NOT NULL THEN
            RAISE EXCEPTION 'DOCUMENT_VOIDED' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.share_token_document_live() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.share_token_document_live() IS
    'V2-11 11-02 (D-5, T-11-09): BEFORE INSERT on document_share_tokens: a voided patient document takes no new share link (DOCUMENT_VOIDED, P0001). The document row is read FOR SHARE so a link created during a void waits and is then refused.';
CREATE TRIGGER document_share_tokens_document_live
    BEFORE INSERT ON public.document_share_tokens
    FOR EACH ROW EXECUTE FUNCTION private.share_token_document_live();

-- 3. The profile ------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.patient_profile(p_tenant_id uuid, p_patient_id uuid, p_record_view boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_p public.patients;
    v_clinical boolean;
    v_labs boolean;
    v_billing boolean;
    v_versions jsonb;
    v_visits integer;
    v_documents integer;
    v_invoices integer;
    v_consents jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_patient_id IS NULL OR p_record_view IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'patients:view') THEN
        RETURN NULL;
    END IF;
    SELECT * INTO v_p FROM public.patients p WHERE p.tenant_id = p_tenant_id AND p.id = p_patient_id AND NOT p.is_deleted;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    -- D-3: once per opening of the record (the layout asks with true; a tab of an open record with false). Fail-closed: log_audit raises when it cannot
    -- write, and the whole call fails with it.
    IF p_record_view THEN
        PERFORM public.log_audit(p_tenant_id, 'patient.view', 'patient', p_patient_id, '{}'::jsonb);
    END IF;

    v_clinical := public.has_permission(p_tenant_id, 'consultations:view');
    v_labs := public.has_permission(p_tenant_id, 'labs:view');
    v_billing := public.has_permission(p_tenant_id, 'billing:view');

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    SELECT count(*)::integer INTO v_visits FROM (
        SELECT 1 FROM public.visits v WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id LIMIT 1001) c;
    IF v_labs THEN
        SELECT count(*)::integer INTO v_documents FROM (
            SELECT 1 FROM public.patient_documents d WHERE d.tenant_id = p_tenant_id AND d.patient_id = p_patient_id LIMIT 1001) c;
    END IF;
    IF v_billing THEN
        SELECT count(*)::integer INTO v_invoices FROM (
            SELECT 1 FROM public.invoices i WHERE i.tenant_id = p_tenant_id AND i.patient_id = p_patient_id LIMIT 1001) c;
    END IF;

    SELECT jsonb_object_agg(t.consent_type, (
               SELECT jsonb_build_object('status', cr.status, 'recorded_at', cr.recorded_at, 'note', cr.note)
                 FROM public.consent_records cr
                WHERE cr.tenant_id = p_tenant_id AND cr.patient_id = p_patient_id AND cr.consent_type = t.consent_type
                ORDER BY cr.recorded_at DESC, cr.id DESC
                LIMIT 1))
      INTO v_consents
      FROM (VALUES ('treatment'), ('data_sharing')) t(consent_type);

    RETURN jsonb_build_object(
        'patient', jsonb_build_object(
            'id', v_p.id, 'full_name', v_p.full_name, 'phone', v_p.phone, 'age', v_p.age, 'sex', v_p.sex, 'date_of_birth', v_p.date_of_birth,
            'abha_id', v_p.abha_id, 'address', v_p.address, 'emergency_contact', v_p.emergency_contact,
            'created_at', v_p.created_at, 'updated_at', v_p.updated_at, 'erased', v_p.erased_at IS NOT NULL,
            'clinical', v_clinical,
            'allergies', CASE WHEN v_clinical THEN to_jsonb(v_p.allergies) END,
            'chronic_conditions', CASE WHEN v_clinical THEN to_jsonb(coalesce(v_p.chronic_conditions, '{}'::text[])) END,
            'ai_objected', v_p.ai_processing_objected, 'ai_objected_at', v_p.objected_at),
        'consents', v_consents,
        'counts', jsonb_build_object(
            'visits', least(v_visits, 1000), 'visits_capped', v_visits > 1000,
            'documents', CASE WHEN v_labs THEN least(v_documents, 1000) END, 'invoices', CASE WHEN v_billing THEN least(v_invoices, 1000) END),
        'versions', v_versions
    );
END;
$$;
REVOKE ALL ON FUNCTION public.patient_profile(uuid, uuid, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.patient_profile(uuid, uuid, boolean) TO authenticated;
COMMENT ON FUNCTION public.patient_profile(uuid, uuid, boolean) IS
    $c$V2-11 11-02 (D-3): the patient record's header and overview in one INVOKER call. patients:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL argument, a missing or deleted patient. p_record_view true writes the patient.view audit row in the same call (fail-closed; once per opening: the record's layout). Returns patient {id, full_name, phone, age, sex, date_of_birth, abha_id, address, emergency_contact, created_at, updated_at, erased, clinical, allergies and chronic_conditions (consultations:view only, else null), ai_objected, ai_objected_at}, consents {treatment, data_sharing: latest {status, recorded_at, note} or null}, counts {visits, visits_capped, documents (labs:view, else null), invoices (billing:view, else null)}, versions.$c$;

-- 4. The visit history -----------------------------------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_visits_tenant_patient_created ON public.visits (tenant_id, patient_id, created_at DESC, id DESC);

CREATE FUNCTION public.patient_history_page(
    p_tenant_id uuid,
    p_patient_id uuid,
    p_filters jsonb DEFAULT '{}'::jsonb,
    p_cursor jsonb DEFAULT NULL,
    p_limit integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_limit integer;
    v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
    v_type text;
    v_doctor uuid;
    v_from date;
    v_to date;
    v_start timestamptz;
    v_end timestamptz;
    v_tz text;
    v_zone text;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_clinical boolean;
    v_rx boolean;
    v_rows jsonb;
    v_doctors jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_newer boolean := false;
    v_older boolean := false;
    v_count integer;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_patient_id IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'patients:view') THEN
        RETURN NULL;
    END IF;
    v_limit := least(p_limit, 100);
    IF jsonb_typeof(v_filters) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_filters) k WHERE k NOT IN ('type', 'doctor', 'from', 'to'))
       OR EXISTS (SELECT 1 FROM jsonb_each(v_filters) e WHERE jsonb_typeof(e.value) <> 'string') THEN
        RETURN NULL;
    END IF;
    v_type := v_filters ->> 'type';
    IF v_type IS NOT NULL AND v_type NOT IN ('scheduled', 'walk_in') THEN
        RETURN NULL;
    END IF;
    IF v_filters ? 'doctor' THEN
        IF (v_filters ->> 'doctor') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN NULL;
        END IF;
        v_doctor := (v_filters ->> 'doctor')::uuid;
    END IF;
    IF (v_filters ? 'from' AND (v_filters ->> 'from') !~ '^\d{4}-\d{2}-\d{2}$')
       OR (v_filters ? 'to' AND (v_filters ->> 'to') !~ '^\d{4}-\d{2}-\d{2}$') THEN
        RETURN NULL;
    END IF;
    BEGIN
        v_from := (v_filters ->> 'from')::date;
        v_to := (v_filters ->> 'to')::date;
    EXCEPTION WHEN others THEN
        RETURN NULL;
    END;
    IF v_from IS NOT NULL AND v_to IS NOT NULL AND v_to < v_from THEN
        RETURN NULL;
    END IF;
    IF NOT private.register_cursor_ok(p_cursor) THEN
        RETURN NULL;
    END IF;
    IF p_cursor IS NOT NULL THEN
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;
    -- The patient must be the clinic's (and not deleted): another clinic's or a deleted patient is NULL, never an empty history.
    IF NOT EXISTS (SELECT 1 FROM public.patients p WHERE p.tenant_id = p_tenant_id AND p.id = p_patient_id AND NOT p.is_deleted) THEN
        RETURN NULL;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    v_zone := CASE WHEN v_tz IN ('Asia/Kolkata', 'Asia/Calcutta') THEN v_tz END;
    IF v_zone IS NULL THEN
        SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    END IF;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_start := CASE WHEN v_from IS NOT NULL THEN v_from::timestamp AT TIME ZONE v_zone END;
    v_end := CASE WHEN v_to IS NOT NULL THEN (v_to + 1)::timestamp AT TIME ZONE v_zone END;

    v_clinical := public.has_permission(p_tenant_id, 'consultations:view');
    v_rx := public.has_permission(p_tenant_id, 'prescriptions:view');

    WITH page AS (
        SELECT v.id, v.created_at, v.scheduled_at, v.status, v.origin_type, v.specialty, v.reason_for_visit, v.doctor_id
          FROM public.visits v
         WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id
           AND (v_type IS NULL OR v.origin_type = v_type)
           AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
           AND (v_start IS NULL OR v.created_at >= v_start)
           AND (v_end IS NULL OR v.created_at < v_end)
           AND (v_dir IS NULL OR (v_dir = 'next' AND (v.created_at, v.id) < (v_cur_at, v_cur_id))
                              OR (v_dir = 'prev' AND (v.created_at, v.id) > (v_cur_at, v_cur_id)))
         ORDER BY CASE WHEN v_dir = 'prev' THEN v.created_at END ASC, CASE WHEN v_dir = 'prev' THEN v.id END ASC,
                  v.created_at DESC, v.id DESC
         LIMIT v_limit
    ), inv AS (
        SELECT DISTINCT ON (i.visit_id) i.visit_id, i.id, i.invoice_number, i.total_amount, i.status
          FROM public.invoices i
         WHERE i.tenant_id = p_tenant_id AND i.visit_id IN (SELECT pg.id FROM page pg)
         ORDER BY i.visit_id, i.created_at DESC, i.id DESC
    ), bal AS (
        SELECT m.invoice_id, sum(m.amount) AS paid
          FROM (SELECT py.invoice_id, py.amount FROM public.payments py
                 WHERE py.tenant_id = p_tenant_id AND py.invoice_id IN (SELECT inv.id FROM inv)
                UNION ALL
                SELECT rf.invoice_id, -rf.amount FROM public.invoice_refunds rf
                 WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id IN (SELECT inv.id FROM inv)) m
         GROUP BY m.invoice_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id,
               'at', pg.created_at,
               'scheduled_at', pg.scheduled_at,
               'status', pg.status,
               'origin_type', pg.origin_type,
               'specialty', pg.specialty,
               'reason', pg.reason_for_visit,
               'token', (SELECT qt.token_number FROM public.queue_tokens qt
                          WHERE qt.tenant_id = p_tenant_id AND qt.visit_id = pg.id ORDER BY qt.date DESC LIMIT 1),
               'doctor', jsonb_build_object('id', pg.doctor_id, 'full_name', d.full_name, 'qualifications', d.qualifications,
                                            'registration', d.medical_council_reg_no),
               'clinical', CASE WHEN v_clinical THEN (
                   SELECT jsonb_build_object('chief_complaints', cn.chief_complaints, 'vitals', cn.vitals, 'notes', cn.clinical_notes,
                                             'advice', to_jsonb(cn.advice), 'investigations', to_jsonb(cn.investigations_advised))
                     FROM public.clinical_notes cn
                    WHERE cn.tenant_id = p_tenant_id AND cn.visit_id = pg.id) END,
               'diagnoses', CASE WHEN v_clinical THEN (
                   SELECT coalesce(jsonb_agg(jsonb_build_object('name', cd.diagnosis_name, 'icd11_code', cd.icd11_code, 'is_chronic', cd.is_chronic)
                                             ORDER BY cd.created_at, cd.id), '[]'::jsonb)
                     FROM public.consultation_diagnoses cd
                    WHERE cd.tenant_id = p_tenant_id AND cd.visit_id = pg.id) END,
               'prescription', CASE WHEN v_rx THEN (
                   SELECT jsonb_build_object('id', rx.id, 'version', rx.version, 'status', rx.status, 'signed_at', rx.signed_at,
                            'items', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                          'medicine_name', pi.medicine_name, 'generic_name', pi.generic_name, 'dose_form', pi.dose_form,
                                          'dosage', pi.dosage, 'timing', pi.timing, 'duration', pi.duration,
                                          'special_instructions', pi.special_instructions) ORDER BY pi.sort_order, pi.id), '[]'::jsonb)
                                        FROM public.prescription_items pi
                                       WHERE pi.tenant_id = p_tenant_id AND pi.prescription_id = rx.id))
                     FROM public.prescriptions rx
                    WHERE rx.tenant_id = p_tenant_id AND rx.visit_id = pg.id
                    ORDER BY (rx.status = 'active') DESC, rx.version DESC
                    LIMIT 1) END,
               'invoice', CASE WHEN inv.id IS NOT NULL THEN jsonb_build_object(
                   'id', inv.id, 'number', inv.invoice_number, 'status', inv.status, 'total', inv.total_amount,
                   'balance', CASE WHEN inv.status IN ('cancelled', 'void') THEN 0
                                   ELSE greatest(inv.total_amount - coalesce(bal.paid, 0), 0) END) END
           ) ORDER BY pg.created_at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.created_at ORDER BY pg.created_at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.created_at DESC, pg.id DESC))[1],
           (array_agg(pg.created_at ORDER BY pg.created_at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.created_at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      LEFT JOIN public.memberships d ON d.tenant_id = p_tenant_id AND d.user_id = pg.doctor_id
      LEFT JOIN inv ON inv.visit_id = pg.id
      LEFT JOIN bal ON bal.invoice_id = inv.id;

    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.visits v
             WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id AND (v.created_at, v.id) > (v_first_at, v_first_id)
               AND (v_type IS NULL OR v.origin_type = v_type) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
               AND (v_start IS NULL OR v.created_at >= v_start) AND (v_end IS NULL OR v.created_at < v_end));
        v_older := EXISTS (
            SELECT 1 FROM public.visits v
             WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id AND (v.created_at, v.id) < (v_last_at, v_last_id)
               AND (v_type IS NULL OR v.origin_type = v_type) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
               AND (v_start IS NULL OR v.created_at >= v_start) AND (v_end IS NULL OR v.created_at < v_end));
    END IF;

    SELECT count(*)::integer INTO v_count FROM (
        SELECT 1 FROM public.visits v
         WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id
           AND (v_type IS NULL OR v.origin_type = v_type) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
           AND (v_start IS NULL OR v.created_at >= v_start) AND (v_end IS NULL OR v.created_at < v_end)
         LIMIT 1001) c;

    -- The filter's doctor options: the doctors of this patient's visits (any filter), by name.
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', x.doctor_id, 'full_name', x.full_name) ORDER BY x.full_name, x.doctor_id), '[]'::jsonb)
      INTO v_doctors
      FROM (SELECT DISTINCT v.doctor_id, m.full_name
              FROM public.visits v
              LEFT JOIN public.memberships m ON m.tenant_id = p_tenant_id AND m.user_id = v.doctor_id
             WHERE v.tenant_id = p_tenant_id AND v.patient_id = p_patient_id AND v.doctor_id IS NOT NULL) x;

    RETURN jsonb_build_object(
        'rows', v_rows,
        'doctors', v_doctors,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'total', least(v_count, 1000),
        'total_capped', v_count > 1000
    );
END;
$$;
REVOKE ALL ON FUNCTION public.patient_history_page(uuid, uuid, jsonb, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.patient_history_page(uuid, uuid, jsonb, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.patient_history_page(uuid, uuid, jsonb, jsonb, integer) IS
    $c$V2-11 11-02 (D-4): a patient's visit history, one keyset page (default 20, capped at 100) newest first by (created_at, id). patients:view; NULL for another clinic, a forged tenant, no session, a NULL argument, a limit below 1, an unknown filter key or value (type scheduled|walk_in, doctor uuid, from/to YYYY-MM-DD clinic days, not reversed), a malformed cursor, a patient not of the clinic or deleted. Rows: id, at, scheduled_at, status, origin_type, specialty, reason, token, doctor {id, full_name, qualifications, registration}; clinical {chief_complaints, vitals, notes, advice, investigations} and diagnoses only with consultations:view; prescription with items only with prescriptions:view; invoice {id, number, status, total, balance} as RLS admits. Also doctors (the filter's options), next_cursor, prev_cursor, total (at most 1,000), total_capped. SECURITY INVOKER: RLS applies.$c$;

-- 5. The documents ---------------------------------------------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_patient_documents_tenant_patient_created ON public.patient_documents (tenant_id, patient_id, created_at DESC, id DESC);

CREATE FUNCTION public.patient_documents_page(
    p_tenant_id uuid,
    p_patient_id uuid,
    p_cursor jsonb DEFAULT NULL,
    p_limit integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_limit integer;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_rows jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_newer boolean := false;
    v_older boolean := false;
    v_count integer;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_patient_id IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'labs:view') THEN
        RETURN NULL;
    END IF;
    v_limit := least(p_limit, 100);
    IF NOT private.register_cursor_ok(p_cursor) THEN
        RETURN NULL;
    END IF;
    IF p_cursor IS NOT NULL THEN
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.patients p WHERE p.tenant_id = p_tenant_id AND p.id = p_patient_id AND NOT p.is_deleted) THEN
        RETURN NULL;
    END IF;

    WITH page AS (
        SELECT d.id, d.title, d.document_type, d.report_date, d.created_at, d.mime_type, d.file_size_bytes, d.is_abnormal, d.notes,
               d.original_filename, d.visit_id, d.uploaded_by, d.voided_at, d.voided_by, d.void_reason
          FROM public.patient_documents d
         WHERE d.tenant_id = p_tenant_id AND d.patient_id = p_patient_id
           AND (v_dir IS NULL OR (v_dir = 'next' AND (d.created_at, d.id) < (v_cur_at, v_cur_id))
                              OR (v_dir = 'prev' AND (d.created_at, d.id) > (v_cur_at, v_cur_id)))
         ORDER BY CASE WHEN v_dir = 'prev' THEN d.created_at END ASC, CASE WHEN v_dir = 'prev' THEN d.id END ASC,
                  d.created_at DESC, d.id DESC
         LIMIT v_limit
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id, 'title', pg.title, 'document_type', pg.document_type, 'report_date', pg.report_date, 'created_at', pg.created_at,
               'mime_type', pg.mime_type, 'file_size_bytes', pg.file_size_bytes, 'is_abnormal', pg.is_abnormal, 'notes', pg.notes,
               'original_filename', pg.original_filename, 'visit_id', pg.visit_id, 'uploaded_by_name', up.full_name,
               'voided', CASE WHEN pg.voided_at IS NOT NULL THEN jsonb_build_object('at', pg.voided_at, 'by_name', vb.full_name, 'reason', pg.void_reason) END
           ) ORDER BY pg.created_at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.created_at ORDER BY pg.created_at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.created_at DESC, pg.id DESC))[1],
           (array_agg(pg.created_at ORDER BY pg.created_at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.created_at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      LEFT JOIN public.memberships up ON up.tenant_id = p_tenant_id AND up.user_id = pg.uploaded_by
      LEFT JOIN public.memberships vb ON vb.tenant_id = p_tenant_id AND vb.user_id = pg.voided_by;

    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (SELECT 1 FROM public.patient_documents d
                            WHERE d.tenant_id = p_tenant_id AND d.patient_id = p_patient_id AND (d.created_at, d.id) > (v_first_at, v_first_id));
        v_older := EXISTS (SELECT 1 FROM public.patient_documents d
                            WHERE d.tenant_id = p_tenant_id AND d.patient_id = p_patient_id AND (d.created_at, d.id) < (v_last_at, v_last_id));
    END IF;
    SELECT count(*)::integer INTO v_count FROM (
        SELECT 1 FROM public.patient_documents d WHERE d.tenant_id = p_tenant_id AND d.patient_id = p_patient_id LIMIT 1001) c;

    RETURN jsonb_build_object(
        'rows', v_rows,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'total', least(v_count, 1000),
        'total_capped', v_count > 1000
    );
END;
$$;
REVOKE ALL ON FUNCTION public.patient_documents_page(uuid, uuid, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.patient_documents_page(uuid, uuid, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.patient_documents_page(uuid, uuid, jsonb, integer) IS
    $c$V2-11 11-02 (D-5): a patient's documents, one keyset page (default 20, capped at 100) newest first by (created_at, id). labs:view; NULL for another clinic, a forged tenant, no session, a NULL argument, a limit below 1, a malformed cursor, a patient not of the clinic or deleted. Rows: id, title, document_type, report_date, created_at, mime_type, file_size_bytes, is_abnormal, notes, original_filename, visit_id, uploaded_by_name, voided {at, by_name, reason} or null. Also next_cursor, prev_cursor, total (at most 1,000), total_capped. SECURITY INVOKER: RLS applies.$c$;

-- 6. Document void ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.void_patient_document(
    p_tenant_id uuid,
    p_document_id uuid,
    p_reason text,
    p_client_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_reason text := btrim(p_reason);
    v_replay jsonb;
    v_doc public.patient_documents;
    v_now timestamptz := now();
    v_revoked integer;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'labs:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_document_id IS NULL OR v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'VOID_REASON_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.void_patient_document',
                                      private.command_request_hash(jsonb_build_object('document', p_document_id, 'reason', v_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT * INTO v_doc FROM public.patient_documents d WHERE d.tenant_id = p_tenant_id AND d.id = p_document_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_doc.voided_at IS NOT NULL THEN
        RAISE EXCEPTION 'DOCUMENT_VOIDED' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.patient_documents d
       SET voided_at = v_now, voided_by = v_uid, void_reason = v_reason, updated_at = v_now
     WHERE d.tenant_id = p_tenant_id AND d.id = p_document_id;

    -- T-11-09: every share link of the document stops at once (`/r/<token>` and the report view answer "revoked").
    UPDATE public.document_share_tokens s
       SET revoked_at = v_now
     WHERE s.tenant_id = p_tenant_id
       AND s.resource_type = 'patient_document'
       AND coalesce(s.resource_id, s.document_id) = p_document_id
       AND s.revoked_at IS NULL;
    GET DIAGNOSTICS v_revoked = ROW_COUNT;

    PERFORM private.log_command_audit(p_tenant_id, 'patient_document.void', 'patient_document', p_document_id,
                                      jsonb_build_object('new_status', 'voided', 'removed', v_revoked));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'document_id', p_document_id, 'voided_at', v_now, 'void_reason', v_reason, 'links_revoked', v_revoked, 'replayed', false));
END;
$$;
REVOKE ALL ON FUNCTION public.void_patient_document(uuid, uuid, text, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.void_patient_document(uuid, uuid, text, uuid) TO authenticated;
COMMENT ON FUNCTION public.void_patient_document(uuid, uuid, text, uuid) IS
    $c$V2-11 11-02 (D-5; 09A Q-5): voids a patient document: the row and its file are kept (000110), voided_at/by/reason are set and every unrevoked share link of the document is revoked in the same transaction. labs:edit in the session's active full clinic. Guard block, command_claim replay before anything else (same id = the first answer, replayed true), the document locked; VOID_REASON_INVALID (reason 3-500 characters), DOCUMENT_NOT_FOUND (P0002), DOCUMENT_VOIDED. Audit patient_document.void {new_status, removed = links revoked}. Result: document_id, voided_at, void_reason, links_revoked, replayed, versions.$c$;

-- 7. Command audit: the void action -----------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.log_command_audit(p_tenant uuid, p_action text, p_entity_type text, p_entity_id uuid, p_metadata jsonb)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_id bigint;
    v_key text;
    v_value jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM authz.active_tenant_id() THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.user_id = v_uid;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    -- Only the actions a command writes (log_audit refuses these): a closed list.
    IF p_action IS NULL OR p_action NOT IN ('visit.complete_and_sign', 'visit.reopen_for_amendment', 'visit.amend_finalized',
                                            'invoice.create', 'queue.check_in',
                                            'visit.consultation_start', 'visit.complete_at_desk',
                                            'visit.reschedule', 'visit.no_show', 'visit.cancel', 'visit.confirm',
                                            'visit.auto_promoted_from_waitlist', 'waitlist.add', 'waitlist.promote',
                                            'visit.create', 'consultation.draft_save', 'prescription.lines_change', 'patient.allergies_record', 'visit.repeat_plan',
                                            'invoice.item_add', 'invoice.item_update', 'invoice.item_remove', 'invoice.discount_set',
                                            'invoice.cancel', 'invoice.refund', 'invoice.void', 'patient_document.void')
       OR p_entity_type IS NULL OR p_entity_type !~ '^[a-z][a-z0-9_]{0,49}$'
       OR (p_metadata IS NOT NULL AND (jsonb_typeof(p_metadata) <> 'object' OR octet_length(p_metadata::text) > 4096)) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Metadata: the same allow-listed keys and bounded scalar values as public.log_audit.
    IF p_metadata IS NOT NULL THEN
        IF (SELECT count(*) FROM jsonb_object_keys(p_metadata)) > 20 THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        FOR v_key, v_value IN SELECT e.key, e.value FROM jsonb_each(p_metadata) e LOOP
            IF NOT (v_key = ANY (private.audit_metadata_keys())) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
            IF jsonb_typeof(v_value) = 'array' THEN
                IF jsonb_array_length(v_value) > 50
                   OR EXISTS (
                       SELECT 1 FROM jsonb_array_elements(v_value) a(el)
                        WHERE jsonb_typeof(a.el) NOT IN ('string', 'number', 'boolean', 'null')
                           OR (jsonb_typeof(a.el) = 'string' AND char_length(a.el #>> '{}') > 500)
                   ) THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSIF jsonb_typeof(v_value) = 'object'
                  OR (jsonb_typeof(v_value) = 'string' AND char_length(v_value #>> '{}') > 500) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, api_key_id, action, entity_type, entity_id, metadata)
    VALUES (p_tenant, v_uid, v_role, 'user', NULL, p_action, p_entity_type, p_entity_id, p_metadata)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION private.log_command_audit(uuid, text, text, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.log_command_audit(uuid, text, text, uuid, jsonb) IS
    'V2-07 07-04a (F-1), V2-08 08-01b, 08-04a, 08-06a, V2-09b 000112, V2-09c 000117, 000118, 000119, V2-10 000142, 000143, V2-11 000152: writes an audit row as the session user for the actions only a command writes (visit.complete_and_sign, visit.reopen_for_amendment, visit.amend_finalized, invoice.create, queue.check_in, visit.consultation_start, visit.complete_at_desk, visit.reschedule, visit.no_show, visit.cancel, visit.confirm, visit.auto_promoted_from_waitlist, waitlist.add, waitlist.promote, visit.create, consultation.draft_save, prescription.lines_change, patient.allergies_record, visit.repeat_plan, invoice.item_add, invoice.item_update, invoice.item_remove, invoice.discount_set, invoice.cancel, invoice.refund, invoice.void, patient_document.void), with log_audit''s metadata rules. The active clinic and a membership are required. No API grant: public.log_audit refuses these actions.';

-- Migration: 000166_scribe_provenance.sql
-- V2-12B 12B-03 (AI-05, C37; AI_STRATEGY §4.4 Rule H1/H4, §4.7; 12B-PLAN D-4, key link "accept writes through save_consultation_draft with
-- p_ai_provenance; no new write path to clinical notes"). Expand + one data step (the kill switch).
--
-- 1. `clinical_notes.ai_provenance jsonb` (nullable): which AI call each accepted section came from and how it was accepted,
--    `{"<ai_call_id>": {"complaints" | "examination" | "advice": "as_is" | "edited"}}`. Written only by save_consultation_draft (authenticated
--    holds no UPDATE on the column); it stays on the row when the note is signed (the sign path seals the row in place), so the signed record
--    carries it. Ids and modes only; no text.
-- 2. `public.save_consultation_draft` gains `p_ai_provenance jsonb DEFAULT NULL` (last). The 000116 body is unchanged and moves, by
--    ALTER FUNCTION (no copy), to `private.save_consultation_draft_core` (no API grant); the public function, with the new signature, calls it
--    first (every check of 000112/000116: actor, active clinic, consultations:edit, input, idempotency claim, visit and notes locks, sealed
--    record DRAFT_LOCKED (Rule H4: refused after signing), DRAFT_CONFLICT on a stale draft_version), then, only when provenance is given and the
--    save is not a replay, in the same transaction:
--      - validates it: exactly `ai_call_id` (uuid), `sections` (1-3 of complaints/examination/advice, each as_is or edited) and an optional
--        `all` (boolean, "Accept all"); else INPUT_INVALID;
--      - locks the ai_calls row, which must be this visit's, this clinic's, the caller's own, status ok and at most 2 hours old; else
--        AI_PROVENANCE_INVALID (and the whole save rolls back: a draft is never saved with a forged provenance);
--      - merges the sections into clinical_notes.ai_provenance, sets ai_calls.accepted (edited if any section was edited, all for "Accept all"
--        as-is, else partial) and writes one audit row `ai.draft.accepted` (metadata: the call id and the modes only).
--    The result gains `ai_accepted` (the call's acceptance mode) when provenance was applied, and its `draft_version` is the row's version after
--    the provenance write (the version trigger counts it), so the saver's next expected version is right.
-- 4. `public.consult_screen` (000124 body, CREATE OR REPLACE) also answers `ai_scribe {available, opted_in, objected}` from the same snapshot: the entry
--    point exists only for a full clinic, an editable record, consultations:edit, ai.scribe entitled, the platform switch on
--    (`private.ai_feature_on`, a boolean definer read: platform_settings has no API grant) and a patient who did not object. One call, as
--    before (the latency row of the consult screen is unchanged). The page adds the deploy switch (AI_ENABLED) itself.
-- 3. D-4: the scribe ships killed: `platform_settings.ai_features.ai.scribe` = false. The PO's switch-on is a recorded step after the L3
--    report (runbook docs/ops/ai-runbook.md, PO action 12B-P4); the env AI_ENABLED is the other switch.
-- Every new or replaced definer function: search_path '', explicit REVOKE/GRANT. Synthetic data only in tests.

-- 1. the provenance column ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.clinical_notes ADD COLUMN ai_provenance jsonb
    CHECK (ai_provenance IS NULL OR (jsonb_typeof(ai_provenance) = 'object' AND octet_length(ai_provenance::text) <= 8192));
COMMENT ON COLUMN public.clinical_notes.ai_provenance IS
    '12B-03 (AI §4.4 Rule H1): {"<ai_call_id>": {"complaints|examination|advice": "as_is|edited"}} for each accepted AI section. Written only by save_consultation_draft; ids and modes only.';

-- 2. the command -----------------------------------------------------------------------------------------------------------------------------------------
ALTER FUNCTION public.save_consultation_draft(uuid, uuid, integer, jsonb, uuid) RENAME TO save_consultation_draft_core;
ALTER FUNCTION public.save_consultation_draft_core(uuid, uuid, integer, jsonb, uuid) SET SCHEMA private;
REVOKE ALL ON FUNCTION private.save_consultation_draft_core(uuid, uuid, integer, jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.save_consultation_draft_core(uuid, uuid, integer, jsonb, uuid) IS
    'The body of public.save_consultation_draft as of 000116 (moved unchanged by 000166, 12B-03). No API grant: public.save_consultation_draft calls it.';

CREATE FUNCTION public.save_consultation_draft(
    p_tenant_id uuid,
    p_visit_id uuid,
    p_expected_version integer,
    p_patch jsonb,
    p_client_request_id uuid,
    p_ai_provenance jsonb DEFAULT NULL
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
    v_result jsonb;
    v_call_id uuid;
    v_call public.ai_calls;
    v_sections jsonb;
    v_key text;
    v_el jsonb;
    v_all boolean := false;
    v_existing jsonb;
    v_merged jsonb;
    v_mode text;
    v_role text;
    v_version integer;
BEGIN
    IF p_ai_provenance IS NULL OR jsonb_typeof(p_ai_provenance) = 'null' THEN
        RETURN private.save_consultation_draft_core(p_tenant_id, p_visit_id, p_expected_version, p_patch, p_client_request_id);
    END IF;

    -- The provenance shape first (nothing is written for a malformed one).
    IF jsonb_typeof(p_ai_provenance) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_ai_provenance) k WHERE k NOT IN ('ai_call_id', 'sections', 'all'))
       OR jsonb_typeof(p_ai_provenance -> 'ai_call_id') IS DISTINCT FROM 'string'
       OR (p_ai_provenance ->> 'ai_call_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(p_ai_provenance -> 'sections') IS DISTINCT FROM 'object'
       OR (p_ai_provenance ? 'all' AND jsonb_typeof(p_ai_provenance -> 'all') <> 'boolean') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_call_id := (p_ai_provenance ->> 'ai_call_id')::uuid;
    v_sections := p_ai_provenance -> 'sections';
    IF v_sections = '{}'::jsonb THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(v_sections) e LOOP
        IF v_key NOT IN ('complaints', 'examination', 'advice')
           OR jsonb_typeof(v_el) IS DISTINCT FROM 'string' OR (v_el #>> '{}') NOT IN ('as_is', 'edited') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;
    v_all := coalesce((p_ai_provenance ->> 'all')::boolean, false);

    -- Every check and write of the save (000112/000116): actor, active clinic, consultations:edit, idempotency, locks, sealed record, version.
    v_result := private.save_consultation_draft_core(p_tenant_id, p_visit_id, p_expected_version, p_patch, p_client_request_id);
    IF coalesce((v_result ->> 'replayed')::boolean, false) THEN
        -- A replay wrote nothing the first time's provenance did not already write.
        RETURN v_result;
    END IF;

    -- The call: this visit's, this clinic's, the caller's own, ok and at most 2 hours old (locked: two saves of one call serialise).
    SELECT * INTO v_call
      FROM public.ai_calls c
     WHERE c.id = v_call_id AND c.tenant_id = p_tenant_id AND c.visit_id = p_visit_id AND c.user_id = v_uid
       AND c.status = 'ok' AND c.created_at > now() - INTERVAL '2 hours'
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_PROVENANCE_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT n.ai_provenance INTO v_existing
      FROM public.clinical_notes n
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id;
    v_merged := coalesce(v_existing, '{}'::jsonb)
        || jsonb_build_object(v_call_id::text, coalesce(v_existing -> v_call_id::text, '{}'::jsonb) || v_sections);
    IF octet_length(v_merged::text) > 8192 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The row's version trigger counts this write too: the answer carries the version after it (the saver's next expected version).
    UPDATE public.clinical_notes n SET ai_provenance = v_merged
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id
    RETURNING n.draft_version INTO v_version;

    -- The call's acceptance: edited if any accepted section was edited; "Accept all" as-is is all; anything else partial.
    v_mode := CASE
        WHEN EXISTS (SELECT 1 FROM jsonb_each_text(v_merged -> v_call_id::text) e WHERE e.value = 'edited') THEN 'edited'
        WHEN v_all OR v_call.accepted = 'all' THEN 'all'
        ELSE 'partial' END;
    UPDATE public.ai_calls c SET accepted = v_mode WHERE c.id = v_call.id;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'ai.draft.accepted', 'visit', p_visit_id,
            jsonb_build_object('ai_call_id', v_call_id, 'sections', v_sections, 'accepted', v_mode));

    RETURN v_result || jsonb_build_object('ai_accepted', v_mode, 'draft_version', v_version);
END;
$$;
REVOKE ALL ON FUNCTION public.save_consultation_draft(uuid, uuid, integer, jsonb, uuid, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.save_consultation_draft(uuid, uuid, integer, jsonb, uuid, jsonb) TO authenticated;
COMMENT ON FUNCTION public.save_consultation_draft(uuid, uuid, integer, jsonb, uuid, jsonb) IS
    'V2-09b 09B-01 (R-3), 09B-06a (S-4), V2-12B 000166: saves the consult draft in one transaction (the 000116 body, private.save_consultation_draft_core: the keys present in p_patch are written to clinical_notes, visits and follow_ups, a waiting visit is started, consultation.draft_save is audited; consultations:edit; DRAFT_CONFLICT / DRAFT_LOCKED / INPUT_INVALID; idempotent by p_client_request_id; result visit_id, draft_version, started, replayed). With p_ai_provenance {ai_call_id, sections, all?} (12B-03, Rule H1) and not a replay, also: the call must be this visit''s, clinic''s and caller''s own, ok and at most 2 h old (AI_PROVENANCE_INVALID, the save rolls back); the sections are merged into clinical_notes.ai_provenance, ai_calls.accepted is set and ai.draft.accepted is audited (ids and modes only); the result gains ai_accepted.';

-- 4. The consult screen answers the scribe's entry point (000124 body; changed only as marked "000166") ---------------------------------------------------
-- The platform kill switch as a boolean for INVOKER reads (platform_settings itself has no API grant).
CREATE FUNCTION private.ai_feature_on(p_feature text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT coalesce((SELECT (ps.ai_features -> p_feature) = 'true'::jsonb FROM public.platform_settings ps WHERE ps.id), false)
$$;
REVOKE ALL ON FUNCTION private.ai_feature_on(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.ai_feature_on(text) TO authenticated;
COMMENT ON FUNCTION private.ai_feature_on(text) IS
    '12B-03: whether platform_settings.ai_features has the feature on (absent = off). A boolean only, for consult_screen (INVOKER).';

CREATE OR REPLACE FUNCTION public.consult_screen(p_tenant_id uuid, p_visit_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_visit record;
    v_patient jsonb;
    v_full boolean;
    v_editable boolean;
    v_amending boolean;
    v_can_edit boolean;
    v_assist jsonb := '{}'::jsonb;
    v_ai_entitled boolean := false;
    v_objected boolean;
    v_notes jsonb;
    v_out jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_visit_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'consultations:view') THEN
        RETURN NULL;
    END IF;

    SELECT v.id, v.patient_id, v.doctor_id, v.status, v.scheduled_at, v.specialty, v.signed_at, v.current_revision INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT jsonb_build_object(
               'id', p.id, 'full_name', p.full_name, 'phone', p.phone, 'whatsapp_opt_out', p.whatsapp_opt_out, 'sex', p.sex,
               'date_of_birth', p.date_of_birth, 'age', p.age, 'allergies', p.allergies, 'chronic_conditions', p.chronic_conditions,
               'national_health_id', p.national_health_id)
      INTO v_patient
      FROM public.patients p
     WHERE p.id = v_visit.patient_id AND p.tenant_id = p_tenant_id;
    IF v_patient IS NULL THEN
        RETURN NULL;
    END IF;

    v_amending := v_visit.signed_at IS NOT NULL AND v_visit.status = 'in_consultation';
    v_editable := v_amending OR (v_visit.signed_at IS NULL AND v_visit.status NOT IN ('completed', 'cancelled'));
    v_can_edit := public.has_permission(p_tenant_id, 'consultations:edit');
    v_full := public.my_tenant_access(p_tenant_id) = 'full';

    -- The assist.* entitlements of a clinic that is `full` (a clinic that is not has none: no assist part below is read).
    -- 000166 (12B-03): the same read also answers ai.scribe (kept out of the assist map).
    IF v_full THEN
        SELECT coalesce(jsonb_object_agg(e.key, e.enabled) FILTER (WHERE e.key LIKE 'assist.%'), '{}'::jsonb),
               coalesce(bool_or(e.enabled) FILTER (WHERE e.key = 'ai.scribe'), false)
          INTO v_assist, v_ai_entitled
          FROM public.my_entitlements(p_tenant_id) e
         WHERE e.key LIKE 'assist.%' OR e.key = 'ai.scribe';
    END IF;
    SELECT p.ai_processing_objected INTO v_objected FROM public.patients p WHERE p.id = v_visit.patient_id AND p.tenant_id = p_tenant_id;

    SELECT jsonb_build_object(
               'vitals', n.vitals, 'chief_complaints', n.chief_complaints, 'clinical_notes', n.clinical_notes, 'specialty_data', n.specialty_data,
               'investigations_advised', n.investigations_advised, 'advice', n.advice, 'draft_version', n.draft_version)
      INTO v_notes
      FROM public.clinical_notes n
     WHERE n.visit_id = p_visit_id AND n.tenant_id = p_tenant_id;

    v_out := jsonb_build_object(
        'visit', jsonb_build_object(
            'id', v_visit.id, 'patient_id', v_visit.patient_id, 'doctor_id', v_visit.doctor_id, 'status', v_visit.status,
            'scheduled_at', v_visit.scheduled_at, 'specialty', v_visit.specialty, 'signed_at', v_visit.signed_at,
            'current_revision', v_visit.current_revision),
        'patient', v_patient,
        'notes', v_notes,
        'token_number', (SELECT q.token_number FROM public.queue_tokens q WHERE q.visit_id = p_visit_id AND q.tenant_id = p_tenant_id LIMIT 1),
        'follow_up', (SELECT jsonb_build_object('follow_up_date', f.follow_up_date, 'notes', f.notes)
                        FROM public.follow_ups f WHERE f.visit_id = p_visit_id AND f.tenant_id = p_tenant_id LIMIT 1),
        'diagnoses', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', d.id, 'visit_id', d.visit_id, 'patient_id', d.patient_id, 'diagnosis_name', d.diagnosis_name,
                       'snomed_concept_id', d.snomed_concept_id, 'icd11_code', d.icd11_code, 'is_custom', d.is_custom,
                       'is_chronic', d.is_chronic, 'notes', d.notes, 'created_at', d.created_at) ORDER BY d.created_at, d.id)
              FROM public.consultation_diagnoses d
             WHERE d.visit_id = p_visit_id AND d.tenant_id = p_tenant_id), '[]'::jsonb),
        'prescription', jsonb_build_object(
            'items', coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                           'id', i.id, 'prescription_id', i.prescription_id, 'medicine_name', i.medicine_name, 'generic_name', i.generic_name,
                           'dose_form', i.dose_form, 'dosage', i.dosage, 'timing', i.timing, 'duration', i.duration,
                           'special_instructions', i.special_instructions, 'cdci_brand_id', i.cdci_brand_id, 'cdci_generic_id', i.cdci_generic_id,
                           'sort_order', i.sort_order, 'created_at', i.created_at) ORDER BY i.sort_order, i.created_at, i.id)
                  FROM public.prescriptions r
                  JOIN public.prescription_items i ON i.prescription_id = r.id
                 WHERE r.visit_id = p_visit_id AND r.tenant_id = p_tenant_id AND r.status = 'active'), '[]'::jsonb),
            'latest_version', (SELECT r.version FROM public.prescriptions r
                                WHERE r.visit_id = p_visit_id AND r.tenant_id = p_tenant_id ORDER BY r.version DESC LIMIT 1)),
        'amendment', CASE WHEN v_amending THEN
            (SELECT jsonb_build_object('reason', vr.amendment_reason, 'opened_at', vr.amended_at)
               FROM public.visit_revisions vr WHERE vr.visit_id = p_visit_id AND vr.tenant_id = p_tenant_id
              ORDER BY vr.revision_number DESC LIMIT 1) END,
        -- The patient's other encounters (completed or in consultation), newest first, with their diagnoses and active prescription lines.
        'history', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', hv.id, 'scheduled_at', hv.scheduled_at, 'created_at', hv.created_at, 'status', hv.status, 'signed_at', hv.signed_at,
                       'specialty', hv.specialty,
                       'notes', (SELECT jsonb_build_object('vitals', n.vitals, 'chief_complaints', n.chief_complaints,
                                                           'clinical_notes', n.clinical_notes, 'advice', n.advice)
                                   FROM public.clinical_notes n WHERE n.visit_id = hv.id AND n.tenant_id = p_tenant_id),
                       'diagnoses', coalesce((
                           SELECT jsonb_agg(jsonb_build_object(
                                      'id', d.id, 'visit_id', d.visit_id, 'diagnosis_name', d.diagnosis_name, 'icd11_code', d.icd11_code,
                                      'snomed_concept_id', d.snomed_concept_id, 'is_chronic', d.is_chronic) ORDER BY d.created_at, d.id)
                             FROM public.consultation_diagnoses d WHERE d.visit_id = hv.id AND d.tenant_id = p_tenant_id), '[]'::jsonb),
                       'prescriptions', coalesce((
                           SELECT jsonb_agg(jsonb_build_object(
                                      'id', r.id, 'version', r.version,
                                      'items', coalesce((
                                          SELECT jsonb_agg(jsonb_build_object(
                                                     'id', i.id, 'prescription_id', i.prescription_id, 'medicine_name', i.medicine_name,
                                                     'generic_name', i.generic_name, 'dose_form', i.dose_form, 'dosage', i.dosage,
                                                     'timing', i.timing, 'duration', i.duration,
                                                     'special_instructions', i.special_instructions, 'sort_order', i.sort_order)
                                                 ORDER BY i.sort_order, i.id)
                                            FROM public.prescription_items i WHERE i.prescription_id = r.id), '[]'::jsonb))
                                  ORDER BY r.version DESC, r.id)
                             FROM public.prescriptions r
                            WHERE r.visit_id = hv.id AND r.tenant_id = p_tenant_id AND r.status = 'active'), '[]'::jsonb)
                   ) ORDER BY hv.created_at DESC, hv.id)
              FROM public.visits hv
             WHERE hv.tenant_id = p_tenant_id AND hv.patient_id = v_visit.patient_id
               AND hv.status IN ('completed', 'in_consultation') AND hv.id <> p_visit_id), '[]'::jsonb),
        'entitlements', v_assist,
        -- 000166 (12B-03; AI §4.6): whether the scribe's entry point exists on this visit (full clinic, editable record, consultations:edit,
        -- ai.scribe entitled, the platform switch on, the patient not objected) and whether the owner opted in. Booleans only.
        'ai_scribe', jsonb_build_object(
            'available', v_full AND v_editable AND v_can_edit AND v_ai_entitled AND NOT coalesce(v_objected, false)
                         AND private.ai_feature_on('ai.scribe'),
            'opted_in', coalesce((SELECT s.enabled FROM public.tenant_ai_settings s WHERE s.tenant_id = p_tenant_id), false),
            'objected', coalesce(v_objected, false)),
        'allergy_context', public.rx_allergy_context(p_tenant_id, p_visit_id)
    );

    -- The learned order (terminology, the Rx favourites and usual doses): an editable record and consultations:edit.
    IF v_full AND v_editable AND v_can_edit
       AND (coalesce((v_assist ->> 'assist.terminology')::boolean, false) OR coalesce((v_assist ->> 'assist.frequent_rx')::boolean, false)) THEN
        v_out := v_out || jsonb_build_object('assist_context', public.consult_assist_context(p_tenant_id));
    END IF;

    -- The patient snapshot (signed visits only, this visit excluded).
    IF v_full AND coalesce((v_assist ->> 'assist.snapshot')::boolean, false) THEN
        v_out := v_out || jsonb_build_object('snapshot', public.patient_snapshot(p_tenant_id, v_visit.patient_id, p_visit_id));
    END IF;

    -- The caller's own text macros.
    IF v_full AND v_editable AND v_can_edit AND coalesce((v_assist ->> 'assist.shorthand')::boolean, false) THEN
        v_out := v_out || jsonb_build_object('macros', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', m.id, 'shortcut', m.shortcut, 'expansion', m.expansion) ORDER BY m.shortcut)
              FROM (SELECT m0.id, m0.shortcut, m0.expansion FROM public.doctor_text_macros m0
                     WHERE m0.tenant_id = p_tenant_id AND m0.doctor_id = v_uid ORDER BY m0.shortcut LIMIT 200) m), '[]'::jsonb));
    END IF;

    -- The instants of this patient's booked or confirmed visits with this visit's doctor from three days ago onward (the follow-up display rule).
    IF v_full AND v_editable AND coalesce((v_assist ->> 'assist.followup')::boolean, false) THEN
        v_out := v_out || jsonb_build_object('upcoming', coalesce((
            SELECT jsonb_agg(u.scheduled_at ORDER BY u.scheduled_at)
              FROM (SELECT uv.scheduled_at FROM public.visits uv
                     WHERE uv.tenant_id = p_tenant_id AND uv.patient_id = v_visit.patient_id AND uv.doctor_id = v_visit.doctor_id
                       AND uv.status IN ('booked', 'confirmed') AND uv.scheduled_at >= now() - interval '3 days'
                     ORDER BY uv.scheduled_at LIMIT 20) u), '[]'::jsonb));
    END IF;

    -- The patient's documents, newest first, for a role that may read them.
    IF public.has_permission(p_tenant_id, 'labs:view') THEN
        v_out := v_out || jsonb_build_object('documents', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', pd.id, 'visit_id', pd.visit_id, 'title', pd.title, 'original_filename', pd.original_filename,
                       'mime_type', pd.mime_type, 'file_size_bytes', pd.file_size_bytes, 'report_date', pd.report_date,
                       'created_at', pd.created_at) ORDER BY pd.report_date DESC, pd.created_at DESC, pd.id)
              FROM public.patient_documents pd WHERE pd.patient_id = v_visit.patient_id AND pd.tenant_id = p_tenant_id), '[]'::jsonb));
    END IF;

    -- The caller's OWN lists (R-8): doctor_id = auth.uid() is the only thing that keeps another doctor's rows out (the tables' policies are clinic-wide).
    IF public.has_permission(p_tenant_id, 'prescriptions:edit') OR v_can_edit THEN
        v_out := v_out || jsonb_build_object('my_lists', jsonb_build_object(
            'custom_medicines', coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                           'medicine_name', cm.medicine_name, 'generic_name', cm.generic_name, 'dose_form', cm.dose_form,
                           'default_dosage', cm.default_dosage, 'default_timing', cm.default_timing, 'default_duration', cm.default_duration,
                           'use_count', cm.use_count) ORDER BY cm.use_count DESC, cm.medicine_name)
                  FROM (SELECT * FROM public.doctor_custom_medicines c0
                         WHERE c0.tenant_id = p_tenant_id AND c0.doctor_id = v_uid ORDER BY c0.use_count DESC, c0.medicine_name LIMIT 500) cm), '[]'::jsonb),
            'custom_diagnoses', coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                           'diagnosis_name', cd.diagnosis_name, 'specialty', cd.specialty, 'use_count', cd.use_count)
                           ORDER BY cd.use_count DESC, cd.diagnosis_name)
                  FROM (SELECT * FROM public.doctor_custom_diagnoses c0
                         WHERE c0.tenant_id = p_tenant_id AND c0.doctor_id = v_uid ORDER BY c0.use_count DESC, c0.diagnosis_name LIMIT 500) cd), '[]'::jsonb),
            'templates', coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                           'id', t.id, 'template_name', t.template_name, 'specialty', t.specialty, 'items', t.items, 'created_at', t.created_at)
                           ORDER BY t.template_name, t.id)
                  FROM (SELECT * FROM public.doctor_prescription_templates t0
                         WHERE t0.tenant_id = p_tenant_id AND t0.doctor_id = v_uid ORDER BY t0.template_name, t0.id LIMIT 100) t), '[]'::jsonb)));
    END IF;

    RETURN v_out;
END;
$$;
COMMENT ON FUNCTION public.consult_screen(uuid, uuid) IS
    'V2-09e 09E-05 (R-8, R-9), V2-12B 000166: the consult in one read, a new INVOKER read composed of existing reads; no table, policy or grant change beyond EXECUTE. consultations:view in p_tenant_id; NULL for another clinic, a forged tenant, a visit or patient the caller cannot read. Parts and their gates are listed in the migration header (000166 adds ai_scribe {available, opted_in, objected}); the caller''s own custom medicines, custom diagnoses and templates only (doctor_id = auth.uid()). SECURITY INVOKER: RLS applies to every table it reads.';

-- 3. D-4: the scribe ships killed --------------------------------------------------------------------------------------------------------------------
UPDATE public.platform_settings SET ai_features = ai_features || '{"ai.scribe": false}'::jsonb WHERE id;

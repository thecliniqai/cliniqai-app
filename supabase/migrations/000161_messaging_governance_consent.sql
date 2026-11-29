-- Migration: 000161_messaging_governance_consent.sql
-- V2-12A 12A-03 (P1-13, P1-12 data model, P1-10 residue; plan decisions D-3..D-8): one governance rule, in SQL, decides every patient message at
-- enqueue and again when the sender claims it; consent v2 records purposes with evidence.
--
-- 1. public.consent_records: purpose CHECK (new purposes beside the legacy readable ones, NOT VALID so no stored row is rewritten), notice_version,
--    language, channel, evidence (staff_attestation | patient_reply | patient_portal); recorded_by is FORCED from auth.uid() by the BEFORE INSERT
--    trigger (the caller's value is ignored, SEC-01/SEC-06); a patient_reply row (no session) has recorded_by NULL, and only that evidence may.
-- 2. private.consent_state(tenant, patient, purpose) (latest record wins; the two legacy purposes read as their v2 successor) and the
--    public.record_consent command (V2-07 guard block, request-id replay, patients:edit, staff_attestation only, audit in the same transaction).
--    private.patient_input_normalize gains `appointment_reminders_consent` (boolean) and private.step_create_patient records it, so the
--    registration checkbox commits with the patient (register_patient, register_and_book, enqueue_walk_in unchanged).
-- 3. public.tenant_messaging_config: reminder_windows_h int[] default {24,2} (D-7 CHECK: one or two distinct windows, 1..48 h) and
--    reminders_enabled (both read by 12A-04); the clinic time zone stays public.tenants.timezone (ADR-016, no new column).
-- 4. ops.message_type_policies(message_type -> purpose, automated, consent_required); private.patient_is_restricted (the V2-13 hook);
--    private.message_governance(tenant, patient, purpose, message_type, channel, at) -> (decision allow|defer|block, reason, send_at).
-- 5. private.enqueue_message_internal: block -> no row, returns {id: null, status: 'blocked', reason}; defer -> next_retry_at = send_at.
--    public.communication_queue_claim re-checks through private.message_claim_check (the 12A-04 extension point) and cancels
--    (error_message 'governance:<REASON>') or defers. The two command steps report `enqueued` from the row id, so a blocked message never
--    rolls back the booking, reschedule or cancel that queued it.
-- 6. ops.message_templates.param_rules: per-parameter source + max length (04 L-B); private.message_params_ok(params, rules) enforces them in
--    enqueue_message_internal; a request-callable template cannot declare a fixed_text parameter.
-- 7. public.record_patient_reply_opt_out(system actor, queue id): an inbound STOP reply -> whatsapp_opt_out and a withdrawn
--    appointment_communications record with evidence patient_reply (service role only).
-- Per-migration checklist: one new ops table (no API grant), columns added to three tables, one trigger function replaced, thirteen functions
-- created, five more replaced with the same signature (ACL kept), one renamed. No data rewritten except the template rules seed. Expand-only.

-- 1. consent_records v2 ------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.consent_purposes()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT ARRAY['treatment', 'appointment_communications', 'document_sharing_via_link', 'referral_history_sharing', 'ai_assistance']::text[];
$$;
REVOKE ALL ON FUNCTION private.consent_purposes() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.consent_purposes() IS
    'V2-12A 12A-03 (P1-12, DATA_HANDLING §6): the consent purposes new records use. The legacy values global, data_sharing and teleconsultation stay readable in consent_records (CHECK) but no new write uses them.';

CREATE FUNCTION private.consent_notice_current()
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT '2026-11'::text;
$$;
REVOKE ALL ON FUNCTION private.consent_notice_current() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.consent_notice_current() IS
    'V2-12A 12A-03: the privacy-notice version a consent record names when the caller gives none (the staff-attested checkbox).';

ALTER TABLE public.consent_records
    ADD COLUMN notice_version text,
    ADD COLUMN language text,
    ADD COLUMN channel text,
    ADD COLUMN evidence text NOT NULL DEFAULT 'staff_attestation',
    ALTER COLUMN recorded_by DROP NOT NULL,
    -- Latest wins: two records in one transaction (the consent card's switch, a test) must still order by time, not by a random id.
    ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();

ALTER TABLE public.consent_records
    ADD CONSTRAINT consent_records_purpose_check CHECK (consent_type = ANY (ARRAY[
        'treatment', 'appointment_communications', 'document_sharing_via_link', 'referral_history_sharing', 'ai_assistance',
        'global', 'data_sharing', 'teleconsultation'
    ]::text[])) NOT VALID,
    ADD CONSTRAINT consent_records_evidence_check CHECK (evidence = ANY (ARRAY['staff_attestation', 'patient_reply', 'patient_portal']::text[])),
    ADD CONSTRAINT consent_records_channel_check CHECK (channel IS NULL OR channel = ANY (ARRAY['whatsapp', 'sms']::text[])),
    ADD CONSTRAINT consent_records_language_check CHECK (language IS NULL OR language ~ '^[a-z]{2}$'),
    ADD CONSTRAINT consent_records_notice_version_check CHECK (notice_version IS NULL OR notice_version ~ '^[A-Za-z0-9._-]{1,32}$'),
    -- Only a patient's own reply (no session) is recorded without a member; every other record names who recorded it.
    ADD CONSTRAINT consent_records_actor_present CHECK (recorded_by IS NOT NULL OR evidence = 'patient_reply');

COMMENT ON COLUMN public.consent_records.evidence IS
    'V2-12A 12A-03: how the consent was given: staff_attestation (a member ticked "patient agreed"), patient_reply (the patient''s own WhatsApp reply, recorded_by NULL), patient_portal (V2-13).';

-- The actor guard (05-11b M-ACTOR) now FORCES recorded_by: a session's insert is recorded as that session's user whatever it sent, and a session
-- can only attest (a member cannot write a patient_reply or portal record). Without a session (service role, the patient-reply path) the value
-- given is kept, except that a patient_reply record never names a member.
CREATE OR REPLACE FUNCTION private.consent_records_actor_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NOT NULL THEN
        NEW.recorded_by := v_uid;
        IF NEW.evidence IS DISTINCT FROM 'staff_attestation' THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    ELSIF NEW.evidence = 'patient_reply' THEN
        NEW.recorded_by := NULL;
    END IF;
    RETURN NEW;
END;
$$;
COMMENT ON FUNCTION private.consent_records_actor_guard() IS
    'V2-12A 12A-03 (SEC-01/SEC-06): BEFORE INSERT on consent_records. With a session, recorded_by := auth.uid() (the caller''s value is ignored) and the evidence must be staff_attestation; a patient_reply record (no session) has recorded_by NULL.';

-- 2. consent state and the record_consent command ---------------------------------------------------------------------------------------------
CREATE FUNCTION private.consent_state(p_tenant uuid, p_patient uuid, p_purpose text)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT c.status
          FROM public.consent_records c
         WHERE c.tenant_id = p_tenant
           AND c.patient_id = p_patient
           AND c.consent_type = ANY (CASE p_purpose
                   WHEN 'treatment' THEN ARRAY['treatment', 'global']
                   WHEN 'referral_history_sharing' THEN ARRAY['referral_history_sharing', 'data_sharing']
                   ELSE ARRAY[p_purpose] END)
         ORDER BY c.recorded_at DESC, c.id DESC
         LIMIT 1
    ), 'none');
$$;
REVOKE ALL ON FUNCTION private.consent_state(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.consent_state(uuid, uuid, text) IS
    'V2-12A 12A-03: granted | withdrawn | none for one purpose; the latest record wins (recorded_at, then id). Legacy rows are read as their v2 purpose (global -> treatment, data_sharing -> referral_history_sharing). Called by definer functions only.';

CREATE FUNCTION public.record_consent(
    p_tenant_id uuid,
    p_patient_id uuid,
    p_purpose text,
    p_status text,
    p_notice_version text,
    p_evidence text,
    p_client_request_id uuid,
    p_language text DEFAULT 'en',
    p_channel text DEFAULT NULL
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
    v_replay jsonb;
    v_notice text := coalesce(NULLIF(btrim(p_notice_version), ''), private.consent_notice_current());
    v_channel text := coalesce(p_channel, CASE WHEN p_purpose = 'appointment_communications' THEN 'whatsapp' END);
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
       OR (v_channel IS NOT NULL AND v_channel NOT IN ('whatsapp', 'sms')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- A soft-deleted or erased patient reads like a foreign one (P0-13, AR-L6).
    IF NOT EXISTS (SELECT 1 FROM public.patients p
                    WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.record_consent',
                                      private.command_request_hash(jsonb_build_object(
                                          'patient', p_patient_id, 'purpose', p_purpose, 'status', p_status, 'notice', v_notice,
                                          'evidence', p_evidence, 'language', p_language, 'channel', v_channel)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Append the record (recorded_by is forced by the trigger) and its audit row in the same transaction.
    INSERT INTO public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, notice_version, language, channel, evidence)
    VALUES (p_tenant_id, p_patient_id, p_purpose, p_status, v_uid, v_notice, p_language, v_channel, p_evidence)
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
$$;
REVOKE ALL ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text) TO authenticated;
COMMENT ON FUNCTION public.record_consent(uuid, uuid, text, text, text, text, uuid, text, text) IS
    $c$V2-12A 12A-03 (P1-12, D-4, D-5): appends one consent record for a patient of the active clinic. patients:edit. p_purpose one of private.consent_purposes(); p_status granted | withdrawn; p_evidence staff_attestation (the only evidence a member gives); p_notice_version defaults to the current notice; channel defaults to whatsapp for appointment_communications. Guard block, request-id replay (command_claim/complete), recorded_by forced from the session, audit patient.consent.granted / withdrawn in the same transaction. Result {consent_id, purpose, status, recorded_at, replayed}.$c$;

CREATE FUNCTION public.consent_snapshot(p_tenant_id uuid, p_patient_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_out jsonb := '{}'::jsonb;
    v_purpose text;
    v_row record;
BEGIN
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1)
       OR NOT public.has_permission(p_tenant_id, 'patients:view') THEN
        RETURN NULL;
    END IF;
    -- The private.consent_purposes() list, inline (INVOKER: the caller holds no grant on private helpers).
    FOREACH v_purpose IN ARRAY ARRAY['treatment', 'appointment_communications', 'document_sharing_via_link', 'referral_history_sharing',
                                     'ai_assistance']::text[] LOOP
        SELECT c.status, c.recorded_at, c.evidence INTO v_row
          FROM public.consent_records c
         WHERE c.tenant_id = p_tenant_id
           AND c.patient_id = p_patient_id
           AND c.consent_type = ANY (CASE v_purpose
                   WHEN 'treatment' THEN ARRAY['treatment', 'global']
                   WHEN 'referral_history_sharing' THEN ARRAY['referral_history_sharing', 'data_sharing']
                   ELSE ARRAY[v_purpose] END)
         ORDER BY c.recorded_at DESC, c.id DESC
         LIMIT 1;
        IF FOUND THEN
            v_out := v_out || jsonb_build_object(v_purpose, jsonb_build_object(
                'status', v_row.status,
                'recorded_at', to_char(v_row.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                'evidence', v_row.evidence));
        ELSE
            v_out := v_out || jsonb_build_object(v_purpose, jsonb_build_object('status', 'none'));
        END IF;
    END LOOP;
    RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION public.consent_snapshot(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.consent_snapshot(uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.consent_snapshot(uuid, uuid) IS
    'V2-12A 12A-03: the latest state per consent purpose for one patient of the active clinic ({purpose: {status, recorded_at, evidence}}; status none when nothing is recorded). INVOKER: RLS on consent_records applies; another clinic or a role without patients:view reads NULL.';

-- The registration checkbox: `appointment_reminders_consent` travels in the patient payload, so it is part of the request hash and commits with the
-- patient. The 000098/000118 normaliser is kept as patient_input_normalize_base and wrapped.
ALTER FUNCTION private.patient_input_normalize(jsonb) RENAME TO patient_input_normalize_base;

CREATE FUNCTION private.patient_input_normalize(p_patient jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_consent boolean := false;
BEGIN
    IF p_patient IS NOT NULL AND jsonb_typeof(p_patient) = 'object' AND p_patient ? 'appointment_reminders_consent' THEN
        IF jsonb_typeof(p_patient -> 'appointment_reminders_consent') NOT IN ('boolean', 'null') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_consent := coalesce((p_patient ->> 'appointment_reminders_consent')::boolean, false);
        RETURN private.patient_input_normalize_base(p_patient - 'appointment_reminders_consent')
               || jsonb_build_object('appointment_reminders_consent', v_consent);
    END IF;
    RETURN private.patient_input_normalize_base(p_patient) || jsonb_build_object('appointment_reminders_consent', false);
END;
$$;
REVOKE ALL ON FUNCTION private.patient_input_normalize(jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.patient_input_normalize(jsonb) IS
    'V2-12A 12A-03: patient_input_normalize_base (000098/000118 rules) plus `appointment_reminders_consent` (boolean, absent/null = false), which private.step_create_patient records as a staff-attested appointment_communications consent.';

CREATE OR REPLACE FUNCTION private.step_create_patient(p_tenant_id uuid, p_patient jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_p jsonb := private.patient_input_normalize(p_patient);
    v_id uuid;
    v_consent_id uuid;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- created_by is the session user (patients_actor_guard); the clinical-field guard only watches updates. The objection
    -- stamp (objected_at, objection_recorded_by) and the patient.ai_objection.set audit row come from the existing triggers.
    INSERT INTO public.patients (tenant_id, full_name, phone, date_of_birth, age, sex, address, allergies,
                                 chronic_conditions, emergency_contact, abha_id, ai_processing_objected, created_by)
    VALUES (
        p_tenant_id,
        v_p ->> 'full_name',
        v_p ->> 'phone',
        (v_p ->> 'date_of_birth')::date,
        (v_p ->> 'age')::integer,
        v_p ->> 'sex',
        CASE WHEN jsonb_typeof(v_p -> 'address') = 'null' THEN NULL ELSE v_p -> 'address' END,
        -- 000118 (R-8): JSON null (not recorded) is stored as NULL, a list as the list ([] = no known allergies)
        CASE WHEN jsonb_typeof(v_p -> 'allergies') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_p -> 'allergies')) END,
        ARRAY(SELECT jsonb_array_elements_text(v_p -> 'chronic_conditions')),
        CASE WHEN jsonb_typeof(v_p -> 'emergency_contact') = 'null' THEN NULL ELSE v_p -> 'emergency_contact' END,
        v_p ->> 'abha_id',
        (v_p ->> 'ai_processing_objected')::boolean,
        v_uid
    )
    RETURNING id INTO v_id;

    PERFORM public.log_audit(p_tenant_id, 'patient.create', 'patient', v_id,
                             jsonb_build_object('fields_changed', jsonb_build_array('created')));

    -- 12A-03 (D-5): the "WhatsApp appointment reminders (patient agreed)" checkbox, ticked at registration.
    IF (v_p ->> 'appointment_reminders_consent')::boolean THEN
        INSERT INTO public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, notice_version, language, channel, evidence)
        VALUES (p_tenant_id, v_id, 'appointment_communications', 'granted', v_uid, private.consent_notice_current(), 'en', 'whatsapp',
                'staff_attestation')
        RETURNING id INTO v_consent_id;
        PERFORM public.log_audit(p_tenant_id, 'patient.consent.granted', 'consent', v_consent_id,
                                 jsonb_build_object('consent_type', 'appointment_communications', 'status', 'granted',
                                                    'reason', 'staff_attestation'));
    END IF;
    RETURN v_id;
END;
$$;

-- 3. Reminder settings (read by 12A-04) -------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_messaging_config
    ADD COLUMN reminder_windows_h integer[] NOT NULL DEFAULT '{24,2}',
    ADD COLUMN reminders_enabled boolean NOT NULL DEFAULT true,
    -- D-7: one or two distinct windows, each 1..48 hours (inline: a CHECK runs with the writer's privileges, members write this table).
    ADD CONSTRAINT tenant_messaging_config_reminder_windows_check CHECK (
        array_ndims(reminder_windows_h) = 1
        AND cardinality(reminder_windows_h) BETWEEN 1 AND 2
        AND array_position(reminder_windows_h, NULL) IS NULL
        AND 1 <= ALL (reminder_windows_h) AND 48 >= ALL (reminder_windows_h)
        AND (cardinality(reminder_windows_h) = 1 OR reminder_windows_h[1] <> reminder_windows_h[2])
    );
COMMENT ON COLUMN public.tenant_messaging_config.reminder_windows_h IS
    'V2-12A 12A-03 (D-7): hours before the appointment at which reminders are due (default 24 h and 2 h; one or two windows, 1..48). Read by the 12A-04 producer; the clinic time zone is public.tenants.timezone.';
COMMENT ON COLUMN public.tenant_messaging_config.reminders_enabled IS
    'V2-12A 12A-03 (D-8, PO-8): the clinic''s switch for automated appointment reminders (12A-04).';

-- 4. Governance -------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.message_type_policies (
    message_type text PRIMARY KEY CHECK (message_type ~ '^[a-z][a-z0-9_]{0,63}$'),
    purpose text NOT NULL CHECK (purpose = ANY (ARRAY['treatment', 'appointment_communications', 'document_sharing_via_link',
                                                       'referral_history_sharing', 'ai_assistance']::text[])),
    -- D-6: automated messages wait out quiet hours and stop at the quota (D-8); staff-initiated ones go now.
    automated boolean NOT NULL,
    -- D-5: an opt-in purpose needs a granted record; any other purpose is blocked only by an explicit withdrawal.
    consent_required boolean NOT NULL
);
ALTER TABLE ops.message_type_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops.message_type_policies FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.message_type_policies IS
    'V2-12A 12A-03 (D-5, D-6, D-8): what governance knows about each message type: its consent purpose, whether it is automated (quiet hours, quota stop) and whether the purpose needs a granted consent. A type not listed is blocked (TYPE_UNKNOWN). No API grant.';

INSERT INTO ops.message_type_policies (message_type, purpose, automated, consent_required) VALUES
    ('appointment_booked',                   'appointment_communications', false, false),
    ('appointment_rescheduled',              'appointment_communications', false, false),
    ('appointment_cancelled',                'appointment_communications', false, false),
    ('appointment_booked_sms_fallback',      'appointment_communications', false, false),
    ('appointment_rescheduled_sms_fallback', 'appointment_communications', false, false),
    ('appointment_confirmed_ack',            'appointment_communications', false, false),
    ('appointment_cancelled_ack',            'appointment_communications', false, false),
    ('appointment_reschedule_link',          'appointment_communications', false, false),
    ('conversational_triage',                'appointment_communications', false, false),
    ('bot_not_found',                        'appointment_communications', false, false),
    -- 12A-04 (PO-8): the automated reminder; the template row and the producer come with 12A-04.
    ('appointment_reminder',                 'appointment_communications', true,  true),
    ('receipt_issued',                       'document_sharing_via_link',  false, false),
    ('prescription_ready',                   'document_sharing_via_link',  false, false),
    ('consultation_documents',               'document_sharing_via_link',  false, false),
    ('lab_report_uploaded',                  'document_sharing_via_link',  false, false),
    ('referral_letter_issued',               'document_sharing_via_link',  false, false);

CREATE FUNCTION private.patient_is_restricted(p_tenant uuid, p_patient uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT p.status IN ('restricted', 'erased') OR p.erased_at IS NOT NULL
          FROM public.patients p
         WHERE p.id = p_patient AND p.tenant_id = p_tenant
    ), true);
$$;
REVOKE ALL ON FUNCTION private.patient_is_restricted(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.patient_is_restricted(uuid, uuid) IS
    'V2-12A 12A-03: the V2-13 hook (rights requests replace the body): true for a restricted or erased patient, or one not in the clinic. message_governance blocks PATIENT_RESTRICTED on it.';

-- Messages counted against the fair-use quota (D-8, SUB-D2): WhatsApp and SMS rows the provider accepted this calendar month in the clinic's zone.
CREATE FUNCTION private.messages_sent_this_month(p_tenant uuid, p_at timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT count(*)::integer
      FROM public.communication_queue q
     WHERE q.tenant_id = p_tenant
       AND q.created_at >= (date_trunc('month', p_at AT TIME ZONE p_tz) AT TIME ZONE p_tz) - INTERVAL '90 days'
       AND q.channel IN ('whatsapp', 'sms')
       AND q.status IN ('sent', 'delivered', 'read')
       AND q.sent_at >= date_trunc('month', p_at AT TIME ZONE p_tz) AT TIME ZONE p_tz;
$$;
REVOKE ALL ON FUNCTION private.messages_sent_this_month(uuid, timestamptz, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.messages_sent_this_month(uuid, timestamptz, text) IS
    'V2-12A 12A-03 (D-8): WhatsApp/SMS messages sent (sent, delivered, read) since the start of the calendar month of p_at in the clinic zone. Replaces the never-maintained tenant_messaging_config.messages_sent_this_month counter for governance.';

CREATE FUNCTION private.message_governance(
    p_tenant uuid,
    p_patient uuid,
    p_purpose text,
    p_message_type text,
    p_channel text,
    p_at timestamptz
)
RETURNS TABLE (decision text, reason text, send_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_at timestamptz := coalesce(p_at, now());
    v_policy ops.message_type_policies;
    v_purpose text;
    v_tz text;
    v_cfg record;
    v_state text;
    v_local timestamp;
    v_time time;
    v_end timestamp;
BEGIN
    -- An in-app message goes to a member of the clinic, not to the patient: nothing here applies to it.
    IF p_channel = 'in_app' THEN
        RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
        RETURN;
    END IF;

    SELECT * INTO v_policy FROM ops.message_type_policies mp WHERE mp.message_type = p_message_type;
    IF NOT FOUND OR p_channel IS NULL OR p_channel NOT IN ('whatsapp', 'sms') THEN
        RETURN QUERY SELECT 'block'::text, 'TYPE_UNKNOWN'::text, NULL::timestamptz;
        RETURN;
    END IF;
    v_purpose := coalesce(p_purpose, v_policy.purpose);

    -- 1. The clinic: only a full-access clinic messages its patients (SUB-02).
    IF billing_internal.tenant_access_level(p_tenant, now()) IS DISTINCT FROM 'full' THEN
        RETURN QUERY SELECT 'block'::text, 'CLINIC_LOCKED'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 2. The patient: not restricted or erased (V2-13 hook).
    IF private.patient_is_restricted(p_tenant, p_patient) THEN
        RETURN QUERY SELECT 'block'::text, 'PATIENT_RESTRICTED'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 3. WhatsApp opt-out (the patient's STOP, or the desk's switch).
    IF p_channel = 'whatsapp' AND EXISTS (
        SELECT 1 FROM public.patients p WHERE p.id = p_patient AND p.tenant_id = p_tenant AND p.whatsapp_opt_out
    ) THEN
        RETURN QUERY SELECT 'block'::text, 'OPTED_OUT'::text, NULL::timestamptz;
        RETURN;
    END IF;
    -- 4. Consent for the purpose: a withdrawal always blocks; an opt-in purpose needs a grant (D-5).
    v_state := private.consent_state(p_tenant, p_patient, v_purpose);
    IF v_state = 'withdrawn' THEN
        RETURN QUERY SELECT 'block'::text, 'CONSENT_WITHDRAWN'::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF v_policy.consent_required AND v_state <> 'granted' THEN
        RETURN QUERY SELECT 'block'::text, 'CONSENT_MISSING'::text, NULL::timestamptz;
        RETURN;
    END IF;

    IF NOT v_policy.automated THEN
        -- D-6 / D-8: a staff-initiated message goes now, whatever the hour or the quota.
        RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
        RETURN;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant;
    v_tz := coalesce(v_tz, 'Asia/Kolkata');
    SELECT c.monthly_quota, c.quiet_hours_enabled, c.quiet_hours_start, c.quiet_hours_end INTO v_cfg
      FROM public.tenant_messaging_config c WHERE c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        SELECT 200 AS monthly_quota, true AS quiet_hours_enabled, time '21:00' AS quiet_hours_start, time '08:00' AS quiet_hours_end
          INTO v_cfg;
    END IF;

    -- 5. D-8: at the quota, automated messages stop.
    IF private.messages_sent_this_month(p_tenant, v_at, v_tz) >= v_cfg.monthly_quota THEN
        RETURN QUERY SELECT 'block'::text, 'QUOTA_EXCEEDED'::text, NULL::timestamptz;
        RETURN;
    END IF;

    -- 6. D-6: quiet hours in the clinic's zone; a window may cross midnight (21:00-08:00). Deferred to the end of quiet hours.
    IF v_cfg.quiet_hours_enabled AND v_cfg.quiet_hours_start IS DISTINCT FROM v_cfg.quiet_hours_end THEN
        v_local := v_at AT TIME ZONE v_tz;
        v_time := v_local::time;
        IF v_cfg.quiet_hours_start < v_cfg.quiet_hours_end THEN
            IF v_time >= v_cfg.quiet_hours_start AND v_time < v_cfg.quiet_hours_end THEN
                v_end := v_local::date + v_cfg.quiet_hours_end;
            END IF;
        ELSIF v_time >= v_cfg.quiet_hours_start THEN
            v_end := (v_local::date + 1) + v_cfg.quiet_hours_end;
        ELSIF v_time < v_cfg.quiet_hours_end THEN
            v_end := v_local::date + v_cfg.quiet_hours_end;
        END IF;
        IF v_end IS NOT NULL THEN
            RETURN QUERY SELECT 'defer'::text, 'QUIET_HOURS'::text, (v_end AT TIME ZONE v_tz);
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT 'allow'::text, NULL::text, v_at;
END;
$$;
REVOKE ALL ON FUNCTION private.message_governance(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.message_governance(uuid, uuid, text, text, text, timestamptz) IS
    $c$V2-12A 12A-03 (P1-13, D-3, D-5, D-6, D-8): the one rule for a patient message at p_at. Returns (decision allow|defer|block, reason, send_at). Order: in_app -> allow; unknown type or channel -> block TYPE_UNKNOWN; clinic access not full -> CLINIC_LOCKED; private.patient_is_restricted -> PATIENT_RESTRICTED; WhatsApp and whatsapp_opt_out -> OPTED_OUT; latest consent for the purpose withdrawn -> CONSENT_WITHDRAWN; consent_required and not granted -> CONSENT_MISSING; staff-initiated -> allow now; automated: messages sent this month >= monthly_quota -> QUOTA_EXCEEDED; inside quiet hours in public.tenants.timezone -> defer QUIET_HOURS with send_at = the end of quiet hours. p_purpose NULL = the type's purpose. Called by enqueue_message_internal and message_claim_check.$c$;

-- The claim-time re-check. 12A-04 extends this function (not the claim): after governance it adds the reminder rule
-- ("the visit is still booked at the same time") for message_type appointment_reminder.
CREATE FUNCTION private.message_claim_check(p_row public.communication_queue)
RETURNS TABLE (decision text, reason text, send_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_gov record;
BEGIN
    -- A row without a patient is a staff note (in_app); governance has nothing to decide for it.
    IF p_row.patient_id IS NULL THEN
        RETURN QUERY SELECT 'allow'::text, NULL::text, now();
        RETURN;
    END IF;

    -- 1. The governance rule, again, at send time (an opt-out, withdrawal, lock or restriction after enqueue stops the row).
    SELECT g.decision, g.reason, g.send_at INTO v_gov
      FROM private.message_governance(p_row.tenant_id, p_row.patient_id, NULL, p_row.message_type, p_row.channel, now()) g;
    IF v_gov.decision <> 'allow' THEN
        RETURN QUERY SELECT v_gov.decision, v_gov.reason, v_gov.send_at;
        RETURN;
    END IF;

    -- 2. Per-type checks (extension point): 12A-04 adds appointment_reminder -> the visit is still booked at the same scheduled_at.

    RETURN QUERY SELECT 'allow'::text, NULL::text, now();
END;
$$;
REVOKE ALL ON FUNCTION private.message_claim_check(public.communication_queue) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.message_claim_check(public.communication_queue) IS
    'V2-12A 12A-03: what communication_queue_claim asks before it hands a row to the sender: message_governance at now(), then per-type checks (12A-04 adds the reminder visit check here). Returns (decision allow|defer|block, reason, send_at).';

-- 6 (before 5: the internal enqueue uses it). Template parameter rules ----------------------------------------------------------------------
-- Sources: patient_name, doctor_name, clinic_name (structured name fields); record_label (a record's own title or name column, single line);
-- datetime (a date/time the system formatted); amount; invoice_number; link (a share URL the system minted); fixed_text (copy chosen by the
-- system from a closed set, system templates only). There is no member free-text source.
CREATE FUNCTION private.message_param_rules_valid(p_params text[], p_rules jsonb, p_request_roles text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT jsonb_typeof(p_rules) = 'object'
       AND (SELECT coalesce(array_agg(k ORDER BY k), '{}'::text[]) FROM jsonb_object_keys(p_rules) k)
           = (SELECT coalesce(array_agg(p ORDER BY p), '{}'::text[]) FROM unnest(p_params) p)
       AND NOT EXISTS (
            SELECT 1 FROM jsonb_each(p_rules) r
             WHERE jsonb_typeof(r.value) <> 'object'
                OR NOT (r.value ->> 'source' = ANY (ARRAY['patient_name', 'doctor_name', 'clinic_name', 'record_label', 'datetime', 'amount',
                                                          'invoice_number', 'link', 'fixed_text']))
                OR jsonb_typeof(r.value -> 'max') <> 'number'
                OR (r.value ->> 'max')::integer NOT BETWEEN 1 AND 1024
                OR (SELECT count(*) FROM jsonb_object_keys(r.value)) <> 2
                -- A member-callable template never carries system copy (fixed_text is only filled in by the system path).
                OR (r.value ->> 'source' = 'fixed_text' AND cardinality(p_request_roles) > 0)
       );
$$;
REVOKE ALL ON FUNCTION private.message_param_rules_valid(text[], jsonb, text[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.message_params_ok(p_params jsonb, p_rules jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT jsonb_typeof(p_params) = 'object'
       AND jsonb_typeof(p_rules) = 'object'
       AND NOT EXISTS (
            SELECT 1
              FROM jsonb_each(p_params) e
              LEFT JOIN LATERAL (SELECT p_rules -> e.key AS rule) r ON true
              CROSS JOIN LATERAL (SELECT e.value #>> '{}' AS v) s
             WHERE r.rule IS NULL
                OR jsonb_typeof(e.value) NOT IN ('string', 'number', 'null')
                OR (s.v IS NOT NULL AND s.v <> '' AND (
                       char_length(s.v) > (r.rule ->> 'max')::integer
                    OR CASE r.rule ->> 'source'
                        WHEN 'patient_name' THEN s.v ~ '[[:cntrl:]]' OR s.v ~* '(https?:|www\.)'
                        WHEN 'doctor_name' THEN s.v ~ '[[:cntrl:]]' OR s.v ~* '(https?:|www\.)'
                        WHEN 'clinic_name' THEN s.v ~ '[[:cntrl:]]' OR s.v ~* '(https?:|www\.)'
                        WHEN 'record_label' THEN s.v ~ '[[:cntrl:]]' OR s.v ~* '(https?:|www\.)'
                        -- Intl and to_char output (a narrow no-break space may sit before "pm"): one line, no link, has a digit.
                        WHEN 'datetime' THEN s.v ~ '[[:cntrl:]]' OR s.v ~* '(https?:|www\.)' OR s.v !~ '[0-9]'
                        WHEN 'amount' THEN s.v !~ '^[0-9][0-9,]*(\.[0-9]{1,2})?$'
                        WHEN 'invoice_number' THEN s.v !~ '^[A-Za-z0-9/_-]+$'
                        WHEN 'link' THEN s.v !~ '^https?://[^[:space:]]+$'
                        WHEN 'fixed_text' THEN false
                        ELSE true END))
       );
$$;
REVOKE ALL ON FUNCTION private.message_params_ok(jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.message_params_ok(jsonb, jsonb) IS
    'V2-12A 12A-03 (04 L-B): every parameter is declared by the template''s rules and fits its source shape (names, labels and datetime: one line, no link; datetime has a digit; amount and invoice_number: their characters; link: one http(s) URL) and its max length. Empty and null values pass.';

ALTER TABLE ops.message_templates ADD COLUMN param_rules jsonb NOT NULL DEFAULT '{}'::jsonb;
COMMENT ON COLUMN ops.message_templates.param_rules IS
    'V2-12A 12A-03 (04 L-B): {param: {source, max}} for every name in params. Sources: patient_name, doctor_name, clinic_name, record_label, datetime, amount, invoice_number, link, fixed_text (system templates only). Enforced by private.message_params_ok(params, rules) in enqueue_message_internal.';

UPDATE ops.message_templates t SET param_rules = r.rules::jsonb
  FROM (VALUES
    ('appointment_booked', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "appointment_time": {"source": "datetime", "max": 40}, "date_time": {"source": "datetime", "max": 40}}'),
    ('appointment_booked_sms_fallback', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "appointment_time": {"source": "datetime", "max": 40}, "date_time": {"source": "datetime", "max": 40}}'),
    ('appointment_rescheduled', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "new_appointment_time": {"source": "datetime", "max": 40}, "new_date_time": {"source": "datetime", "max": 40}}'),
    ('appointment_rescheduled_sms_fallback', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "new_appointment_time": {"source": "datetime", "max": 40}, "new_date_time": {"source": "datetime", "max": 40}}'),
    ('appointment_cancelled', '{"patient_name": {"source": "patient_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "cancellation_reason": {"source": "fixed_text", "max": 100}, "reason": {"source": "fixed_text", "max": 100}}'),
    ('appointment_cancelled_ack', '{"patient_name": {"source": "patient_name", "max": 200}, "message": {"source": "fixed_text", "max": 1024}}'),
    ('appointment_confirmed_ack', '{"patient_name": {"source": "patient_name", "max": 200}, "message": {"source": "fixed_text", "max": 1024}}'),
    ('appointment_reschedule_link', '{"patient_name": {"source": "patient_name", "max": 200}, "message": {"source": "fixed_text", "max": 1024}}'),
    ('conversational_triage', '{"patient_name": {"source": "patient_name", "max": 200}, "message": {"source": "fixed_text", "max": 1024}}'),
    ('bot_not_found', '{}'),
    ('consultation_documents', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "amount": {"source": "amount", "max": 20}, "amount_inr": {"source": "amount", "max": 20}, "invoice_number": {"source": "invoice_number", "max": 40}, "prescription_url": {"source": "link", "max": 512}, "receipt_url": {"source": "link", "max": 512}}'),
    ('lab_report_uploaded', '{"patient_name": {"source": "patient_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "test_name": {"source": "record_label", "max": 100}, "document_title": {"source": "record_label", "max": 100}, "document_url": {"source": "link", "max": 512}}'),
    ('prescription_ready', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "document_url": {"source": "link", "max": 512}}'),
    ('receipt_issued', '{"patient_name": {"source": "patient_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "invoice_number": {"source": "invoice_number", "max": 40}, "amount": {"source": "amount", "max": 20}, "amount_inr": {"source": "amount", "max": 20}, "document_url": {"source": "link", "max": 512}}'),
    ('referral_letter_issued', '{"patient_name": {"source": "patient_name", "max": 200}, "doctor_name": {"source": "doctor_name", "max": 200}, "clinic_name": {"source": "clinic_name", "max": 200}, "referred_to_name": {"source": "record_label", "max": 100}, "specialist_name": {"source": "record_label", "max": 100}, "document_url": {"source": "link", "max": 512}}')
  ) AS r(template_id, rules)
 WHERE t.template_id = r.template_id;

ALTER TABLE ops.message_templates
    ADD CONSTRAINT message_templates_param_rules_check CHECK (private.message_param_rules_valid(params, param_rules, request_roles));

-- 5. Enqueue and claim enforcement --------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.enqueue_message_internal(p_tenant_id uuid, p_patient_id uuid, p_visit_id uuid, p_channel text, p_message_type text, p_template_id text, p_template_params jsonb, p_recipient_phone text, p_recipient_user_id uuid, p_metadata jsonb, p_run_at timestamp with time zone, p_dedupe_key text, p_created_by uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_patient RECORD;
    v_recipient TEXT := NULLIF(btrim(p_recipient_phone), '');
    v_national TEXT;
    v_params JSONB := coalesce(p_template_params, '{}'::jsonb);
    v_metadata JSONB := coalesce(p_metadata, '{}'::jsonb);
    v_rules JSONB;
    v_run_at TIMESTAMPTZ := greatest(coalesce(p_run_at, now()), now());
    v_gov RECORD;
    v_id UUID;
    v_status TEXT;
BEGIN
    IF p_tenant_id IS NULL OR p_patient_id IS NULL
        OR p_channel IS NULL OR p_channel NOT IN ('whatsapp', 'sms', 'in_app')
        OR p_message_type IS NULL OR p_message_type !~ '^[a-z][a-z0-9_]{0,63}$'
        OR jsonb_typeof(v_params) <> 'object' OR octet_length(v_params::text) > 4096
        OR jsonb_typeof(v_metadata) <> 'object' OR octet_length(v_metadata::text) > 4096
        OR (p_dedupe_key IS NOT NULL AND char_length(p_dedupe_key) NOT BETWEEN 1 AND 200) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT t.param_rules INTO v_rules
      FROM ops.message_templates t
     WHERE t.template_id = p_template_id AND t.channel = p_channel;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'TEMPLATE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    -- 04-07a H-SMS + 12A-03 (04 L-B): only the template's own variables, each from its declared source and within its length. A key the provider
    -- reads as a control field (`mobiles`, `template_id`, `sender`, `short_url`, …) is never declared, so it cannot reach the provider.
    IF NOT private.message_params_ok(v_params, v_rules) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT p.phone, p.guardian_phone INTO v_patient
      FROM public.patients p
     WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SUBJECT_MISMATCH' USING ERRCODE = 'P0002';
    END IF;

    -- R-24: a phone message goes only to the patient's own number or the guardian's; no free-form numbers.
    IF p_channel IN ('whatsapp', 'sms') THEN
        v_recipient := coalesce(v_recipient, NULLIF(btrim(v_patient.phone), ''));
        v_national := private.indian_mobile_national(v_recipient);
        IF v_national IS NULL OR v_national IS DISTINCT FROM private.indian_mobile_national(v_patient.phone)
            AND v_national IS DISTINCT FROM private.indian_mobile_national(v_patient.guardian_phone) THEN
            RAISE EXCEPTION 'RECIPIENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
        END IF;
    ELSIF v_recipient IS NOT NULL THEN
        RAISE EXCEPTION 'RECIPIENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    -- An in-app recipient must belong to the subject's clinic.
    IF p_recipient_user_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.memberships m WHERE m.user_id = p_recipient_user_id AND m.tenant_id = p_tenant_id
    ) THEN
        RAISE EXCEPTION 'RECIPIENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    -- 12A-03 (D-3): the governance rule. A blocked message writes no row and returns its reason (the caller's own work stands); a deferred
    -- one is queued for the computed time.
    SELECT g.decision, g.reason, g.send_at INTO v_gov
      FROM private.message_governance(p_tenant_id, p_patient_id, NULL, p_message_type, p_channel, v_run_at) g;
    IF v_gov.decision = 'block' THEN
        RETURN jsonb_build_object('id', NULL, 'status', 'blocked', 'reason', v_gov.reason, 'deduped', false);
    ELSIF v_gov.decision = 'defer' THEN
        v_run_at := greatest(v_gov.send_at, v_run_at);
    END IF;

    INSERT INTO public.communication_queue (
        tenant_id, patient_id, appointment_id, channel, message_type, template_id, template_params,
        recipient_phone, recipient_user_id, max_retries, next_retry_at, metadata, created_by, dedupe_key
    )
    VALUES (
        p_tenant_id, p_patient_id, p_visit_id, p_channel, p_message_type, p_template_id, v_params,
        v_recipient, p_recipient_user_id, 3, v_run_at, v_metadata, p_created_by,
        p_dedupe_key
    )
    ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id, status INTO v_id, v_status;

    IF v_id IS NOT NULL THEN
        RETURN jsonb_build_object('id', v_id, 'status', v_status, 'deduped', false)
               || CASE WHEN v_gov.decision = 'defer' THEN jsonb_build_object('reason', v_gov.reason, 'send_at', v_run_at) ELSE '{}'::jsonb END;
    END IF;

    SELECT q.id, q.status INTO v_id, v_status
      FROM public.communication_queue q
     WHERE q.tenant_id = p_tenant_id AND q.dedupe_key = p_dedupe_key;
    RETURN jsonb_build_object('id', v_id, 'status', v_status, 'deduped', true);
END;
$$;
COMMENT ON FUNCTION private.enqueue_message_internal(uuid, uuid, uuid, text, text, text, jsonb, text, uuid, jsonb, timestamptz, text, uuid) IS
    $c$V2-04 + V2-12A 12A-03: the one writer of communication_queue. Validates input, the template's parameter rules (private.message_params_ok(params, rules)), the subject and recipient (R-24); then private.message_governance at the send time: block -> no row, returns {id: null, status: 'blocked', reason, deduped: false}; defer -> next_retry_at = send_at (result carries reason and send_at); allow -> the row ({id, status, deduped}).$c$;

CREATE OR REPLACE FUNCTION public.communication_queue_claim(p_id uuid)
RETURNS SETOF public.communication_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_row public.communication_queue;
    v_check RECORD;
BEGIN
    -- The row, if this caller may claim it now (status, due time, actor rule unchanged since 000035/000037); locked so two claims never both pass.
    SELECT q.* INTO v_row
      FROM public.communication_queue q
     WHERE q.id = p_id
       AND q.status IN ('pending', 'failed')
       AND q.next_retry_at <= now()
       AND (
           v_uid IS NULL
           OR (q.created_by = v_uid AND q.tenant_id = (SELECT authz.full_tenant_ids() LIMIT 1))
       )
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- 12A-03 (D-3): the governance rule again, at send time. Blocked: the row is cancelled with the reason (its payload is scrubbed by
    -- communication_queue_scrub_payload) and nothing is returned, so the message.send handler finishes the job. Deferred: the row waits for
    -- send_at and the handler defers the job to it.
    SELECT c.decision, c.reason, c.send_at INTO v_check FROM private.message_claim_check(v_row) c;
    IF v_check.decision = 'block' THEN
        UPDATE public.communication_queue q
           SET status = 'cancelled', error_message = left('governance:' || coalesce(v_check.reason, 'BLOCKED'), 500), updated_at = now()
         WHERE q.id = v_row.id;
        RETURN;
    ELSIF v_check.decision = 'defer' THEN
        UPDATE public.communication_queue q
           SET next_retry_at = greatest(v_check.send_at, now() + INTERVAL '1 second'), updated_at = now()
         WHERE q.id = v_row.id;
        RETURN;
    END IF;

    RETURN QUERY
    UPDATE public.communication_queue q
    SET status = 'processing', updated_at = now()
    WHERE q.id = v_row.id
    RETURNING q.*;
END;
$$;
COMMENT ON FUNCTION public.communication_queue_claim(uuid) IS
    $c$V2-04 + V2-12A 12A-03: claims one due row for the sender (pending/failed -> processing). Before it, private.message_claim_check: block -> the row is cancelled with error_message 'governance:<REASON>' and nothing is returned; defer -> next_retry_at = send_at and nothing is returned (the message.send handler then finishes or defers the job from the row's state).$c$;

-- The command steps: a blocked message is not an error of the booking, reschedule or cancel; `enqueued` says whether a row was written.
CREATE OR REPLACE FUNCTION private.step_enqueue_booking_message(p_tenant_id uuid, p_visit_id uuid, p_patient_id uuid, p_doctor_id uuid, p_scheduled_at timestamp with time zone, p_timezone text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_template record;
    v_patient record;
    v_doctor_name text;
    v_params jsonb;
    v_metadata jsonb;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT p.full_name, p.phone INTO v_patient
      FROM public.patients p WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- A patient without a usable mobile number gets no message (the booking itself stands); the old best-effort path
    -- skipped these silently too. Every other refusal below fails the whole command.
    IF private.indian_mobile_national(v_patient.phone) IS NULL THEN
        RETURN jsonb_build_object('enqueued', false);
    END IF;

    SELECT m.full_name INTO v_doctor_name
      FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id;
    v_doctor_name := CASE
        WHEN NULLIF(btrim(v_doctor_name), '') IS NULL THEN 'Doctor'
        WHEN lower(btrim(v_doctor_name)) LIKE 'dr.%' OR lower(btrim(v_doctor_name)) LIKE 'dr %' THEN btrim(v_doctor_name)
        ELSE 'Dr. ' || btrim(v_doctor_name)
    END;
    v_params := jsonb_build_object(
        'patient_name', left(coalesce(NULLIF(btrim(v_patient.full_name), ''), 'Patient'), 200),
        'doctor_name', left(v_doctor_name, 200),
        -- en-IN "medium date, short time" in the clinic's zone: 18 Nov 2026, 3:30 pm.
        'date_time', to_char(p_scheduled_at AT TIME ZONE p_timezone, 'FMDD Mon YYYY, FMHH12:MI am')
    );
    v_metadata := jsonb_build_object('buttons', jsonb_build_array(
        jsonb_build_object('id', 'btn_confirm', 'text', 'Confirm'),
        jsonb_build_object('id', 'btn_cancel', 'text', 'Cancel'),
        jsonb_build_object('id', 'btn_reschedule', 'text', 'Reschedule')
    ));

    -- The request-path rules of public.enqueue_message (000090): a request-callable template, a role that holds the call
    -- site's permission, bounded params and metadata.
    SELECT t.params, t.request_roles INTO v_template
      FROM ops.message_templates t
     WHERE t.template_id = 'appointment_booked' AND t.channel = 'whatsapp';
    IF NOT FOUND OR cardinality(v_template.request_roles) = 0 THEN
        RAISE EXCEPTION 'TEMPLATE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.memberships m
                    WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.role = ANY (v_template.request_roles)) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT private.message_params_ok(v_params, v_template.params, 256)
       OR NOT private.request_message_metadata_ok(v_metadata, p_visit_id) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- One booking message per visit, whatever the retries do: the caller's key lives in its own namespace
    -- (member:<user>:<key>, 04-07a M-DEDUPE), exactly as public.enqueue_message stores it.
    v_result := private.enqueue_message_internal(
        p_tenant_id, p_patient_id, p_visit_id, 'whatsapp', 'appointment_booked', 'appointment_booked',
        v_params, NULL, NULL, v_metadata, now(),
        'member:' || v_uid::text || ':appointment_booked:' || p_visit_id::text,
        v_uid
    );
    -- 12A-03: a message governance blocked (opted out, consent withdrawn, …) is not queued; the booking stands.
    RETURN v_result || jsonb_build_object('enqueued', v_result ->> 'id' IS NOT NULL);
END;
$$;

CREATE OR REPLACE FUNCTION private.step_enqueue_visit_message(p_tenant_id uuid, p_visit_id uuid, p_patient_id uuid, p_template_id text, p_params jsonb, p_dedupe_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_phone text;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_template_id IS NULL OR p_template_id NOT IN ('appointment_rescheduled', 'appointment_cancelled') THEN
        RAISE EXCEPTION 'TEMPLATE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    SELECT p.phone INTO v_phone FROM public.patients p WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- A patient without a usable mobile number gets no message (the change itself stands, as for the booking message).
    IF private.indian_mobile_national(v_phone) IS NULL THEN
        RETURN jsonb_build_object('enqueued', false);
    END IF;
    -- private.enqueue_message_internal validates the template row and the parameter rules, the recipient (the patient's
    -- own number) and the dedupe key; the key lives in the caller's own namespace (04-07a M-DEDUPE), as for the booking.
    v_result := private.enqueue_message_internal(
        p_tenant_id, p_patient_id, p_visit_id, 'whatsapp', p_template_id, p_template_id,
        p_params, NULL, NULL, NULL, now(),
        'member:' || v_uid::text || ':' || p_dedupe_key,
        v_uid
    );
    -- 12A-03: a blocked message is not queued; the reschedule or cancel stands.
    RETURN v_result || jsonb_build_object('enqueued', v_result ->> 'id' IS NOT NULL);
END;
$$;

-- 7. Inbound STOP reply ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.record_patient_reply_opt_out(p_system_actor text, p_queue_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_q record;
    v_changed boolean := false;
    v_consent_id uuid;
BEGIN
    IF auth.uid() IS NOT NULL OR p_system_actor IS DISTINCT FROM 'system:messaging_webhook'
       OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_queue_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The message the patient replied to (routed by replyMsgId only, in the route) names the clinic and the patient.
    SELECT q.tenant_id, q.patient_id INTO v_q FROM public.communication_queue q WHERE q.id = p_queue_id;
    IF NOT FOUND OR v_q.patient_id IS NULL THEN
        RETURN jsonb_build_object('applied', false);
    END IF;

    UPDATE public.patients p SET whatsapp_opt_out = true, updated_at = now()
     WHERE p.id = v_q.patient_id AND p.tenant_id = v_q.tenant_id AND NOT p.whatsapp_opt_out;
    v_changed := FOUND;

    -- One withdrawal per STOP that changes something: a repeated STOP (already withdrawn) adds no record.
    IF private.consent_state(v_q.tenant_id, v_q.patient_id, 'appointment_communications') <> 'withdrawn' THEN
        INSERT INTO public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, notice_version, language, channel, evidence)
        VALUES (v_q.tenant_id, v_q.patient_id, 'appointment_communications', 'withdrawn', NULL, private.consent_notice_current(), NULL,
                'whatsapp', 'patient_reply')
        RETURNING id INTO v_consent_id;
        v_changed := true;
        INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
        VALUES (v_q.tenant_id, NULL, 'patient', 'system', 'patient.consent.withdrawn', 'consent', v_consent_id,
                jsonb_build_object('consent_type', 'appointment_communications', 'status', 'withdrawn', 'reason', 'patient_reply'));
    END IF;
    RETURN jsonb_build_object('applied', v_changed);
END;
$$;
REVOKE ALL ON FUNCTION public.record_patient_reply_opt_out(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_patient_reply_opt_out(text, uuid) TO service_role;
COMMENT ON FUNCTION public.record_patient_reply_opt_out(text, uuid) IS
    'V2-12A 12A-03: the inbound "STOP" / "stop reminders" reply (system:messaging_webhook, service role only). For the patient of the queue row the reply answered: whatsapp_opt_out = true and, unless already withdrawn, a withdrawn appointment_communications record with evidence patient_reply (recorded_by NULL) and its audit row. Returns {applied}. Queued messages are then cancelled at claim (OPTED_OUT).';

-- Migration: 000164_review_fixes_12a.sql
-- V2-12A 12A-06a: the one review-fix round of 12A (isolated + adversarial review of 000160..000163).
--
-- H-1  api_keys.key_hash is no longer the credential: the API RPCs keep receiving sha256(raw key) hex, the table stores
--      sha256(that hex) and private.api_principal compares the digest of what it receives. Members no longer read key_hash
--      (column SELECT grant). Keys stored before this migration cannot be re-hashed (the raw key is not known): revoked.
-- M-1  A platform kill switch in the database: public.platform_settings.api_v1_enabled (default false; no tenant grant; set by
--      SQL per environment, runbook). private.api_principal answers API_DISABLED while it is off (lib/api/with-api.ts: 404).
-- M-2  public.rate_limit_hit ip policies take only a 64-hex key (the app's HMAC-SHA256 of the address under
--      RATE_LIMIT_KEY_SECRET): no address reaches the database in clear. L-1: tenant policies need the policy's permission.
-- M-3  api_keys INSERT (member path): created_at forced to now(), expires_at must be in (now(), now() + 730 days].
-- M-4  tenant_messaging_config: the quota columns are not writable by members (column INSERT/UPDATE grants).
-- M-5  public.enqueue_message (member path): patient_name, clinic_name and doctor_name are filled in SQL from the patient, the
--      clinic and the visit's doctor (caller values ignored); a link parameter (and a button url) must be the app's share-link
--      shape `/r/<64 hex>` naming a live share token of this clinic that the caller minted for a record of this patient.
-- M-6  private.message_claim_check: an appointment_reminder later than 30 min before the appointment is blocked TOO_LATE.
-- M-7  public.record_patient_reply_opt_out_by_number: a STOP without replyMsgId opts out every patient (any clinic) whose own or
--      guardian number is the sender's and who was sent a WhatsApp message at that number; withdrawn consent (patient_reply) each.
-- L-2  private.patient_is_restricted also true for a deleted patient.
-- L-3  public.api_v1_book: a doctor without a stored schedule is SLOT_UNAVAILABLE (08 R-9, as api_v1_slots).
-- L-4  public.communication_queue_claim gets lock_timeout 2s.
-- L-5  ops.cleanup() clears an expired previous webhook signing secret.
-- L-6  consent_records: no direct INSERT by members (public.record_consent and the definer steps write it).
-- L4   The booking/reschedule/cancel message steps sanitise names (control characters, links) instead of failing the command.
-- L7   A member-inserted webhook signing secret must have the generator's shape whsec_<48 hex>.
-- Per-migration checklist: one column added (platform_settings), grants narrowed on four tables, one function created per new
-- rule, replaced functions keep their signatures (ACL kept by CREATE OR REPLACE), one new service-role RPC. Data: pre-000164 API
-- keys revoked (no consumers, PO-16). Expand-only otherwise.

-- H-1 / M-1 ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings ADD COLUMN api_v1_enabled boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.platform_settings.api_v1_enabled IS
    'V2-12A 12A-06a (M-1): the platform kill switch of API v1 (default off). Set per environment by SQL (deploy runbook); no tenant access. '
    'While false every api_v1_* RPC answers API_DISABLED (HTTP 404) before the key is looked at.';

-- Keys stored as the request credential cannot be converted: revoke them (no consumers, PO-16; local/staging keys only).
UPDATE public.api_keys k SET revoked_at = now(), updated_at = now() WHERE k.revoked_at IS NULL;
COMMENT ON COLUMN public.api_keys.key_hash IS
    'V2-12A 12A-06a (H-1): sha256 hex of the sha256 hex of the raw key. The API RPCs receive sha256(raw key) hex and compare its digest, '
    'so this stored value is not a credential. Not readable by members.';

REVOKE SELECT ON public.api_keys FROM authenticated;
GRANT SELECT (id, tenant_id, name, key_prefix, created_by, scopes, last_used_at, revoked_at, created_at, updated_at, expires_at,
              principal_membership_id, last4) ON public.api_keys TO authenticated;

CREATE OR REPLACE FUNCTION private.api_principal(p_key_hash text, p_scope text,
                                                 OUT o_code text, OUT o_tenant_id uuid, OUT o_key_id uuid, OUT o_user_id uuid)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_key record;
    v_tz text;
    v_hit record;
BEGIN
    -- M-1: the platform switch first (nothing is looked up or counted while API v1 is off).
    IF NOT coalesce((SELECT s.api_v1_enabled FROM public.platform_settings s WHERE s.id), false) THEN
        o_code := 'API_DISABLED';
        RETURN;
    END IF;
    IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' OR private.api_scope_permission(p_scope) IS NULL THEN
        o_code := 'INVALID_KEY';
        RETURN;
    END IF;

    -- H-1: the stored hash is the digest of the presented one, so a stored value presented as the key never matches.
    SELECT k.id, k.tenant_id, k.created_by, k.scopes, m.role AS member_role
      INTO v_key
      FROM public.api_keys k
      JOIN public.memberships m ON m.id = k.principal_membership_id
     WHERE k.key_hash = encode(extensions.digest(p_key_hash, 'sha256'), 'hex')
       AND k.revoked_at IS NULL
       AND k.expires_at > now()
       AND m.tenant_id = k.tenant_id
       AND m.user_id = k.created_by
       AND m.status = 'active';
    IF NOT FOUND OR NOT authz.role_has_permission(v_key.member_role, 'clinic:manage') THEN
        o_code := 'INVALID_KEY';
        RETURN;
    END IF;
    o_tenant_id := v_key.tenant_id;
    o_key_id := v_key.id;
    o_user_id := v_key.created_by;

    IF billing_internal.tenant_access_level(v_key.tenant_id, now()) IS DISTINCT FROM 'full'
       OR NOT coalesce((SELECT s.api_enabled FROM public.tenant_api_settings s WHERE s.tenant_id = v_key.tenant_id), false) THEN
        o_code := 'CLINIC_LOCKED';
    END IF;

    IF o_code IS NULL THEN
        SELECT * INTO v_hit FROM private.rate_limit_hit_key('api.key', v_key.id::text);
        IF NOT v_hit.allowed THEN
            o_code := 'RATE_LIMITED';
        ELSE
            SELECT * INTO v_hit FROM private.rate_limit_hit_key('api.tenant', v_key.tenant_id::text);
            IF NOT v_hit.allowed THEN
                o_code := 'RATE_LIMITED';
            END IF;
        END IF;
    END IF;

    IF o_code IS NULL AND NOT (p_scope = ANY (v_key.scopes)) THEN
        o_code := 'SCOPE_DENIED';
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = v_key.tenant_id;
    INSERT INTO public.api_key_usage_daily AS u (tenant_id, api_key_id, date, request_count, error_count, last_request_at)
    VALUES (v_key.tenant_id, v_key.id, (now() AT TIME ZONE coalesce(v_tz, 'Asia/Kolkata'))::date, 1,
            CASE WHEN o_code IS NULL THEN 0 ELSE 1 END, now())
    ON CONFLICT (api_key_id, date) DO UPDATE
        SET request_count = u.request_count + 1,
            error_count = u.error_count + EXCLUDED.error_count,
            last_request_at = EXCLUDED.last_request_at;
    UPDATE public.api_keys k SET last_used_at = now() WHERE k.id = v_key.id;
END;
$$;
COMMENT ON FUNCTION private.api_principal(text, text) IS
    'V2-12A 12A-05 + 12A-06a: the API key of a request, by SHA-256 hex of the raw key (stored: the digest of that hex, H-1): o_code NULL '
    '(allowed) or API_DISABLED (platform switch off, M-1) / INVALID_KEY / CLINIC_LOCKED / RATE_LIMITED / SCOPE_DENIED; counts the request '
    'in api_key_usage_daily. Called only by the definer api_v1_* functions.';

CREATE OR REPLACE FUNCTION private.api_v1_status(p_code text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE p_code
        WHEN 'INVALID_KEY' THEN 401
        WHEN 'SCOPE_DENIED' THEN 403
        WHEN 'CLINIC_LOCKED' THEN 403
        WHEN 'NOT_FOUND' THEN 404
        WHEN 'API_DISABLED' THEN 404
        WHEN 'ROW_CHANGED' THEN 409
        WHEN 'SLOT_TAKEN' THEN 409
        WHEN 'SLOT_UNAVAILABLE' THEN 409
        WHEN 'INVALID_STATE' THEN 409
        WHEN 'VALIDATION_FAILED' THEN 422
        WHEN 'IDEMPOTENCY_MISMATCH' THEN 422
        WHEN 'RATE_LIMITED' THEN 429
        ELSE 500
    END
$$;

-- M-3: the member path cannot forge created_at (the expiry CHECK is relative to it) --------------------------------------------------------
CREATE OR REPLACE FUNCTION private.api_keys_scope_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_scope text;
    v_perm text;
BEGIN
    IF v_uid IS NULL THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.created_by IS DISTINCT FROM v_uid THEN
            RAISE EXCEPTION 'API_KEY_ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
        SELECT m.id INTO NEW.principal_membership_id
          FROM public.memberships m
         WHERE m.tenant_id = NEW.tenant_id AND m.user_id = v_uid AND m.status = 'active';
        IF NEW.principal_membership_id IS NULL THEN
            RAISE EXCEPTION 'API_KEY_ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
        IF cardinality(coalesce(NEW.scopes, '{}'::text[])) = 0 OR NEW.last4 IS NULL THEN
            RAISE EXCEPTION 'API_KEY_SCOPE_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
        IF NEW.revoked_at IS NOT NULL OR NEW.last_used_at IS NOT NULL THEN
            RAISE EXCEPTION 'API_KEY_IMMUTABLE' USING ERRCODE = '42501';
        END IF;
        -- 12A-06a M-3: the key's age starts now, and it lives at most 730 days from now (D-11).
        NEW.created_at := now();
        IF NEW.expires_at IS NULL OR NEW.expires_at <= now() OR NEW.expires_at > now() + INTERVAL '730 days' THEN
            RAISE EXCEPTION 'API_KEY_EXPIRY_INVALID' USING ERRCODE = '22023';
        END IF;
        FOREACH v_scope IN ARRAY NEW.scopes LOOP
            v_perm := CASE v_scope
                WHEN 'slots:read' THEN 'appointments:view'
                WHEN 'appointments:read' THEN 'appointments:view'
                WHEN 'appointments:write' THEN 'appointments:edit'
                WHEN 'patients:lookup' THEN 'patients:view'
                WHEN 'webhooks:manage' THEN 'clinic:manage'
            END;
            IF v_perm IS NULL OR NOT public.has_permission(NEW.tenant_id, v_perm) THEN
                RAISE EXCEPTION 'API_KEY_SCOPE_FORBIDDEN' USING ERRCODE = '42501';
            END IF;
        END LOOP;
    ELSE
        IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
           OR NEW.key_hash IS DISTINCT FROM OLD.key_hash
           OR NEW.key_prefix IS DISTINCT FROM OLD.key_prefix
           OR NEW.created_by IS DISTINCT FROM OLD.created_by
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR NEW.scopes IS DISTINCT FROM OLD.scopes
           OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
           OR NEW.last4 IS DISTINCT FROM OLD.last4
           OR (NEW.principal_membership_id IS DISTINCT FROM OLD.principal_membership_id AND NEW.principal_membership_id IS NOT NULL) THEN
            RAISE EXCEPTION 'API_KEY_IMMUTABLE' USING ERRCODE = '42501';
        END IF;
        IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
            RAISE EXCEPTION 'API_KEY_REVOKED' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

-- L-3: api_v1_book refuses a doctor without a stored schedule -------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.api_v1_book(p_key_hash text, p_idempotency_key text, p_doctor_id uuid, p_scheduled_at timestamptz,
                                              p_duration_minutes integer DEFAULT NULL, p_patient_id uuid DEFAULT NULL,
                                              p_new_patient jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_p record;
    v_answer jsonb;
    v_new jsonb := CASE WHEN p_new_patient IS NULL OR jsonb_typeof(p_new_patient) = 'null' THEN NULL ELSE p_new_patient END;
    v_duration integer := p_duration_minutes;
    v_saved jsonb;
    v_result jsonb;
    v_code text;
    v_data jsonb;
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'appointments:write');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    v_answer := private.api_v1_claim(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, jsonb_build_object(
        'op', 'book', 'doctor', p_doctor_id, 'at', extract(epoch FROM p_scheduled_at)::text, 'duration', p_duration_minutes,
        'patient', p_patient_id, 'new', v_new));
    IF v_answer IS NOT NULL THEN
        RETURN v_answer;
    END IF;

    IF p_doctor_id IS NULL OR p_scheduled_at IS NULL OR (p_patient_id IS NULL) = (v_new IS NULL)
       OR (v_new IS NOT NULL AND (jsonb_typeof(v_new) <> 'object'
            OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_new) k WHERE k NOT IN ('full_name', 'phone', 'date_of_birth', 'sex')))) THEN
        v_code := 'VALIDATION_FAILED';
    ELSIF p_scheduled_at <= now() THEN
        v_code := 'SLOT_UNAVAILABLE';
    -- 12A-06a L-3 (08 R-9): the voice bot never books unconfirmed hours (a NULL schedule reads as default hours on the staff screens).
    ELSIF EXISTS (SELECT 1 FROM public.memberships m
                   WHERE m.tenant_id = v_p.o_tenant_id AND m.user_id = p_doctor_id AND m.availability_schedule IS NULL) THEN
        v_code := 'SLOT_UNAVAILABLE';
    END IF;
    IF v_code IS NULL AND v_duration IS NULL THEN
        SELECT coalesce(m.default_slot_duration_minutes, 15) INTO v_duration
          FROM public.memberships m WHERE m.tenant_id = v_p.o_tenant_id AND m.user_id = p_doctor_id;
        v_duration := coalesce(v_duration, 15);
    END IF;

    IF v_code IS NULL THEN
        BEGIN
            v_saved := private.api_act_as(v_p.o_tenant_id, v_p.o_user_id, v_p.o_key_id);
            v_result := public.register_and_book(v_p.o_tenant_id, p_patient_id, v_new, p_doctor_id, p_scheduled_at, v_duration,
                                                 false, gen_random_uuid(), NULL, false, false);
            PERFORM private.api_act_end(v_saved);
            SELECT jsonb_build_object('id', v.id, 'patient_id', v.patient_id, 'patient_created', (v_result ->> 'patient_created')::boolean,
                                      'doctor_id', v.doctor_id, 'scheduled_at', private.api_v1_iso(v.scheduled_at),
                                      'duration_minutes', v.estimated_duration_minutes, 'status', v.status, 'version', v.row_version)
              INTO v_data
              FROM public.visits v WHERE v.id = (v_result ->> 'visit_id')::uuid AND v.tenant_id = v_p.o_tenant_id;
        EXCEPTION WHEN OTHERS THEN
            v_code := private.api_v1_refusal(SQLERRM);
            IF v_code IS NULL THEN
                RAISE;
            END IF;
        END;
    END IF;
    RETURN private.api_v1_finish(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, v_code, v_data, 201);
END;
$$;

-- M-2 / L-1: the limiter's ip keys are opaque (HMAC from the app); tenant budgets need the policy's permission --------------------------------
CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_policy text, p_key text DEFAULT NULL)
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
    v_perm text;
BEGIN
    SELECT p.scope INTO v_scope FROM private.rate_limit_policies() p WHERE p.bucket = p_policy;
    IF NOT FOUND OR v_scope = 'internal' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF v_scope = 'ip' THEN
        -- 12A-06a M-2: HMAC-SHA256(RATE_LIMIT_KEY_SECRET, address) as 64 lower-case hex; never the address itself.
        IF p_key IS NULL OR p_key !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_key := p_key;
    ELSE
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
            -- 12A-06a L-1: only a member who may do the limited thing spends the clinic's budget.
            v_perm := CASE p_policy WHEN 'invite.tenant' THEN 'staff:invite' WHEN 'ai.tenant' THEN 'consultations:edit' END;
            IF v_key IS NULL OR v_perm IS NULL OR NOT public.has_permission(v_key::uuid, v_perm) THEN
                RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    RETURN QUERY SELECT h.allowed, h.remaining, h.reset_at FROM private.rate_limit_hit_key(p_policy, v_key) h;
END;
$$;
COMMENT ON FUNCTION public.rate_limit_hit(text, text) IS
    'V2-12A 12A-02 + 12A-06a: one hit against a policy of the closed list (private.rate_limit_policies) -> (allowed, remaining, reset_at). '
    'user/tenant policies take no key (auth.uid() / the active full clinic; tenant policies also need their permission: invite.tenant '
    'staff:invite, ai.tenant consultations:edit; 42501 otherwise); ip policies take the app''s HMAC-SHA256 of the client address as 64 hex '
    '(anon allowed); internal policies are refused (INPUT_INVALID), as is an unknown policy or a malformed key.';

-- M-4: members do not write the fair-use quota ----------------------------------------------------------------------------------------------
REVOKE INSERT, UPDATE ON public.tenant_messaging_config FROM authenticated;
GRANT INSERT (id, tenant_id, whatsapp_enabled, sms_enabled, quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
              auto_prescription_share, auto_lab_share, auto_receipt_share, auto_reminder_hours, created_at, updated_at,
              reminder_windows_h, reminders_enabled) ON public.tenant_messaging_config TO authenticated;
GRANT UPDATE (tenant_id, whatsapp_enabled, sms_enabled, quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
              auto_prescription_share, auto_lab_share, auto_receipt_share, auto_reminder_hours, updated_at,
              reminder_windows_h, reminders_enabled) ON public.tenant_messaging_config TO authenticated;

-- L-6: consent records are written by public.record_consent and the definer steps only --------------------------------------------------------
REVOKE INSERT ON public.consent_records FROM authenticated;

-- L-2 --------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.patient_is_restricted(p_tenant uuid, p_patient uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT p.status IN ('restricted', 'erased') OR p.erased_at IS NOT NULL OR p.is_deleted
          FROM public.patients p
         WHERE p.id = p_patient AND p.tenant_id = p_tenant
    ), true);
$$;
COMMENT ON FUNCTION private.patient_is_restricted(uuid, uuid) IS
    'V2-12A 12A-03 + 12A-06a (L-2): the V2-13 hook (rights requests replace the body): true for a restricted, erased or deleted patient, or one not in the clinic. message_governance blocks PATIENT_RESTRICTED on it.';

-- L4 / M-5 helpers ------------------------------------------------------------------------------------------------------------------------------
-- A name as a message parameter: control characters become spaces, a link marker is broken (`https:` -> `https`, `www.` -> `www `),
-- so private.message_params_ok accepts it and a booking never fails on a name. NULL when nothing is left.
CREATE FUNCTION private.message_safe_name(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT NULLIF(btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(coalesce(p_name, ''),
               '[[:cntrl:]]+', ' ', 'g'), '(https?):', '\1', 'gi'), 'www\.', 'www ', 'gi'), '\s+', ' ', 'g')), '');
$$;
REVOKE ALL ON FUNCTION private.message_safe_name(text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.message_safe_name(text) IS
    'V2-12A 12A-06a (L4): a display name made safe for a message parameter (no control characters, no link marker); NULL when empty.';

-- The name parameters of a params object, sanitised (other keys unchanged).
CREATE FUNCTION private.message_names_sanitised(p_params jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN jsonb_typeof(p_params) IS DISTINCT FROM 'object' THEN p_params ELSE (
        SELECT coalesce(jsonb_object_agg(e.key,
                   CASE WHEN e.key IN ('patient_name', 'doctor_name', 'clinic_name') AND jsonb_typeof(e.value) = 'string'
                        THEN to_jsonb(coalesce(private.message_safe_name(e.value #>> '{}'), ''))
                        ELSE e.value END), '{}'::jsonb)
          FROM jsonb_each(p_params) e) END;
$$;
REVOKE ALL ON FUNCTION private.message_names_sanitised(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- M-5: a link a member may send: the app's share-link shape, naming a live token of this clinic that this member minted for a record of
-- this patient. The origin is not known in SQL: https to any host name, or http to a loopback host (the local and test lanes).
CREATE FUNCTION private.member_share_link_ok(p_tenant uuid, p_patient uuid, p_uid uuid, p_url text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT p_url ~ '^(https://[A-Za-z0-9.-]+|http://(127\.0\.0\.1|localhost))(:[0-9]{1,5})?/r/[0-9a-f]{64}$'
       AND p_patient IS NOT NULL
       AND EXISTS (
            SELECT 1
              FROM public.document_share_tokens s
             WHERE s.token_hash = public.share_token_hash(substring(p_url FROM '/r/([0-9a-f]{64})$'))
               AND s.tenant_id = p_tenant
               AND s.created_by = p_uid
               AND s.revoked_at IS NULL
               AND s.expires_at > now()
               AND p_patient = CASE s.resource_type
                   WHEN 'patient_document' THEN (SELECT d.patient_id FROM public.patient_documents d
                                                  WHERE d.id = s.resource_id AND d.tenant_id = s.tenant_id)
                   WHEN 'prescription' THEN (SELECT r.patient_id FROM public.prescriptions r
                                              WHERE r.id = s.resource_id AND r.tenant_id = s.tenant_id)
                   WHEN 'invoice' THEN (SELECT i.patient_id FROM public.invoices i
                                         WHERE i.id = s.resource_id AND i.tenant_id = s.tenant_id)
                   WHEN 'referral' THEN (SELECT f.patient_id FROM public.referrals f
                                          WHERE f.id = s.resource_id AND f.tenant_id = s.tenant_id)
               END);
$$;
REVOKE ALL ON FUNCTION private.member_share_link_ok(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.member_share_link_ok(uuid, uuid, uuid, text) IS
    'V2-12A 12A-06a (M-5): true when p_url is <https origin, or http loopback>/r/<64 hex> and the token is a live share token of p_tenant '
    'created by p_uid for a document, prescription, invoice or referral of p_patient.';

CREATE OR REPLACE FUNCTION public.enqueue_message(p_tenant_id uuid, p_patient_id uuid, p_visit_id uuid, p_channel text, p_message_type text, p_template_id text, p_template_params jsonb, p_recipient_phone text, p_recipient_user_id uuid, p_metadata jsonb, p_run_at timestamp with time zone DEFAULT now(), p_dedupe_key text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_subject RECORD;
    v_patient_id UUID;
    v_template RECORD;
    v_params JSONB := coalesce(p_template_params, '{}'::jsonb);
    v_patient_name TEXT;
    v_clinic_name TEXT;
    v_doctor_name TEXT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_subject FROM private.message_subject(p_patient_id, p_visit_id);

    IF p_tenant_id IS NULL
        OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1)
        OR (p_visit_id IS NOT NULL AND v_subject.visit_tenant IS DISTINCT FROM p_tenant_id)
        OR (p_patient_id IS NOT NULL AND v_subject.patient_tenant IS DISTINCT FROM p_tenant_id) THEN
        RAISE EXCEPTION 'SUBJECT_MISMATCH' USING ERRCODE = 'P0002';
    END IF;
    IF p_visit_id IS NOT NULL AND p_patient_id IS NOT NULL AND v_subject.visit_patient IS DISTINCT FROM p_patient_id THEN
        RAISE EXCEPTION 'SUBJECT_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    v_patient_id := coalesce(p_patient_id, v_subject.visit_patient);

    SELECT t.params, t.request_roles, t.param_rules INTO v_template
      FROM ops.message_templates t
     WHERE t.template_id = p_template_id AND t.channel = p_channel;
    IF NOT FOUND OR cardinality(v_template.request_roles) = 0 THEN
        RAISE EXCEPTION 'TEMPLATE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.role = ANY (v_template.request_roles)
    ) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF p_message_type IS DISTINCT FROM p_template_id
        OR jsonb_typeof(v_params) <> 'object'
        OR NOT private.message_params_ok(v_params, v_template.params, 256)
        OR NOT private.request_message_metadata_ok(p_metadata, p_visit_id)
        OR (p_run_at IS NOT NULL AND p_run_at > now() + INTERVAL '90 days')
        OR (p_dedupe_key IS NOT NULL AND char_length(p_dedupe_key) NOT BETWEEN 1 AND 150) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 12A-06a M-5: the names come from the records, never from the caller (a member cannot put free text in a template).
    SELECT left(coalesce(private.message_safe_name(p.full_name), 'Patient'), 200) INTO v_patient_name
      FROM public.patients p WHERE p.id = v_patient_id AND p.tenant_id = p_tenant_id;
    SELECT left(coalesce(private.message_safe_name(t.name), 'Clinic'), 200) INTO v_clinic_name
      FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT left(coalesce(private.message_safe_name(private.doctor_display_name(p_tenant_id, v.doctor_id)), 'Doctor'), 200)
      INTO v_doctor_name
      FROM public.visits v WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id AND v.doctor_id IS NOT NULL;
    SELECT coalesce(jsonb_object_agg(e.key, CASE v_template.param_rules -> e.key ->> 'source'
               WHEN 'patient_name' THEN to_jsonb(coalesce(v_patient_name, 'Patient'))
               WHEN 'clinic_name' THEN to_jsonb(coalesce(v_clinic_name, 'Clinic'))
               WHEN 'doctor_name' THEN to_jsonb(coalesce(v_doctor_name, 'Doctor'))
               ELSE e.value END), '{}'::jsonb)
      INTO v_params
      FROM jsonb_each(v_params) e;

    -- 12A-06a M-5: a link (parameter or button) is a share link this member minted for this patient's record.
    IF EXISTS (SELECT 1 FROM jsonb_each(v_params) e
                WHERE v_template.param_rules -> e.key ->> 'source' = 'link'
                  AND coalesce(e.value #>> '{}', '') <> ''
                  AND NOT private.member_share_link_ok(p_tenant_id, v_patient_id, v_uid, e.value #>> '{}'))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_metadata -> 'buttons') = 'array'
                                                          THEN p_metadata -> 'buttons' ELSE '[]'::jsonb END) b
                   WHERE coalesce(b.value ->> 'url', '') <> ''
                     AND NOT private.member_share_link_ok(p_tenant_id, v_patient_id, v_uid, b.value ->> 'url')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    RETURN private.enqueue_message_internal(
        p_tenant_id, v_patient_id, p_visit_id, p_channel, p_message_type, p_template_id,
        v_params, p_recipient_phone, p_recipient_user_id,
        coalesce(p_metadata, '{}'::jsonb), p_run_at,
        CASE WHEN p_dedupe_key IS NULL THEN NULL ELSE 'member:' || v_uid::text || ':' || p_dedupe_key END,
        v_uid
    );
END;
$$;
COMMENT ON FUNCTION public.enqueue_message(uuid, uuid, uuid, text, text, text, jsonb, text, uuid, jsonb, timestamptz, text) IS
    'V2-04 + 05-02c + 12A-06a (M-5): the member path to communication_queue: active clinic, subject in it, a request-callable template and '
    'a role holding it, bounded input; patient_name / clinic_name / doctor_name are filled from the patient, the clinic and the visit''s '
    'doctor (caller values ignored); a link parameter or button url must be a live share link the caller minted for this patient '
    '(private.member_share_link_ok). Then private.enqueue_message_internal (governance).';

-- L4: the command steps sanitise names --------------------------------------------------------------------------------------------------------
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
    IF private.indian_mobile_national(v_patient.phone) IS NULL THEN
        RETURN jsonb_build_object('enqueued', false);
    END IF;

    -- 12A-06a L4: names are sanitised (control characters, link markers), never a reason to fail the booking.
    v_doctor_name := coalesce(private.message_safe_name(private.doctor_display_name(p_tenant_id, p_doctor_id)), 'Doctor');
    v_params := jsonb_build_object(
        'patient_name', left(coalesce(private.message_safe_name(v_patient.full_name), 'Patient'), 200),
        'doctor_name', left(v_doctor_name, 200),
        'date_time', to_char(p_scheduled_at AT TIME ZONE p_timezone, 'FMDD Mon YYYY, FMHH12:MI am')
    );
    v_metadata := jsonb_build_object('buttons', jsonb_build_array(
        jsonb_build_object('id', 'btn_confirm', 'text', 'Confirm'),
        jsonb_build_object('id', 'btn_cancel', 'text', 'Cancel'),
        jsonb_build_object('id', 'btn_reschedule', 'text', 'Reschedule')
    ));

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

    v_result := private.enqueue_message_internal(
        p_tenant_id, p_patient_id, p_visit_id, 'whatsapp', 'appointment_booked', 'appointment_booked',
        v_params, NULL, NULL, v_metadata, now(),
        'member:' || v_uid::text || ':appointment_booked:' || p_visit_id::text,
        v_uid
    );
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
    IF private.indian_mobile_national(v_phone) IS NULL THEN
        RETURN jsonb_build_object('enqueued', false);
    END IF;
    -- 12A-06a L4: the names the command built are sanitised, never a reason to fail the reschedule or cancel.
    v_result := private.enqueue_message_internal(
        p_tenant_id, p_patient_id, p_visit_id, 'whatsapp', p_template_id, p_template_id,
        private.message_names_sanitised(p_params), NULL, NULL, NULL, now(),
        'member:' || v_uid::text || ':' || p_dedupe_key,
        v_uid
    );
    RETURN v_result || jsonb_build_object('enqueued', v_result ->> 'id' IS NOT NULL);
END;
$$;

-- M-6: a reminder is never sent less than 30 min before its appointment ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.message_claim_check(p_row public.communication_queue)
RETURNS TABLE (decision text, reason text, send_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_gov record;
    v_rem record;
BEGIN
    IF p_row.patient_id IS NULL THEN
        RETURN QUERY SELECT 'allow'::text, NULL::text, now();
        RETURN;
    END IF;

    SELECT g.decision, g.reason, g.send_at INTO v_gov
      FROM private.message_governance(p_row.tenant_id, p_row.patient_id, NULL, p_row.message_type, p_row.channel, now()) g;
    IF v_gov.decision <> 'allow' THEN
        RETURN QUERY SELECT v_gov.decision, v_gov.reason, v_gov.send_at;
        RETURN;
    END IF;

    IF p_row.message_type = 'appointment_reminder' THEN
        SELECT ar.scheduled_at AS reminder_at, v.status AS visit_status, v.scheduled_at AS visit_at INTO v_rem
          FROM public.appointment_reminders ar
          LEFT JOIN public.visits v ON v.id = ar.visit_id AND v.tenant_id = ar.tenant_id
         WHERE ar.queue_id = p_row.id AND ar.tenant_id = p_row.tenant_id;
        IF NOT FOUND OR v_rem.visit_status IS NULL OR v_rem.visit_status NOT IN ('booked', 'confirmed')
           OR v_rem.visit_at IS DISTINCT FROM v_rem.reminder_at THEN
            RETURN QUERY SELECT 'block'::text, 'VISIT_CHANGED'::text, NULL::timestamptz;
            RETURN;
        END IF;
        -- 12A-06a M-6 (D-7): a reminder delayed (quiet hours, a runner outage, retries) to less than 30 min before the appointment is
        -- not sent.
        IF now() > v_rem.reminder_at - INTERVAL '30 minutes' THEN
            RETURN QUERY SELECT 'block'::text, 'TOO_LATE'::text, NULL::timestamptz;
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM public.tenant_messaging_config c WHERE c.tenant_id = p_row.tenant_id AND NOT c.reminders_enabled) THEN
            RETURN QUERY SELECT 'block'::text, 'REMINDERS_OFF'::text, NULL::timestamptz;
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT 'allow'::text, NULL::text, now();
END;
$$;
COMMENT ON FUNCTION private.message_claim_check(public.communication_queue) IS
    'V2-12A 12A-03 + 12A-04 + 12A-06a: what communication_queue_claim asks before it hands a row to the sender: message_governance at now(), then per-type checks: appointment_reminder -> VISIT_CHANGED unless its visit is still booked/confirmed at the reminder''s scheduled_at, TOO_LATE after scheduled_at - 30 min (M-6), REMINDERS_OFF when the clinic switched reminders off. Returns (decision allow|defer|block, reason, send_at).';

-- L-4 ---------------------------------------------------------------------------------------------------------------------------------------
ALTER FUNCTION public.communication_queue_claim(uuid) SET lock_timeout = '2s';

-- M-7: STOP without replyMsgId ----------------------------------------------------------------------------------------------------------------
-- One patient's opt-out from their own reply: whatsapp_opt_out and, unless already withdrawn, a withdrawn appointment_communications record
-- (evidence patient_reply) and its audit row. True when something changed.
CREATE FUNCTION private.patient_reply_opt_out_apply(p_tenant uuid, p_patient uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_changed boolean;
    v_consent_id uuid;
BEGIN
    UPDATE public.patients p SET whatsapp_opt_out = true, updated_at = now()
     WHERE p.id = p_patient AND p.tenant_id = p_tenant AND NOT p.whatsapp_opt_out;
    v_changed := FOUND;
    IF private.consent_state(p_tenant, p_patient, 'appointment_communications') <> 'withdrawn' THEN
        INSERT INTO public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, notice_version, language, channel, evidence)
        VALUES (p_tenant, p_patient, 'appointment_communications', 'withdrawn', NULL, private.consent_notice_current(), NULL,
                'whatsapp', 'patient_reply')
        RETURNING id INTO v_consent_id;
        v_changed := true;
        INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
        VALUES (p_tenant, NULL, 'patient', 'system', 'patient.consent.withdrawn', 'consent', v_consent_id,
                jsonb_build_object('consent_type', 'appointment_communications', 'status', 'withdrawn', 'reason', 'patient_reply'));
    END IF;
    RETURN v_changed;
END;
$$;
REVOKE ALL ON FUNCTION private.patient_reply_opt_out_apply(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_patient_reply_opt_out(p_system_actor text, p_queue_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_q record;
BEGIN
    IF auth.uid() IS NOT NULL OR p_system_actor IS DISTINCT FROM 'system:messaging_webhook'
       OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_queue_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT q.tenant_id, q.patient_id INTO v_q FROM public.communication_queue q WHERE q.id = p_queue_id;
    IF NOT FOUND OR v_q.patient_id IS NULL THEN
        RETURN jsonb_build_object('applied', false);
    END IF;
    RETURN jsonb_build_object('applied', private.patient_reply_opt_out_apply(v_q.tenant_id, v_q.patient_id));
END;
$$;

CREATE FUNCTION public.record_patient_reply_opt_out_by_number(p_system_actor text, p_sender text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_national text;
    r record;
    v_patients integer := 0;
    v_changed integer := 0;
BEGIN
    IF auth.uid() IS NOT NULL OR p_system_actor IS DISTINCT FROM 'system:messaging_webhook'
       OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The sender in full E.164 (+91 and a 10-digit mobile): the route already refused a bare or foreign number.
    IF p_sender IS NULL OR p_sender !~ '^\+91[6-9][0-9]{9}$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_national := right(p_sender, 10);

    -- Every patient (any clinic) whose own or guardian number is the sender's and who was sent a WhatsApp message at that number.
    FOR r IN
        SELECT DISTINCT p.tenant_id, p.id
          FROM public.patients p
         WHERE (p.phone LIKE '%' || v_national OR p.guardian_phone LIKE '%' || v_national)
           AND (private.indian_mobile_national(p.phone) = v_national OR private.indian_mobile_national(p.guardian_phone) = v_national)
           AND EXISTS (SELECT 1 FROM public.communication_queue q
                        WHERE q.tenant_id = p.tenant_id AND q.patient_id = p.id AND q.channel = 'whatsapp'
                          AND q.external_message_id IS NOT NULL
                          AND q.recipient_phone LIKE '%' || v_national
                          AND private.indian_mobile_national(q.recipient_phone) = v_national)
         ORDER BY p.tenant_id, p.id
    LOOP
        v_patients := v_patients + 1;
        IF private.patient_reply_opt_out_apply(r.tenant_id, r.id) THEN
            v_changed := v_changed + 1;
        END IF;
    END LOOP;
    RETURN jsonb_build_object('applied', v_changed > 0, 'patients', v_patients, 'changed', v_changed);
END;
$$;
REVOKE ALL ON FUNCTION public.record_patient_reply_opt_out_by_number(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_patient_reply_opt_out_by_number(text, text) TO service_role;
COMMENT ON FUNCTION public.record_patient_reply_opt_out_by_number(text, text) IS
    'V2-12A 12A-06a (M-7): a "STOP" reply without replyMsgId (system:messaging_webhook, service role only), by the sender''s E.164 number: '
    'every patient in any clinic whose phone or guardian phone is that number and who was sent a WhatsApp message to it is opted out, with a '
    'withdrawn appointment_communications record (patient_reply) unless already withdrawn. Returns {applied, patients, changed}; no reply.';

-- L7: a member-created webhook secret has the generator's shape --------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.webhook_subscriptions_secret_last4()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- 12A-06a L7: features/webhooks/service.ts and webhook_secret_rotate generate whsec_ + 24 random bytes as hex; a member cannot
    -- choose a weaker secret of its own.
    IF auth.uid() IS NOT NULL AND current_user = 'authenticated'
       AND (NEW.signing_secret IS NULL OR NEW.signing_secret !~ '^whsec_[0-9a-f]{48}$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    NEW.secret_last4 := right(NEW.signing_secret, 4);
    RETURN NEW;
END;
$$;

-- L-5: ops.cleanup() (body of 000160) also clears an expired previous webhook secret -------------------------------------------------------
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
    'V2-04 04-06 (R-2, V2-03 R-27), V2-09e 09E-02, V2-12A 12A-02 + 12A-06a: deletes ops rows past their retention (jobs done/cancelled 7 d, dead 30 d; runner '
    'runs 14 d; inbound events 30 d; resolved alerts 180 d; heartbeats 90 d; quota snapshots and backup runs 400 d; '
    'error events 180 d; real-user timing rows rum_daily and rum_overflow 90 d; rate-limit buckets 1 d; idempotency keys 24 h), clears '
    'expired previous webhook signing secrets, and returns the counts. Keeps the newest heartbeat, snapshot, ok runner run and backup run '
    'per environment. pg_cron daily; postgres only.';

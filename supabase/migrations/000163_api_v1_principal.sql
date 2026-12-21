-- Migration: 000163_api_v1_principal.sql
-- V2-12A 12A-05 (P1-37, P2-09; ADR-011 amended; plan decisions D-9..D-13, D-16, C-2/C-3): the voice-bot API v1 runs without the
-- service role. Every endpoint is one anon-granted SECURITY DEFINER RPC taking the SHA-256 of the bearer key; authentication, scope,
-- access level, the clinic's API switch, rate limits, idempotency and the work run in one round trip.
--
-- 1. public.api_keys: scopes from the closed D-11 list (slots:read, appointments:read, appointments:write, patients:lookup,
--    webhooks:manage), each needing a creator permission (private.api_scope_permission); an appointments key never also holds
--    webhooks:manage; expires_at (default 365 days, at most 730), principal_membership_id (the creating membership), last4.
--    Existing keys (local/staging only, no consumers: PO-16) keep no scopes and stop working. private.api_keys_scope_guard replaced:
--    the creator, the principal membership and the scopes are forced/checked at INSERT, everything but revoked_at / last_used_at /
--    name is immutable afterwards.
-- 2. Removing a membership revokes the keys it created (memberships_revoke_api_keys); a suspended creator's keys are refused at use.
-- 3. public.tenant_api_settings (C-3): the clinic's API switch, off by default; public.api_v1_set_enabled (owner, full access only).
-- 4. private.api_principal(p_key_hash, p_scope): key match, not revoked/expired, principal membership active and still holding
--    clinic:manage, clinic access full, clinic switch on, rate limits api.key + api.tenant (12A-02), one atomic api_key_usage_daily
--    upsert, scope held. private.api_act_as / api_act_end: the write RPCs run the existing booking commands (register_and_book,
--    reschedule_visit, cancel_visit) as the key's principal (the creating member, for the transaction only), with
--    `clinicos.api_key_id` set so audit rows carry actor_type 'api_key' + the key id (trigger audit_logs_api_principal).
-- 5. RPCs (EXECUTE anon only): api_v1_slots, api_v1_appointments_list, api_v1_book, api_v1_reschedule, api_v1_cancel,
--    api_v1_patient_lookup. Every answer is jsonb {ok, data} or {ok:false, code}; writes are idempotent per (key, Idempotency-Key)
--    for 24 h (private.idempotency_*, D-13): the same key and body answer the stored response, another body IDEMPOTENCY_MISMATCH.
-- 6. Webhooks (D-16): signing_secret is no longer selectable or updatable by `authenticated` (column grants); secret_last4;
--    public.webhook_secret_rotate returns the new secret once and keeps the old one valid for 24 h (previous_signing_secret, read only
--    by the service-role claim, which now returns it for the dual signature header).
-- 7. 04 IND L1: the appointment.rescheduled event key also carries the visit's row_version, so A -> B -> A -> B emits every move.
-- Per-migration checklist: one new table (RLS on, SELECT clinic:manage), columns added to api_keys and webhook_subscriptions (expand;
-- backfilled), one function dropped and recreated with a wider result (webhook_delivery_claim, service_role only), new functions
-- with explicit grants. No destructive change to any row other than clearing the scopes of the pre-12A keys (D-11).

-- 1. API keys ------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.api_scope_permission(p_scope text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE p_scope
        WHEN 'slots:read' THEN 'appointments:view'
        WHEN 'appointments:read' THEN 'appointments:view'
        WHEN 'appointments:write' THEN 'appointments:edit'
        WHEN 'patients:lookup' THEN 'patients:view'
        WHEN 'webhooks:manage' THEN 'clinic:manage'
        ELSE NULL
    END
$$;
REVOKE ALL ON FUNCTION private.api_scope_permission(text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.api_scope_permission(text) IS
    'V2-12A 12A-05 (D-11): the closed API key scope list and the permission the creating member must hold for each; NULL = unknown scope.';

UPDATE public.api_keys SET scopes = '{}'::text[] WHERE scopes <> '{}'::text[];

ALTER TABLE public.api_keys DROP CONSTRAINT api_keys_scopes_known;
ALTER TABLE public.api_keys
    ADD CONSTRAINT api_keys_scopes_known CHECK (scopes <@ ARRAY['slots:read', 'appointments:read', 'appointments:write',
                                                              'patients:lookup', 'webhooks:manage']::text[]),
    ADD CONSTRAINT api_keys_appointments_key_only CHECK (
        NOT (scopes && ARRAY['slots:read', 'appointments:read', 'appointments:write', 'patients:lookup']::text[]
             AND 'webhooks:manage' = ANY (scopes))),
    ADD COLUMN expires_at timestamptz,
    ADD COLUMN principal_membership_id uuid REFERENCES public.memberships (id) ON DELETE SET NULL,
    ADD COLUMN last4 text CHECK (last4 IS NULL OR last4 ~ '^[0-9a-f]{4}$');

UPDATE public.api_keys k SET expires_at = k.created_at + INTERVAL '365 days' WHERE k.expires_at IS NULL;
UPDATE public.api_keys k
   SET principal_membership_id = m.id
  FROM public.memberships m
 WHERE m.tenant_id = k.tenant_id AND m.user_id = k.created_by AND k.principal_membership_id IS NULL;

ALTER TABLE public.api_keys
    ALTER COLUMN expires_at SET DEFAULT now() + INTERVAL '365 days',
    ALTER COLUMN expires_at SET NOT NULL,
    ADD CONSTRAINT api_keys_expiry_range CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '730 days');
CREATE INDEX idx_api_keys_principal_membership ON public.api_keys (principal_membership_id);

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
    -- The system path (migrations, service role without a session) and the definer revocation below run without a user.
    IF v_uid IS NULL THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.created_by IS DISTINCT FROM v_uid THEN
            RAISE EXCEPTION 'API_KEY_ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
        -- 12A-05 (D-11): the key belongs to the creating membership (forced, never caller input); it must be active.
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
        FOREACH v_scope IN ARRAY NEW.scopes LOOP
            -- private.api_scope_permission inlined: this trigger runs as the inserting member, who has no grant on private functions.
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
           -- The FK's ON DELETE SET NULL is the only change of the principal.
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

-- 2. Membership removal revokes the keys it created ---------------------------------------------------------------------------------------------
CREATE FUNCTION private.memberships_revoke_api_keys()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.api_keys k
       SET revoked_at = now(), updated_at = now()
     WHERE k.principal_membership_id = NEW.id AND k.revoked_at IS NULL;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.memberships_revoke_api_keys() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER memberships_revoke_api_keys
    AFTER UPDATE OF status ON public.memberships
    FOR EACH ROW
    WHEN (NEW.status = 'removed' AND OLD.status IS DISTINCT FROM 'removed')
    EXECUTE FUNCTION private.memberships_revoke_api_keys();

-- 3. The clinic's API switch (C-3) -------------------------------------------------------------------------------------------------------------
CREATE TABLE public.tenant_api_settings (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
    api_enabled boolean NOT NULL DEFAULT false,
    updated_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_tenant_api_settings_updated_by ON public.tenant_api_settings (updated_by);
ALTER TABLE public.tenant_api_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_api_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.tenant_api_settings TO authenticated;
GRANT ALL ON public.tenant_api_settings TO service_role;
CREATE POLICY tenant_api_settings_select ON public.tenant_api_settings
    FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.tenant_ids_with('clinic:manage')));
COMMENT ON TABLE public.tenant_api_settings IS
    'V2-12A 12A-05 (C-3): the clinic''s API v1 switch (off by default, and off when no row exists). Written only by public.api_v1_set_enabled.';

CREATE FUNCTION public.api_v1_set_enabled(p_tenant_id uuid, p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The active, full clinic only (C-3: full-access clinics), and its owner only.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.memberships m
                    WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active' AND m.role = 'owner') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_enabled IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.tenant_api_settings AS s (tenant_id, api_enabled, updated_by, updated_at)
    VALUES (p_tenant_id, p_enabled, v_uid, now())
    ON CONFLICT (tenant_id) DO UPDATE SET api_enabled = EXCLUDED.api_enabled, updated_by = EXCLUDED.updated_by, updated_at = now();

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, 'owner', 'user', CASE WHEN p_enabled THEN 'api.enable' ELSE 'api.disable' END, 'tenant', p_tenant_id, NULL);
    RETURN p_enabled;
END;
$$;
REVOKE ALL ON FUNCTION public.api_v1_set_enabled(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.api_v1_set_enabled(uuid, boolean) TO authenticated;
COMMENT ON FUNCTION public.api_v1_set_enabled(uuid, boolean) IS
    'V2-12A 12A-05 (C-3): the owner of the active, full clinic turns the clinic''s API v1 on or off (audited api.enable / api.disable).';

-- 4. The API principal ----------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.api_principal(p_key_hash text, p_scope text,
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
    IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' OR private.api_scope_permission(p_scope) IS NULL THEN
        o_code := 'INVALID_KEY';
        RETURN;
    END IF;

    -- Hash match, not revoked or expired, the principal membership active in the key's clinic, the creator still a manager.
    SELECT k.id, k.tenant_id, k.created_by, k.scopes, m.role AS member_role
      INTO v_key
      FROM public.api_keys k
      JOIN public.memberships m ON m.id = k.principal_membership_id
     WHERE k.key_hash = p_key_hash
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

    -- The clinic: access level full (SUB-02) and its API switch on (C-3).
    IF billing_internal.tenant_access_level(v_key.tenant_id, now()) IS DISTINCT FROM 'full'
       OR NOT coalesce((SELECT s.api_enabled FROM public.tenant_api_settings s WHERE s.tenant_id = v_key.tenant_id), false) THEN
        o_code := 'CLINIC_LOCKED';
    END IF;

    -- Rate limits (D-14): the key, then the clinic (a request the key's own bucket refuses does not spend the clinic's).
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

    -- Usage: one atomic upsert per authenticated request, on the clinic's date (V2-03 03-05 rule).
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
REVOKE ALL ON FUNCTION private.api_principal(text, text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.api_principal(text, text) IS
    'V2-12A 12A-05 (D-10, D-11): the API key of a request, by SHA-256 hex: o_code NULL (allowed) or INVALID_KEY / CLINIC_LOCKED / '
    'RATE_LIMITED / SCOPE_DENIED; counts the request in api_key_usage_daily. Called only by the definer api_v1_* functions.';

-- A refusal after the principal was allowed still counts as an error of the key's day.
CREATE FUNCTION private.api_usage_error(p_tenant_id uuid, p_key_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE public.api_key_usage_daily u
       SET error_count = u.error_count + 1
     WHERE u.api_key_id = p_key_id AND u.tenant_id = p_tenant_id
       AND u.date = (SELECT (now() AT TIME ZONE t.timezone)::date FROM public.tenants t WHERE t.id = p_tenant_id);
$$;
REVOKE ALL ON FUNCTION private.api_usage_error(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The fixed API answer codes and their HTTP status (lib/api/with-api.ts mirrors this list).
CREATE FUNCTION private.api_v1_status(p_code text)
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
REVOKE ALL ON FUNCTION private.api_v1_status(text) FROM PUBLIC, anon, authenticated, service_role;

-- A command refusal (the SQLERRM of the booking commands) as an API code; NULL = not a refusal (the caller re-raises: 500).
CREATE FUNCTION private.api_v1_refusal(p_message text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_message = 'SLOT_TAKEN' THEN 'SLOT_TAKEN'
        WHEN p_message IN ('SLOT_OFF_DUTY', 'SLOT_BLOCKED', 'SLOT_IN_PAST') THEN 'SLOT_UNAVAILABLE'
        WHEN p_message = 'ROW_CHANGED' THEN 'ROW_CHANGED'
        WHEN p_message IN ('VISIT_NOT_FOUND', 'PATIENT_NOT_FOUND', 'DOCTOR_NOT_FOUND', 'NOT_FOUND', 'SUBJECT_MISMATCH') THEN 'NOT_FOUND'
        WHEN p_message = 'INPUT_INVALID' THEN 'VALIDATION_FAILED'
        WHEN p_message IN ('VISIT_NOT_RESCHEDULABLE', 'VISIT_NOT_CANCELLABLE') THEN 'INVALID_STATE'
        WHEN p_message = 'IDEMPOTENCY_MISMATCH' THEN 'IDEMPOTENCY_MISMATCH'
        WHEN p_message = 'FORBIDDEN' THEN 'SCOPE_DENIED'
        ELSE NULL
    END
$$;
REVOKE ALL ON FUNCTION private.api_v1_refusal(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.api_v1_answer(p_code text, p_data jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN p_code IS NULL THEN jsonb_build_object('ok', true, 'data', coalesce(p_data, '{}'::jsonb))
                ELSE jsonb_build_object('ok', false, 'code', p_code) END
$$;
REVOKE ALL ON FUNCTION private.api_v1_answer(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.api_v1_iso(p_at timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
$$;
REVOKE ALL ON FUNCTION private.api_v1_iso(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- The write RPCs run the existing staff commands as the key's principal for the rest of the transaction: the claims carry the creating
-- member, the active-clinic header the key's clinic, and clinicos.api_key_id the key (read by the audit trigger below). The previous
-- values are returned and put back by api_act_end.
CREATE FUNCTION private.api_act_as(p_tenant_id uuid, p_user_id uuid, p_key_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_saved jsonb := jsonb_build_object(
        'sub', coalesce(current_setting('request.jwt.claim.sub', true), ''),
        'claims', coalesce(current_setting('request.jwt.claims', true), ''),
        'headers', coalesce(current_setting('request.headers', true), ''),
        'key', coalesce(current_setting('clinicos.api_key_id', true), ''));
BEGIN
    IF p_tenant_id IS NULL OR p_user_id IS NULL OR p_key_id IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM set_config('request.jwt.claim.sub', p_user_id::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.headers', jsonb_build_object('x-clinicos-tenant', p_tenant_id)::text, true);
    PERFORM set_config('clinicos.api_key_id', p_key_id::text, true);
    RETURN v_saved;
END;
$$;
REVOKE ALL ON FUNCTION private.api_act_as(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.api_act_end(p_saved jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM set_config('request.jwt.claim.sub', coalesce(p_saved ->> 'sub', ''), true);
    PERFORM set_config('request.jwt.claims', coalesce(p_saved ->> 'claims', ''), true);
    PERFORM set_config('request.headers', coalesce(p_saved ->> 'headers', ''), true);
    PERFORM set_config('clinicos.api_key_id', coalesce(p_saved ->> 'key', ''), true);
END;
$$;
REVOKE ALL ON FUNCTION private.api_act_end(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Audit rows written while a key acts carry actor_type 'api_key' and the key id. Only a definer path can be here (the actor guard owns
-- inserts by an API role), and the key must be the acting member's key of the row's clinic.
CREATE FUNCTION private.audit_logs_api_principal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_key text := NULLIF(current_setting('clinicos.api_key_id', true), '');
BEGIN
    IF v_key IS NULL OR current_user IN ('authenticated', 'anon') THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.api_keys k
                    WHERE k.id = v_key::uuid AND k.tenant_id = NEW.tenant_id AND k.created_by IS NOT DISTINCT FROM NEW.actor_id) THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    NEW.actor_type := 'api_key';
    NEW.api_key_id := v_key::uuid;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.audit_logs_api_principal() FROM PUBLIC, anon, authenticated, service_role;
-- Named after audit_logs_actor_guard so it runs second (BEFORE triggers fire in name order).
CREATE TRIGGER audit_logs_api_principal
    BEFORE INSERT ON public.audit_logs
    FOR EACH ROW EXECUTE FUNCTION private.audit_logs_api_principal();

-- 5. The API v1 RPCs ------------------------------------------------------------------------------------------------------------------------------
-- Slots (scope slots:read): free slots of one doctor or of every clinician, 1 to 14 clinic days. 08 R-9: a doctor whose schedule is
-- NULL has no slots on the API (the staff screens read NULL as the default hours; the voice bot must never offer unconfirmed hours).
CREATE FUNCTION public.api_v1_slots(p_key_hash text, p_doctor_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_p record;
    v_to date := coalesce(p_to, p_from);
    v_doctors jsonb;
    v_slots jsonb;
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'slots:read');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    IF p_from IS NULL OR v_to < p_from OR v_to - p_from > 13 THEN
        PERFORM private.api_usage_error(v_p.o_tenant_id, v_p.o_key_id);
        RETURN private.api_v1_answer('VALIDATION_FAILED');
    END IF;
    IF p_doctor_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_p.o_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
           AND authz.role_has_permission(m.role, 'consultations:edit')) THEN
        PERFORM private.api_usage_error(v_p.o_tenant_id, v_p.o_key_id);
        RETURN private.api_v1_answer('NOT_FOUND');
    END IF;

    WITH doctors AS (
        SELECT m.user_id, private.doctor_display_name(m.tenant_id, m.user_id) AS display_name
          FROM public.memberships m
         WHERE m.tenant_id = v_p.o_tenant_id AND m.status = 'active'
           AND authz.role_has_permission(m.role, 'consultations:edit')
           AND (p_doctor_id IS NULL OR m.user_id = p_doctor_id)
    ),
    slots AS (
        SELECT d.user_id, s.slot_start, s.slot_end
          FROM doctors d
          JOIN public.memberships m ON m.tenant_id = v_p.o_tenant_id AND m.user_id = d.user_id
         CROSS JOIN generate_series(p_from::timestamp, v_to::timestamp, INTERVAL '1 day') AS g(day)
         CROSS JOIN LATERAL private.available_slots_core(v_p.o_tenant_id, d.user_id, g.day::date) s
         WHERE m.availability_schedule IS NOT NULL
    )
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('doctor_id', d.user_id, 'display_name', d.display_name)
                                      ORDER BY d.display_name, d.user_id), '[]'::jsonb) FROM doctors d),
           (SELECT coalesce(jsonb_agg(jsonb_build_object('doctor_id', s.user_id, 'start_at', private.api_v1_iso(s.slot_start),
                                                         'end_at', private.api_v1_iso(s.slot_end))
                                      ORDER BY s.slot_start, s.user_id), '[]'::jsonb) FROM slots s)
      INTO v_doctors, v_slots;
    RETURN private.api_v1_answer(NULL, jsonb_build_object('doctors', v_doctors, 'slots', v_slots));
END;
$$;

-- Appointments (scope appointments:read): the clinic's scheduled visits on 1 to 31 clinic days, optionally of one patient or doctor.
-- No reason, note or clinical field.
CREATE FUNCTION public.api_v1_appointments_list(p_key_hash text, p_from date, p_to date, p_patient_id uuid DEFAULT NULL,
                                                p_doctor_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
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
               AND (p_doctor_id IS NULL OR v.doctor_id = p_doctor_id)
             ORDER BY v.scheduled_at, v.id
             LIMIT 500) v;
    RETURN private.api_v1_answer(NULL, jsonb_build_object('appointments', v_rows));
END;
$$;

-- The shared tail of the three writes: store the answer under the Idempotency-Key, count an error, return it.
CREATE FUNCTION private.api_v1_finish(p_tenant_id uuid, p_key_id uuid, p_idem text, p_code text, p_data jsonb, p_success_status integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_answer jsonb := private.api_v1_answer(p_code, p_data);
BEGIN
    PERFORM private.idempotency_complete('api_key:' || p_key_id::text, p_idem,
                                         CASE WHEN p_code IS NULL THEN p_success_status ELSE private.api_v1_status(p_code) END, v_answer);
    IF p_code IS NOT NULL THEN
        PERFORM private.api_usage_error(p_tenant_id, p_key_id);
    END IF;
    RETURN v_answer;
END;
$$;
REVOKE ALL ON FUNCTION private.api_v1_finish(uuid, uuid, text, text, jsonb, integer) FROM PUBLIC, anon, authenticated, service_role;

-- Claim the Idempotency-Key (D-13): NULL = fresh, else the answer to return (the stored one, or IDEMPOTENCY_MISMATCH / VALIDATION_FAILED).
CREATE FUNCTION private.api_v1_claim(p_tenant_id uuid, p_key_id uuid, p_idem text, p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_stored jsonb;
BEGIN
    IF p_idem IS NULL OR length(p_idem) NOT BETWEEN 1 AND 255 OR p_idem !~ '^[\x21-\x7e]+$' THEN
        PERFORM private.api_usage_error(p_tenant_id, p_key_id);
        RETURN private.api_v1_answer('VALIDATION_FAILED');
    END IF;
    BEGIN
        v_stored := private.idempotency_claim('api_key:' || p_key_id::text, p_idem,
                                              encode(extensions.digest(p_request::text, 'sha256'), 'hex'));
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM = 'IDEMPOTENCY_MISMATCH' THEN
            PERFORM private.api_usage_error(p_tenant_id, p_key_id);
            RETURN private.api_v1_answer('IDEMPOTENCY_MISMATCH');
        END IF;
        RAISE;
    END;
    IF v_stored IS NULL THEN
        RETURN NULL;
    END IF;
    RETURN (v_stored -> 'response') || jsonb_build_object('replayed', true);
END;
$$;
REVOKE ALL ON FUNCTION private.api_v1_claim(uuid, uuid, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Book (scope appointments:write): an existing patient of the clinic, or a new one (name, mobile, optional date of birth and sex only),
-- into a free slot of an active clinician. No overbooking and no override from the API.
CREATE FUNCTION public.api_v1_book(p_key_hash text, p_idempotency_key text, p_doctor_id uuid, p_scheduled_at timestamptz,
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

-- An appointment of the key's clinic (a scheduled visit); another clinic's id and a walk-in read as NOT_FOUND.
CREATE FUNCTION private.api_v1_appointment_exists(p_tenant_id uuid, p_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (SELECT 1 FROM public.visits v WHERE v.id = p_id AND v.tenant_id = p_tenant_id AND v.origin_type = 'scheduled')
$$;
REVOKE ALL ON FUNCTION private.api_v1_appointment_exists(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.api_v1_appointment_data(p_tenant_id uuid, p_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT jsonb_build_object('id', v.id, 'patient_id', v.patient_id, 'doctor_id', v.doctor_id,
                              'scheduled_at', private.api_v1_iso(v.scheduled_at), 'duration_minutes', v.estimated_duration_minutes,
                              'status', v.status, 'version', v.row_version)
      FROM public.visits v WHERE v.id = p_id AND v.tenant_id = p_tenant_id
$$;
REVOKE ALL ON FUNCTION private.api_v1_appointment_data(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Reschedule (scope appointments:write): to a free slot of the same doctor; the caller's version must be the current one (ROW_CHANGED).
-- The patient's message goes through the staff command's own step.
CREATE FUNCTION public.api_v1_reschedule(p_key_hash text, p_idempotency_key text, p_appointment_id uuid, p_scheduled_at timestamptz,
                                         p_expected_version bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_p record;
    v_answer jsonb;
    v_saved jsonb;
    v_code text;
    v_data jsonb;
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'appointments:write');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    v_answer := private.api_v1_claim(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, jsonb_build_object(
        'op', 'reschedule', 'id', p_appointment_id, 'at', extract(epoch FROM p_scheduled_at)::text, 'version', p_expected_version));
    IF v_answer IS NOT NULL THEN
        RETURN v_answer;
    END IF;

    IF p_appointment_id IS NULL OR p_scheduled_at IS NULL OR p_expected_version IS NULL THEN
        v_code := 'VALIDATION_FAILED';
    ELSIF NOT private.api_v1_appointment_exists(v_p.o_tenant_id, p_appointment_id) THEN
        v_code := 'NOT_FOUND';
    END IF;
    IF v_code IS NULL THEN
        BEGIN
            v_saved := private.api_act_as(v_p.o_tenant_id, v_p.o_user_id, v_p.o_key_id);
            PERFORM public.reschedule_visit(v_p.o_tenant_id, p_appointment_id, p_scheduled_at, gen_random_uuid(), NULL, NULL,
                                            false, false, false, true, p_expected_version);
            PERFORM private.api_act_end(v_saved);
            v_data := private.api_v1_appointment_data(v_p.o_tenant_id, p_appointment_id);
        EXCEPTION WHEN OTHERS THEN
            v_code := private.api_v1_refusal(SQLERRM);
            IF v_code IS NULL THEN
                RAISE;
            END IF;
        END;
    END IF;
    RETURN private.api_v1_finish(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, v_code, v_data, 200);
END;
$$;

-- Cancel (scope appointments:write): reason patient_request (default) or other; the waitlist promotion and the patient's message run
-- as for a staff cancel.
CREATE FUNCTION public.api_v1_cancel(p_key_hash text, p_idempotency_key text, p_appointment_id uuid, p_expected_version bigint,
                                     p_reason text DEFAULT 'patient_request')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_p record;
    v_answer jsonb;
    v_saved jsonb;
    v_code text;
    v_data jsonb;
    v_reason text := coalesce(p_reason, 'patient_request');
BEGIN
    SELECT * INTO v_p FROM private.api_principal(p_key_hash, 'appointments:write');
    IF v_p.o_code IS NOT NULL THEN
        RETURN private.api_v1_answer(v_p.o_code);
    END IF;
    v_answer := private.api_v1_claim(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, jsonb_build_object(
        'op', 'cancel', 'id', p_appointment_id, 'version', p_expected_version, 'reason', v_reason));
    IF v_answer IS NOT NULL THEN
        RETURN v_answer;
    END IF;

    IF p_appointment_id IS NULL OR p_expected_version IS NULL OR v_reason NOT IN ('patient_request', 'other') THEN
        v_code := 'VALIDATION_FAILED';
    ELSIF NOT private.api_v1_appointment_exists(v_p.o_tenant_id, p_appointment_id) THEN
        v_code := 'NOT_FOUND';
    END IF;
    IF v_code IS NULL THEN
        BEGIN
            v_saved := private.api_act_as(v_p.o_tenant_id, v_p.o_user_id, v_p.o_key_id);
            PERFORM public.cancel_visit(v_p.o_tenant_id, p_appointment_id, v_reason, gen_random_uuid(), NULL, true, true,
                                        p_expected_version);
            PERFORM private.api_act_end(v_saved);
            v_data := private.api_v1_appointment_data(v_p.o_tenant_id, p_appointment_id);
        EXCEPTION WHEN OTHERS THEN
            v_code := private.api_v1_refusal(SQLERRM);
            IF v_code IS NULL THEN
                RAISE;
            END IF;
        END;
    END IF;
    RETURN private.api_v1_finish(v_p.o_tenant_id, v_p.o_key_id, p_idempotency_key, v_code, v_data, 200);
END;
$$;

-- Patient lookup (scope patients:lookup, D-12): patients of the clinic with this Indian mobile number: id, first name, last initial and
-- year of birth only. Never the full name, the number, an address or any clinical field.
CREATE FUNCTION public.api_v1_patient_lookup(p_key_hash text, p_mobile text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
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
               AND p.phone LIKE '%' || v_national
               AND private.indian_mobile_national(p.phone) = v_national
             ORDER BY p.created_at, p.id
             LIMIT 10) x;
    RETURN private.api_v1_answer(NULL, jsonb_build_object('patients', v_rows));
END;
$$;

DO $$
DECLARE
    v_fn text;
BEGIN
    FOREACH v_fn IN ARRAY ARRAY[
        'public.api_v1_slots(text, uuid, date, date)',
        'public.api_v1_appointments_list(text, date, date, uuid, uuid)',
        'public.api_v1_book(text, text, uuid, timestamptz, integer, uuid, jsonb)',
        'public.api_v1_reschedule(text, text, uuid, timestamptz, bigint)',
        'public.api_v1_cancel(text, text, uuid, bigint, text)',
        'public.api_v1_patient_lookup(text, text)'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_fn);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon', v_fn);
    END LOOP;
END;
$$;
COMMENT ON FUNCTION public.api_v1_slots(text, uuid, date, date) IS
    'V2-12A 12A-05 (D-9, D-10): GET /api/v1/slots. Anon only; the key hash is the credential (private.api_principal, scope slots:read).';
COMMENT ON FUNCTION public.api_v1_appointments_list(text, date, date, uuid, uuid) IS
    'V2-12A 12A-05: GET /api/v1/appointments (scope appointments:read): id, patient, doctor, time, duration, status, version only.';
COMMENT ON FUNCTION public.api_v1_book(text, text, uuid, timestamptz, integer, uuid, jsonb) IS
    'V2-12A 12A-05: POST /api/v1/appointments (scope appointments:write): public.register_and_book as the key''s principal; Idempotency-Key 24 h.';
COMMENT ON FUNCTION public.api_v1_reschedule(text, text, uuid, timestamptz, bigint) IS
    'V2-12A 12A-05: PATCH /api/v1/appointments/{id} (scope appointments:write): public.reschedule_visit with the expected version.';
COMMENT ON FUNCTION public.api_v1_cancel(text, text, uuid, bigint, text) IS
    'V2-12A 12A-05: PATCH /api/v1/appointments/{id} with status cancelled (scope appointments:write): public.cancel_visit with the expected version.';
COMMENT ON FUNCTION public.api_v1_patient_lookup(text, text) IS
    'V2-12A 12A-05 (D-12): POST /api/v1/patients/lookup (scope patients:lookup): id, first name, last initial, year of birth.';

-- 6. Webhook secrets (D-16, P2-09) ---------------------------------------------------------------------------------------------------------------
ALTER TABLE public.webhook_subscriptions
    ADD COLUMN secret_last4 text,
    ADD COLUMN previous_signing_secret text,
    ADD COLUMN previous_secret_expires_at timestamptz,
    ADD CONSTRAINT webhook_subscriptions_previous_secret_pair CHECK ((previous_signing_secret IS NULL) = (previous_secret_expires_at IS NULL));
UPDATE public.webhook_subscriptions s SET secret_last4 = right(s.signing_secret, 4) WHERE s.secret_last4 IS NULL;

CREATE FUNCTION private.webhook_subscriptions_secret_last4()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    NEW.secret_last4 := right(NEW.signing_secret, 4);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.webhook_subscriptions_secret_last4() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER webhook_subscriptions_secret_last4
    BEFORE INSERT OR UPDATE OF signing_secret ON public.webhook_subscriptions
    FOR EACH ROW EXECUTE FUNCTION private.webhook_subscriptions_secret_last4();

-- The secret columns are not readable or writable by a signed-in member after the INSERT that creates the row.
REVOKE SELECT, INSERT, UPDATE ON public.webhook_subscriptions FROM authenticated;
GRANT SELECT (id, tenant_id, endpoint_url, event_types, is_active, created_by, created_at, updated_at, secret_last4,
              previous_secret_expires_at) ON public.webhook_subscriptions TO authenticated;
GRANT INSERT (id, tenant_id, endpoint_url, event_types, signing_secret, is_active, created_by, created_at, updated_at)
    ON public.webhook_subscriptions TO authenticated;
GRANT UPDATE (endpoint_url, event_types, is_active, updated_at) ON public.webhook_subscriptions TO authenticated;

CREATE FUNCTION public.webhook_secret_rotate(p_tenant_id uuid, p_subscription_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_secret text := 'whsec_' || encode(extensions.gen_random_bytes(24), 'hex');
    v_until timestamptz := now() + INTERVAL '24 hours';
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'clinic:manage') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- The current secret stays valid for 24 h as the previous one (a second rotation inside the window replaces it).
    UPDATE public.webhook_subscriptions s
       SET previous_signing_secret = s.signing_secret,
           previous_secret_expires_at = v_until,
           signing_secret = v_secret,
           updated_at = now()
     WHERE s.id = p_subscription_id AND s.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'user', 'webhook.rotate_secret', 'webhook', p_subscription_id, NULL);

    RETURN jsonb_build_object('secret', v_secret, 'last4', right(v_secret, 4), 'previous_valid_until', private.api_v1_iso(v_until));
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_secret_rotate(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.webhook_secret_rotate(uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.webhook_secret_rotate(uuid, uuid) IS
    'V2-12A 12A-05 (D-16): a new signing secret for one webhook of the active clinic (clinic:manage), returned once; the old one stays '
    'valid for 24 h (deliveries carry both signatures). Audited webhook.rotate_secret (no secret in metadata).';

-- The delivery claim also returns the previous secret while it is valid (dual signature header).
DROP FUNCTION public.webhook_delivery_claim(uuid);
CREATE FUNCTION public.webhook_delivery_claim(p_id uuid)
RETURNS TABLE(id uuid, tenant_id uuid, subscription_id uuid, event_type text, payload text, retry_count integer, max_retries integer,
              subscription_tenant_id uuid, endpoint_url text, signing_secret text, is_active boolean, previous_signing_secret text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH claimed AS (
        UPDATE public.webhook_delivery_queue q
           SET status = 'processing', updated_at = now()
         WHERE q.id = p_id
           AND (q.status = 'pending' OR (q.status = 'failed' AND q.last_error = 'outcome_unknown'))
           AND q.next_retry_at <= now()
        RETURNING q.id, q.tenant_id, q.subscription_id, q.event_type, q.payload, q.retry_count, q.max_retries
    )
    SELECT c.id, c.tenant_id, c.subscription_id, c.event_type, c.payload, c.retry_count, c.max_retries,
           s.tenant_id, s.endpoint_url, s.signing_secret, s.is_active,
           CASE WHEN s.previous_secret_expires_at > now() THEN s.previous_signing_secret END
      FROM claimed c
      LEFT JOIN public.webhook_subscriptions s ON s.id = c.subscription_id;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_delivery_claim(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.webhook_delivery_claim(uuid) TO service_role;

-- 7. 04 IND L1: every reschedule is its own event (the key carries the row version, so a move back to an earlier time is not suppressed).
CREATE OR REPLACE FUNCTION private.webhook_event_subject(p_event_type text, p_subject_id uuid, OUT o_tenant uuid, OUT o_data jsonb,
                                                        OUT o_event_key text, OUT o_state_ok boolean)
RETURNS record
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET "TimeZone" = 'UTC'
AS $$
BEGIN
    IF p_subject_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    CASE p_event_type
    WHEN 'appointment.rescheduled' THEN
        SELECT v.tenant_id,
               jsonb_build_object('appointment_id', v.id, 'scheduled_at', v.scheduled_at),
               'appointment.rescheduled:' || v.id::text || ':' || coalesce(to_jsonb(v.scheduled_at) #>> '{}', '')
                   || ':v' || v.row_version::text,
               v.scheduled_at IS NOT NULL
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.visits v WHERE v.id = p_subject_id;
    WHEN 'appointment.cancelled' THEN
        SELECT v.tenant_id,
               jsonb_build_object(
                   'appointment_id', v.id,
                   'reason', coalesce(NULLIF(v.metadata ->> 'cancellation_reason', ''), 'clinic_cancelled')
               ),
               'appointment.cancelled:' || v.id::text,
               v.status = 'cancelled'
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.visits v WHERE v.id = p_subject_id;
    WHEN 'visit.completed' THEN
        SELECT v.tenant_id,
               jsonb_build_object(
                   'visit_id', v.id,
                   'patient_id', v.patient_id,
                   'doctor_id', v.doctor_id,
                   'completed_at', private.webhook_iso(coalesce(v.signed_at, v.updated_at))
               ),
               'visit.completed:' || v.id::text,
               v.status = 'completed'
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.visits v WHERE v.id = p_subject_id;
    WHEN 'prescription.issued' THEN
        SELECT p.tenant_id,
               jsonb_build_object('prescription_id', p.id, 'patient_id', p.patient_id, 'visit_id', p.visit_id, 'version', p.version),
               'prescription.issued:' || p.id::text || ':'
                   || CASE WHEN p.signed_at IS NOT NULL THEN 'signed' ELSE 'created' END
                   || CASE WHEN p.version > 1 THEN ':v' || p.version::text ELSE '' END,
               p.status = 'active'
                   AND (p.signed_at IS NOT NULL
                        OR EXISTS (SELECT 1 FROM public.prescription_items i WHERE i.prescription_id = p.id))
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.prescriptions p WHERE p.id = p_subject_id;
    WHEN 'lab_result.ready' THEN
        SELECT d.tenant_id,
               jsonb_build_object('document_id', d.id, 'patient_id', d.patient_id, 'title', d.title),
               'lab_result.ready:' || d.id::text,
               EXISTS (SELECT 1 FROM public.patients pt WHERE pt.id = d.patient_id AND pt.tenant_id = d.tenant_id)
                   AND (d.visit_id IS NULL OR EXISTS (
                        SELECT 1 FROM public.visits v
                         WHERE v.id = d.visit_id AND v.tenant_id = d.tenant_id AND v.patient_id = d.patient_id
                   ))
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.patient_documents d WHERE d.id = p_subject_id;
    WHEN 'ping' THEN
        SELECT s.tenant_id,
               jsonb_build_object(
                   'type', 'test_ping',
                   'message', 'Webhook verification ping from ClinicQ Developer Settings',
                   'timestamp', private.webhook_iso(now())
               ),
               'ping:' || gen_random_uuid()::text,
               true
          INTO o_tenant, o_data, o_event_key, o_state_ok
          FROM public.webhook_subscriptions s WHERE s.id = p_subject_id;
    ELSE
        RAISE EXCEPTION 'EVENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END CASE;
END;
$$;

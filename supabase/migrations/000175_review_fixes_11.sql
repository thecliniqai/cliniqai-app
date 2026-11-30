-- Migration: 000175_review_fixes_11.sql
-- V2-11 plan 11-07 (review fixes, 11-REVIEW.md triage; 11-NOTES "## 11-07"). Every replaced body is CREATE OR REPLACE from the
-- latest one (pg_get_functiondef on a fresh reset at 000174) with the same signature, volatility, definer flag and ACL.
--
-- 1. HIGH-1 / HIGH-2 / L-2 (D-11 in the database): `private.recent_auth_ok(level)` reads the JWT the database sees
--    (`auth.jwt()` amr and aal) and the caller's verified TOTP factors (`auth.mfa_factors`), with the rule of
--    `lib/auth/recent-auth-rules.ts`: a user with a verified TOTP factor needs aal2 and a `totp` amr at most 600 s old, and
--    the factor counts only when the session also holds a `password` amr no older than 600 s before the factor's enrolment
--    (any later password sign-in satisfies it; GoTrue moves `updated_at` on every challenge, so `created_at` is the
--    enrolment time; 11-07b: no 24-hour escape, so an attacker who enrols a factor on an unattended session without the
--    password never gets anything from it); a user without a factor needs a `password` amr at most 600 s old;
--    `most-sensitive` also needs the session live (`session_is_live`).
--    `private.assert_recent_auth(level)` raises RECENT_AUTH_REQUIRED (P0001). Called by `transfer_ownership`
--    (most-sensitive), `change_member_role` (an owner/admin grant or a change to an owner/admin row), `remove_member`
--    (an owner/admin target), `api_v1_set_enabled`, `webhook_secret_rotate`, `set_ai_opt_in`, and the two new definer
--    commands `api_key_create` / `webhook_subscription_create`; `authenticated` loses INSERT on `api_keys` and
--    `webhook_subscriptions` (and UPDATE of a webhook's endpoint and events, which no app path writes), so the direct
--    PostgREST path is closed. `public.my_totp_factor()` answers the app gate (enrolled, enrolled_at) in one call.
-- 2. MEDIUM-1: two limiter policies for re-authentication (`auth.reauth.user`, `auth.reauth.session`); the new `session`
--    scope keys a bucket by the JWT's session id (derived by the database, never caller input).
-- 3. MEDIUM-3: `log_auth_event` reads a maintained row counter (`ops.auth_events_count`, statement triggers) instead of
--    counting up to 200,000 rows, takes one hit of the internal per-user policy `auth.event.user` (10 a minute; past it
--    nothing is written), and marks its rows `source = 'app'` (the path a signed-in client can reach).
-- 4. I L-5: `private.cv_tenants_update` raises the settings version when `referral_directory_listed` changes.
-- 5. FF-17 (contract): `public.view_patient_record` has no caller since 11-06 (FF-6; grep of app, features, lib, tests,
--    supabase/tests): dropped.
-- 6. 11-07b (re-check of the review Highs; 11-NOTES "## 11-07b"): recent authentication also in `invite_staff` and
--    `resend_invitation` for an owner/admin invitation (consuming it grants the role), in `suspend_member` /
--    `reactivate_member` for an owner/admin target, and on re-enabling a webhook (`is_active` false -> true by a signed-in
--    member, BEFORE UPDATE trigger; disabling stays free).

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Recent authentication in the database
-- ---------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION private.recent_auth_ok(p_level text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_claims jsonb := coalesce(auth.jwt(), '{}'::jsonb);
    v_now bigint := floor(extract(epoch FROM now()))::bigint;
    v_factor_at timestamptz;
    v_password numeric;
    v_totp numeric;
BEGIN
    IF v_uid IS NULL OR p_level IS NULL OR p_level NOT IN ('sensitive', 'most-sensitive') THEN
        RETURN false;
    END IF;
    IF p_level = 'most-sensitive' AND NOT public.session_is_live() THEN
        RETURN false;
    END IF;

    SELECT max(f.created_at) INTO v_factor_at
      FROM auth.mfa_factors f
     WHERE f.user_id = v_uid AND f.factor_type = 'totp' AND f.status = 'verified';

    IF jsonb_typeof(v_claims -> 'amr') = 'array' THEN
        SELECT max((e ->> 'timestamp')::numeric) FILTER (WHERE e ->> 'method' = 'password'),
               max((e ->> 'timestamp')::numeric) FILTER (WHERE e ->> 'method' IN ('totp', 'mfa/totp'))
          INTO v_password, v_totp
          FROM jsonb_array_elements(v_claims -> 'amr') e
         WHERE jsonb_typeof(e) = 'object' AND jsonb_typeof(e -> 'timestamp') = 'number' AND jsonb_typeof(e -> 'method') = 'string';
    END IF;

    IF v_factor_at IS NOT NULL THEN
        RETURN coalesce(v_claims ->> 'aal', '') = 'aal2'
           AND v_totp IS NOT NULL AND v_now - v_totp BETWEEN -30 AND 600
           AND v_password IS NOT NULL AND v_password >= floor(extract(epoch FROM v_factor_at)) - 600;
    END IF;
    RETURN v_password IS NOT NULL AND v_now - v_password BETWEEN -30 AND 600;
END;
$$;

COMMENT ON FUNCTION private.recent_auth_ok(text) IS
    'V2-11 11-07 (D-11, review HIGH-1/HIGH-2): the recent-auth rule of lib/auth/recent-auth-rules.ts on the JWT the database sees (amr, aal) and the caller''s verified TOTP factors; most-sensitive also needs session_is_live(). Called from definer commands only.';

CREATE FUNCTION private.assert_recent_auth(p_level text)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
    IF NOT private.recent_auth_ok(p_level) THEN
        RAISE EXCEPTION 'RECENT_AUTH_REQUIRED' USING ERRCODE = 'P0001';
    END IF;
END;
$$;

COMMENT ON FUNCTION private.assert_recent_auth(text) IS
    'V2-11 11-07 (D-11): raises RECENT_AUTH_REQUIRED (P0001) unless private.recent_auth_ok(p_level).';

REVOKE ALL ON FUNCTION private.recent_auth_ok(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.assert_recent_auth(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.my_totp_factor()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT jsonb_build_object('enrolled', count(*) > 0, 'enrolled_at', max(f.created_at))
      FROM auth.mfa_factors f
     WHERE f.user_id = auth.uid() AND f.factor_type = 'totp' AND f.status = 'verified';
$$;

COMMENT ON FUNCTION public.my_totp_factor() IS
    'V2-11 11-07 (D-11, review HIGH-2): whether the caller has a verified TOTP factor and the newest one''s enrolment time (requireRecentAuth). The caller''s own rows only.';

REVOKE ALL ON FUNCTION public.my_totp_factor() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_totp_factor() TO authenticated;

-- transfer_ownership (000173): most-sensitive, after the owner and input checks, before the command claim.
CREATE OR REPLACE FUNCTION public.transfer_ownership(p_tenant_id uuid, p_membership_id uuid, p_step_down boolean, p_client_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_caller public.memberships;
    v_replay jsonb;
    v_target public.memberships;
    v_owners integer;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_caller
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND OR v_caller.role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    IF p_membership_id IS NULL OR p_step_down IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- V2-11 11-07 (D-11): recent authentication in the database too (most-sensitive).
    PERFORM private.assert_recent_auth('most-sensitive');

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.transfer_ownership',
                                      private.command_request_hash(jsonb_build_object('membership', p_membership_id, 'step_down', p_step_down)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT * INTO v_target FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- The owners are locked (the lock of change_member_role and remove_member), then the caller is re-read under it: a concurrent demotion of the
    -- caller is waited for.
    PERFORM 1 FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.role = 'owner' FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.id = v_caller.id AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    IF v_target.user_id = v_uid OR v_target.role <> 'admin' OR v_target.status <> 'active' THEN
        RAISE EXCEPTION 'TRANSFER_TARGET_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- One statement: one settings (and schedule) signal for the transaction.
    UPDATE public.memberships m
       SET role = CASE WHEN m.id = v_target.id THEN 'owner' ELSE 'admin' END
     WHERE m.tenant_id = p_tenant_id
       AND (m.id = v_target.id OR (p_step_down AND m.id = v_caller.id));

    SELECT count(*) INTO v_owners FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.role = 'owner' AND m.status = 'active';
    IF v_owners < 1 THEN
        RAISE EXCEPTION 'LAST_OWNER' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, 'owner', 'staff.owner_transferred', 'membership', v_target.id,
            jsonb_build_object('target_user_id', v_target.user_id, 'from_role', 'admin', 'stepped_down', p_step_down));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'membership_id', v_target.id, 'user_id', v_target.user_id, 'role', 'owner',
        'caller_role', CASE WHEN p_step_down THEN 'admin' ELSE 'owner' END, 'replayed', false));
END;
$function$;

-- change_member_role (000090): an owner/admin grant or any change to an owner/admin row needs recent authentication (after the
-- owner check, after the no-op answer).
CREATE OR REPLACE FUNCTION public.change_member_role(p_membership_id uuid, p_role text)
 RETURNS memberships
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_target public.memberships;
    v_caller_role TEXT;
    v_old_role TEXT;
    v_owners INTEGER;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
    END IF;

    IF p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'doctor', 'receptionist', 'nurse') THEN
        RAISE EXCEPTION 'invalid_role' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_target FROM public.memberships WHERE id = p_membership_id FOR UPDATE;
    -- 05-05: a removed or suspended membership has no role to change (reactivation is 05-07a's re-invite).
    IF NOT FOUND OR v_target.status <> 'active' THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    -- The tenant comes from the target row; it must be the session's ACTIVE clinic (05-02c, R-42) and the caller's
    -- role is read there (from an active membership, 05-05).
    IF v_target.tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT m.role INTO v_caller_role
    FROM public.memberships m
    WHERE m.tenant_id = v_target.tenant_id AND m.user_id = v_uid AND m.status = 'active';

    IF v_caller_role IS NULL THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    IF v_caller_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;

    IF (p_role IN ('owner', 'admin') OR v_target.role IN ('owner', 'admin')) AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'owner_required' USING ERRCODE = '42501';
    END IF;

    IF v_target.role = p_role THEN
        RETURN v_target;
    END IF;

    -- V2-11 11-07 (D-11, review HIGH-1 / L-2): a grant of owner or admin, and a demotion of an owner or admin, need recent authentication.
    IF p_role IN ('owner', 'admin') OR v_target.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    IF v_target.role = 'owner' THEN
        -- Serialise concurrent demotions/removals of the tenant's owners, then count the ACTIVE ones.
        PERFORM 1 FROM public.memberships
        WHERE tenant_id = v_target.tenant_id AND role = 'owner'
        FOR UPDATE;

        SELECT count(*) INTO v_owners
        FROM public.memberships
        WHERE tenant_id = v_target.tenant_id AND role = 'owner' AND status = 'active';

        IF v_owners <= 1 THEN
            RAISE EXCEPTION 'last_owner' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    v_old_role := v_target.role;

    UPDATE public.memberships
    SET role = p_role
    WHERE id = p_membership_id
    RETURNING * INTO v_target;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (
        v_target.tenant_id,
        v_uid,
        v_caller_role,
        'staff.member.role_change',
        'membership',
        v_target.id,
        jsonb_build_object('target_user_id', v_target.user_id, 'from_role', v_old_role, 'to_role', p_role)
    );

    RETURN v_target;
END;
$function$;

-- remove_member (000092): removing an owner or an admin needs recent authentication (after the owner-only and status checks).
CREATE OR REPLACE FUNCTION public.remove_member(p_membership_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_target public.memberships;
    v_caller_role TEXT;
    v_reason TEXT := NULLIF(btrim(p_reason), '');
    v_full UUID;
    v_active UUID;
    v_owners INTEGER;
    v_keys INTEGER;
    v_invites INTEGER;
    v_webhooks INTEGER;
    v_sessions INTEGER;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    IF v_reason IS NULL OR char_length(v_reason) > 500 OR v_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The tenant comes from the target row and must be the caller's active clinic (R-42); anything else reads as "not
    -- found" (another clinic's membership ids are never confirmed). 05-12 (IND L-5): besides the full active clinic,
    -- the active clinic at level `locked` or `onboarding` when the caller is its active OWNER (a dismissed member must
    -- not regain access on renewal).
    v_full := (SELECT authz.full_tenant_ids() LIMIT 1);
    v_active := authz.active_tenant_id();
    SELECT * INTO v_target FROM public.memberships WHERE id = p_membership_id FOR UPDATE;
    IF NOT FOUND
       OR (v_target.tenant_id IS DISTINCT FROM v_full
           AND NOT (v_target.tenant_id = v_active
                    AND billing_internal.tenant_access_level(v_active, now()) IN ('locked', 'onboarding')
                    AND EXISTS (SELECT 1 FROM public.memberships o
                                 WHERE o.tenant_id = v_active AND o.user_id = v_uid
                                   AND o.status = 'active' AND o.role = 'owner'))) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    SELECT m.role INTO v_caller_role
      FROM public.memberships m
     WHERE m.tenant_id = v_target.tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.role_has_permission(v_caller_role, 'staff:invite') THEN
        RAISE EXCEPTION 'STAFF_REMOVE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF v_target.role IN ('owner', 'admin') AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;

    IF v_target.status = 'removed' THEN
        RAISE EXCEPTION 'MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0001';
    END IF;

    -- V2-11 11-07 (D-11, review L-2): removing an owner or an admin needs recent authentication.
    IF v_target.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    IF v_target.role = 'owner' THEN
        -- Same lock as change_member_role: concurrent demotions and removals of owners serialise here.
        PERFORM 1 FROM public.memberships
         WHERE tenant_id = v_target.tenant_id AND role = 'owner'
           FOR UPDATE;
        SELECT count(*) INTO v_owners
          FROM public.memberships
         WHERE tenant_id = v_target.tenant_id AND role = 'owner' AND status = 'active';
        IF v_owners <= 1 THEN
            RAISE EXCEPTION 'LAST_OWNER' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    IF v_target.user_id = v_uid THEN
        RAISE EXCEPTION 'SELF_REMOVAL' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.memberships
       SET status = 'removed', removed_at = now(), removed_by = v_uid
     WHERE id = v_target.id;

    WITH k AS (
        UPDATE public.api_keys
           SET revoked_at = now(), updated_at = now()
         WHERE tenant_id = v_target.tenant_id AND created_by = v_target.user_id AND revoked_at IS NULL
        RETURNING 1
    )
    SELECT count(*) INTO v_keys FROM k;

    WITH i AS (
        UPDATE public.invitations
           SET revoked_at = now(), revoked_by = v_uid
         WHERE tenant_id = v_target.tenant_id AND created_by = v_target.user_id
           AND consumed_at IS NULL AND revoked_at IS NULL
        RETURNING 1
    )
    SELECT count(*) INTO v_invites FROM i;

    -- 05-12 (IND L-3, ACC L-1): the member's webhook subscriptions in this clinic stop, and their signing secrets are
    -- replaced, so an endpoint the removed member controls receives nothing and the secret they knew verifies nothing.
    WITH w AS (
        UPDATE public.webhook_subscriptions
           SET is_active = false,
               signing_secret = 'whsec_' || encode(extensions.gen_random_bytes(24), 'hex'),
               updated_at = now()
         WHERE tenant_id = v_target.tenant_id AND created_by = v_target.user_id
        RETURNING 1
    )
    SELECT count(*) INTO v_webhooks FROM w;

    -- R-43: end every session of the removed user (refresh tokens cascade). A hosted database that refuses the delete
    -- leaves the removal in place; the 900 s access token is then the bound and the count is NULL.
    BEGIN
        WITH s AS (
            DELETE FROM auth.sessions WHERE user_id = v_target.user_id RETURNING 1
        )
        SELECT count(*) INTO v_sessions FROM s;
    EXCEPTION
        WHEN insufficient_privilege THEN
            v_sessions := NULL;
    END;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (
        v_target.tenant_id,
        v_uid,
        v_caller_role,
        'staff.removed',
        'membership',
        v_target.id,
        jsonb_build_object(
            'target_user_id', v_target.user_id,
            'role', v_target.role,
            'reason', v_reason,
            'keys_revoked', v_keys,
            'invites_revoked', v_invites,
            'webhooks_disabled', v_webhooks,
            'sessions_revoked', v_sessions
        )
    );

    RETURN jsonb_build_object(
        'user_id', v_target.user_id,
        'keys_revoked', v_keys,
        'invites_revoked', v_invites,
        'webhooks_disabled', v_webhooks,
        'sessions_revoked', v_sessions
    );
END;
$function$;

-- api_v1_set_enabled (000163): recent authentication after the owner check.
CREATE OR REPLACE FUNCTION public.api_v1_set_enabled(p_tenant_id uuid, p_enabled boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
    -- V2-11 11-07 (D-11, review HIGH-1).
    PERFORM private.assert_recent_auth('sensitive');

    INSERT INTO public.tenant_api_settings AS s (tenant_id, api_enabled, updated_by, updated_at)
    VALUES (p_tenant_id, p_enabled, v_uid, now())
    ON CONFLICT (tenant_id) DO UPDATE SET api_enabled = EXCLUDED.api_enabled, updated_by = EXCLUDED.updated_by, updated_at = now();

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, 'owner', 'user', CASE WHEN p_enabled THEN 'api.enable' ELSE 'api.disable' END, 'tenant', p_tenant_id, NULL);
    RETURN p_enabled;
END;
$function$;

-- webhook_secret_rotate (000163): recent authentication after the permission check.
CREATE OR REPLACE FUNCTION public.webhook_secret_rotate(p_tenant_id uuid, p_subscription_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
    -- V2-11 11-07 (D-11, review HIGH-1).
    PERFORM private.assert_recent_auth('sensitive');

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
$function$;

-- set_ai_opt_in (000091): recent authentication after the owner and input checks.
CREATE OR REPLACE FUNCTION public.set_ai_opt_in(p_tenant uuid, p_enabled boolean, p_terms_version text)
 RETURNS tenant_ai_settings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_role text;
    v_row public.tenant_ai_settings;
BEGIN
    -- Owner of the ACTIVE clinic at full access (R-33, R-42): a locked clinic reads as another clinic (05-10a).
    IF v_uid IS NULL OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'AI_OPT_IN_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant AND m.user_id = v_uid AND m.status = 'active';
    IF v_role IS DISTINCT FROM 'owner' THEN
        RAISE EXCEPTION 'AI_OPT_IN_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
    IF p_enabled IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_enabled AND (p_terms_version IS NULL OR p_terms_version !~ '^[A-Za-z0-9._-]{1,40}$') THEN
        RAISE EXCEPTION 'AI_TERMS_VERSION_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- V2-11 11-07 (D-11, review HIGH-1): the clinic's AI opt-in and opt-out.
    PERFORM private.assert_recent_auth('sensitive');

    INSERT INTO public.tenant_ai_settings AS s (tenant_id, enabled, accepted_terms_version, accepted_by, accepted_at, updated_at)
    VALUES (p_tenant, p_enabled,
            CASE WHEN p_enabled THEN p_terms_version END,
            CASE WHEN p_enabled THEN v_uid END,
            CASE WHEN p_enabled THEN now() END,
            now())
    ON CONFLICT (tenant_id) DO UPDATE SET
        enabled = excluded.enabled,
        accepted_terms_version = CASE WHEN excluded.enabled THEN excluded.accepted_terms_version ELSE s.accepted_terms_version END,
        accepted_by = CASE WHEN excluded.enabled THEN excluded.accepted_by ELSE s.accepted_by END,
        accepted_at = CASE WHEN excluded.enabled THEN excluded.accepted_at ELSE s.accepted_at END,
        updated_at = now()
    RETURNING s.* INTO v_row;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant, v_uid, v_role,
            CASE WHEN p_enabled THEN 'ai.opt_in.enabled' ELSE 'ai.opt_in.disabled' END,
            'tenant_ai_settings', p_tenant,
            CASE WHEN p_enabled THEN jsonb_build_object('terms_version', p_terms_version) ELSE '{}'::jsonb END);

    RETURN v_row;
END;
$function$;

-- API-key and webhook creation: definer commands (the direct INSERT grants are revoked below).
CREATE FUNCTION public.api_key_create(p_tenant_id uuid, p_name text, p_scopes text[], p_key_prefix text, p_key_hash text, p_last4 text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_name text := btrim(p_name);
    v_row public.api_keys;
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
    IF v_name IS NULL OR char_length(v_name) < 2 OR char_length(v_name) > 80 OR v_name ~ '[[:cntrl:]]'
       OR p_key_prefix IS NULL OR p_key_prefix !~ '^clq_live_[0-9a-f]{7}$'
       OR p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$'
       OR p_last4 IS NULL OR p_last4 !~ '^[0-9a-f]{4}$'
       OR p_scopes IS NULL OR cardinality(p_scopes) = 0 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM private.assert_recent_auth('sensitive');

    -- private.api_keys_scope_guard (BEFORE INSERT) still applies: the creator is the caller, the principal is the caller's
    -- active membership, each scope needs its permission, expiry within 730 days (default 365).
    INSERT INTO public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4)
    VALUES (p_tenant_id, v_name, p_key_prefix, p_key_hash, v_uid, p_scopes, p_last4)
    RETURNING * INTO v_row;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'user', 'api_key.create', 'api_key', v_row.id,
            jsonb_build_object('reason', 'API key created with scopes ' || array_to_string(v_row.scopes, ' ')));

    RETURN jsonb_build_object(
        'id', v_row.id, 'name', v_row.name, 'last4', v_row.last4, 'scopes', to_jsonb(v_row.scopes),
        'created_at', v_row.created_at, 'expires_at', v_row.expires_at, 'last_used_at', v_row.last_used_at, 'revoked_at', v_row.revoked_at);
END;
$$;

COMMENT ON FUNCTION public.api_key_create(uuid, text, text[], text, text, text) IS
    'V2-11 11-07 (D-11, review HIGH-1): creates an API key of the active full clinic (clinic:manage, recent authentication); the caller passes only the stored digest, prefix and last four of a key the server generated (features/api-keys/service.ts). Audit api_key.create. Result: the listed columns.';

REVOKE ALL ON FUNCTION public.api_key_create(uuid, text, text[], text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.api_key_create(uuid, text, text[], text, text, text) TO authenticated;

CREATE FUNCTION public.webhook_subscription_create(p_tenant_id uuid, p_endpoint_url text, p_event_types text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_url text := btrim(p_endpoint_url);
    v_secret text := 'whsec_' || encode(extensions.gen_random_bytes(24), 'hex');
    v_row public.webhook_subscriptions;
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
    IF v_url IS NULL OR char_length(v_url) > 2048 OR v_url !~ '^https://[^\s/?#]+' OR v_url ~ '[[:space:][:cntrl:]]'
       OR p_event_types IS NULL OR cardinality(p_event_types) = 0 OR cardinality(p_event_types) > 50
       OR EXISTS (SELECT 1 FROM unnest(p_event_types) t WHERE t IS NULL OR t !~ '^[a-z_]{1,40}\.[a-z_]{1,40}$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM private.assert_recent_auth('sensitive');

    INSERT INTO public.webhook_subscriptions (tenant_id, endpoint_url, event_types, signing_secret, is_active, created_by)
    VALUES (p_tenant_id, v_url, p_event_types, v_secret, true, v_uid)
    RETURNING * INTO v_row;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    -- The origin only (03-13d; review E-7): a receiver's path or query often carries its own token.
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'user', 'webhook.create', 'webhook', v_row.id,
            jsonb_build_object('reason', 'Webhook subscription registered for ' || substring(v_url FROM '^https://[^/?#]+')));

    RETURN jsonb_build_object(
        'id', v_row.id, 'endpoint_url', v_row.endpoint_url, 'event_types', to_jsonb(v_row.event_types), 'secret_last4', v_row.secret_last4,
        'previous_secret_expires_at', v_row.previous_secret_expires_at, 'is_active', v_row.is_active, 'created_at', v_row.created_at,
        'signing_secret', v_secret);
END;
$$;

COMMENT ON FUNCTION public.webhook_subscription_create(uuid, text, text[]) IS
    'V2-11 11-07 (D-11, review HIGH-1): registers a webhook endpoint of the active full clinic (clinic:manage, recent authentication); the signing secret is generated here and returned once. The endpoint''s SSRF check stays in features/webhooks/service.ts and the dispatcher. Audit webhook.create (origin only).';

REVOKE ALL ON FUNCTION public.webhook_subscription_create(uuid, text, text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.webhook_subscription_create(uuid, text, text[]) TO authenticated;

-- The direct PostgREST paths (no app path writes them since this migration).
REVOKE INSERT ON public.api_keys FROM authenticated;
REVOKE INSERT ON public.webhook_subscriptions FROM authenticated;
REVOKE UPDATE (endpoint_url, event_types) ON public.webhook_subscriptions FROM authenticated;
DROP POLICY api_keys_insert ON public.api_keys;
DROP POLICY webhook_subscriptions_insert ON public.webhook_subscriptions;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Limiter: the `session` scope and the re-authentication policies (MEDIUM-1); the auth-event policy (MEDIUM-3)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.rate_limit_policies()
 RETURNS TABLE(bucket text, window_s integer, max_hits integer, scope text)
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO ''
AS $function$
    SELECT v.bucket, v.window_s, v.max_hits, v.scope
      FROM (VALUES
          -- API v1 (12A-05, D-14): per key and per clinic.
          ('api.key',            60,  120, 'internal'),
          ('api.tenant',         60,  600, 'internal'),
          -- AI (12B, D-14): per user and per clinic.
          ('ai.user',            60,   10, 'user'),
          ('ai.tenant',          60,   60, 'tenant'),
          -- Staff typeaheads (D-14: patient/medicine/terminology search per user 120); one bucket per surface.
          ('search.patients',    60,  120, 'user'),
          ('search.medicines',   60,  120, 'user'),
          ('search.terminology', 60,  120, 'user'),
          -- Public token routes /r, /reschedule, /reports (pages and their API routes share one bucket per address).
          ('public.token_ip',    60,   30, 'ip'),
          -- Invitation sends (invite and resend) per clinic: 20 per hour.
          ('invite.tenant',    3600,   20, 'tenant'),
          -- The installed app's session-status poll and the command palette, per user.
          ('session.status',     60,   60, 'user'),
          ('palette.user',       60,   60, 'user'),
          -- V2-11 11-07 (review MEDIUM-1): re-authentication and the email-change confirmation, per user and per session
          -- (GoTrue's own per-address limit sees the app server's address for these server-side calls).
          ('auth.reauth.user',  600,   20, 'user'),
          ('auth.reauth.session', 600, 10, 'session'),
          -- V2-11 11-07 (review MEDIUM-3): auth events per user (log_auth_event only).
          ('auth.event.user',    60,   10, 'internal')
      ) AS v(bucket, window_s, max_hits, scope)
$function$;

CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_policy text, p_key text DEFAULT NULL::text)
 RETURNS TABLE(allowed boolean, remaining integer, reset_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
        ELSIF v_scope = 'session' THEN
            -- V2-11 11-07: the JWT's session id (a token without one is refused).
            v_key := auth.jwt() ->> 'session_id';
            IF v_key IS NULL OR v_key !~ '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$' THEN
                RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '42501';
            END IF;
            v_key := lower(v_key);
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
$function$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Auth events: maintained counter, per-user limit, source (MEDIUM-3)
-- ---------------------------------------------------------------------------------------------------------------------

ALTER TABLE ops.auth_events ADD COLUMN source text NOT NULL DEFAULT 'app';
ALTER TABLE ops.auth_events ADD CONSTRAINT auth_events_source_check CHECK (source IN ('app', 'auth'));
COMMENT ON COLUMN ops.auth_events.source IS
    'V2-11 11-07 (review MEDIUM-3): app = written by public.log_auth_event from a signed-in session (the user can only write their own history); auth = a trusted Auth-side writer (none yet).';

CREATE TABLE ops.auth_events_count (
    id boolean PRIMARY KEY DEFAULT true CONSTRAINT auth_events_count_singleton CHECK (id),
    n bigint NOT NULL CONSTRAINT auth_events_count_nonnegative CHECK (n >= 0)
);
COMMENT ON TABLE ops.auth_events_count IS
    'V2-11 11-07 (review MEDIUM-3): the row count of ops.auth_events, kept by statement triggers, so log_auth_event checks the table cap without counting.';
ALTER TABLE ops.auth_events_count ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ops.auth_events_count FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO ops.auth_events_count (id, n) SELECT true, count(*) FROM ops.auth_events;

CREATE FUNCTION ops.auth_events_count_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE ops.auth_events_count SET n = n + (SELECT count(*) FROM new_rows) WHERE id;
    RETURN NULL;
END;
$$;

CREATE FUNCTION ops.auth_events_count_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE ops.auth_events_count SET n = greatest(n - (SELECT count(*) FROM old_rows), 0) WHERE id;
    RETURN NULL;
END;
$$;

CREATE FUNCTION ops.auth_events_count_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE ops.auth_events_count SET n = 0 WHERE id;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION ops.auth_events_count_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.auth_events_count_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.auth_events_count_truncate() FROM PUBLIC, anon, authenticated, service_role;

-- DEFINER: a cascade from auth.users (GoTrue deletes a user as supabase_auth_admin, which has no USAGE on ops) fires the delete trigger.
CREATE TRIGGER auth_events_count_insert AFTER INSERT ON ops.auth_events
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION ops.auth_events_count_insert();
CREATE TRIGGER auth_events_count_delete AFTER DELETE ON ops.auth_events
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION ops.auth_events_count_delete();
CREATE TRIGGER auth_events_count_truncate AFTER TRUNCATE ON ops.auth_events
    FOR EACH STATEMENT EXECUTE FUNCTION ops.auth_events_count_truncate();

CREATE OR REPLACE FUNCTION public.log_auth_event(p_user_id uuid, p_event text, p_method text DEFAULT NULL::text, p_aal text DEFAULT NULL::text, p_ua_class text DEFAULT NULL::text, p_tenant_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_tenant UUID;
    v_full BOOLEAN := false;
    v_allowed BOOLEAN;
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

    -- V2-11 11-07 (review MEDIUM-3): at most 10 events a minute per user (the shared limiter); past it nothing is written.
    SELECT h.allowed INTO v_allowed FROM private.rate_limit_hit_key('auth.event.user', v_uid::text) h;
    IF NOT coalesce(v_allowed, false) THEN
        RETURN false;
    END IF;

    -- A clinic is kept only when the caller is an active member of it; otherwise the event has no clinic.
    IF p_tenant_id IS NOT NULL THEN
        SELECT m.tenant_id INTO v_tenant
          FROM public.memberships m
         WHERE m.user_id = v_uid AND m.tenant_id = p_tenant_id AND m.status = 'active'
         LIMIT 1;
    END IF;

    -- The table cap from the maintained counter (11-07), then the caller's rolling day (index on user_id, at; at most the
    -- daily cap of rows).
    v_full := coalesce((SELECT c.n FROM ops.auth_events_count c WHERE c.id), 0) >= ops.auth_events_cap();
    IF NOT v_full THEN
        v_full := (SELECT count(*) FROM ops.auth_events e WHERE e.user_id = v_uid AND e.at > now() - INTERVAL '1 day')
                  >= ops.auth_events_user_daily_cap();
    END IF;

    IF v_full THEN
        INSERT INTO ops.auth_events_overflow (day, dropped) VALUES ((now() AT TIME ZONE 'utc')::date, 1)
        ON CONFLICT (day) DO UPDATE SET dropped = ops.auth_events_overflow.dropped + 1;
        RETURN false;
    END IF;

    INSERT INTO ops.auth_events (user_id, tenant_id, event, method, aal, ua_class, source)
    VALUES (v_uid, v_tenant, p_event, p_method, p_aal, p_ua_class, 'app');
    RETURN true;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Clinic versions: the referral directory listing is a settings change (I L-5)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.cv_tenants_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
    -- The owner's place among the Schedule's clinicians (schedule_range) follows owner_is_practicing_doctor. Raised BEFORE settings: the version rows are
    -- always raised in VERSION_LOCK_ORDER (queue, schedule, billing, settings; 09E-14a E, tests/live/version-lock-order.spec.ts), so two transactions never
    -- wait on each other's rows.
    PERFORM private.clinic_bump(
        (SELECT array_agg(DISTINCT n.id ORDER BY n.id)
           FROM new_rows n JOIN old_rows o ON o.id = n.id
          WHERE o.owner_is_practicing_doctor IS DISTINCT FROM n.owner_is_practicing_doctor),
        'schedule');
    PERFORM private.clinic_bump(
        (SELECT array_agg(DISTINCT n.id ORDER BY n.id)
           FROM new_rows n JOIN old_rows o ON o.id = n.id
          WHERE o.name IS DISTINCT FROM n.name
             OR o.timezone IS DISTINCT FROM n.timezone
             OR o.owner_is_practicing_doctor IS DISTINCT FROM n.owner_is_practicing_doctor
             OR o.rx_letterhead_mode IS DISTINCT FROM n.rx_letterhead_mode
             OR o.rx_paper_size IS DISTINCT FROM n.rx_paper_size
             OR o.letterhead_top_margin IS DISTINCT FROM n.letterhead_top_margin
             OR o.letterhead_bottom_margin IS DISTINCT FROM n.letterhead_bottom_margin
             OR o.logo_url IS DISTINCT FROM n.logo_url
             OR o.address IS DISTINCT FROM n.address
             OR o.phone IS DISTINCT FROM n.phone
             OR o.email IS DISTINCT FROM n.email
             OR o.registration_number IS DISTINCT FROM n.registration_number
             OR o.clinical_establishment_reg_no IS DISTINCT FROM n.clinical_establishment_reg_no
             OR o.state_medical_council_reg_no IS DISTINCT FROM n.state_medical_council_reg_no
             OR o.drug_license_no IS DISTINCT FROM n.drug_license_no
             OR o.gstin IS DISTINCT FROM n.gstin
             -- V2-11 11-07 (review I L-5): the referral directory listing (setReferralDirectoryListing).
             OR o.referral_directory_listed IS DISTINCT FROM n.referral_directory_listed),
        'settings');
    RETURN NULL;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. FF-17 (contract): view_patient_record has no caller
-- ---------------------------------------------------------------------------------------------------------------------

DROP FUNCTION public.view_patient_record(uuid, uuid);

-- ---------------------------------------------------------------------------------------------------------------------
-- 6. 11-07b: recent authentication for owner/admin invitations, owner/admin suspension and reactivation, webhook re-enable
-- ---------------------------------------------------------------------------------------------------------------------

-- invite_staff (000094): an owner/admin invitation needs recent authentication (after the owner check, before any write).
CREATE OR REPLACE FUNCTION public.invite_staff(p_tenant uuid, p_email text, p_role text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_caller_role TEXT;
    v_email TEXT := lower(btrim(p_email));
    v_existing public.invitations;
    v_row public.invitations;
    v_replaced TEXT;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;

    v_caller_role := private.invitation_inviter_role(p_tenant);
    IF p_tenant IS NULL OR v_caller_role IS NULL THEN
        RAISE EXCEPTION 'STAFF_INVITE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'doctor', 'receptionist', 'nurse')
       OR v_email IS NULL OR char_length(v_email) > 254
       OR v_email !~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+\.[^@[:space:][:cntrl:]]+$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF p_role IN ('owner', 'admin') AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- 11-07b (D-11): an owner/admin invitation grants the role when it is consumed: recent authentication first.
    IF p_role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    IF EXISTS (
        SELECT 1
          FROM public.memberships m
          JOIN auth.users u ON u.id = m.user_id
         WHERE m.tenant_id = p_tenant
           AND m.status IN ('active', 'suspended')
           AND lower(btrim(u.email)) = v_email
    ) THEN
        RAISE EXCEPTION 'ALREADY_MEMBER' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_existing
      FROM public.invitations i
     WHERE i.tenant_id = p_tenant
       AND lower(i.invited_address) = v_email
       AND i.consumed_at IS NULL
       AND i.revoked_at IS NULL
       FOR UPDATE;

    IF FOUND THEN
        IF v_existing.expires_at > now() AND v_existing.role = p_role THEN
            RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                      'role', v_existing.role);
        END IF;
        IF v_existing.expires_at > now() THEN
            -- 05-12 (M-REINVITE): a pending invitation for ANOTHER role is replaced, never silently kept. Revoking an
            -- owner/admin invitation is owner-only, as in revoke_invitation.
            IF v_existing.role IN ('owner', 'admin') AND v_caller_role <> 'owner' THEN
                RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
            END IF;
            v_replaced := v_existing.role;
        END IF;
        -- An expired, or replaced, pending invitation is revoked first; a new one follows.
        UPDATE public.invitations
           SET revoked_at = now(), revoked_by = v_uid, token_hash = NULL
         WHERE id = v_existing.id;
        IF v_replaced IS NOT NULL THEN
            PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invite_revoked', v_existing.id,
                jsonb_build_object('role', v_existing.role, 'token_version', v_existing.token_version,
                                   'replaced_by_role', p_role));
        END IF;
    END IF;

    INSERT INTO public.invitations (tenant_id, role, invited_address, token_hash, expires_at, created_by)
    VALUES (p_tenant, p_role, v_email, NULL, now() + interval '72 hours', v_uid)
    ON CONFLICT (tenant_id, lower(invited_address)) WHERE consumed_at IS NULL AND revoked_at IS NULL DO NOTHING
    RETURNING * INTO v_row;

    IF v_row.id IS NULL THEN
        -- A concurrent invite for the same address won: return it, enqueue nothing. 000094 (N-2): the answer names the
        -- STORED role, which may differ from p_role when the winner asked for another role; the app shows that role.
        SELECT * INTO v_existing
          FROM public.invitations i
         WHERE i.tenant_id = p_tenant
           AND lower(i.invited_address) = v_email
           AND i.consumed_at IS NULL
           AND i.revoked_at IS NULL;
        RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                  'role', v_existing.role);
    END IF;

    PERFORM private.invitation_enqueue_send(v_row.id, p_tenant, v_row.token_version);
    PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invited', v_row.id,
        jsonb_build_object('role', p_role, 'token_version', v_row.token_version)
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('replaced_role', v_replaced) END);

    RETURN jsonb_build_object('id', v_row.id, 'expires_at', v_row.expires_at, 'deduped', false, 'role', v_row.role)
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('replaced_role', v_replaced) END;
END;
$function$;

-- resend_invitation (000092): re-issuing an owner/admin invitation needs recent authentication (after the pending check).
CREATE OR REPLACE FUNCTION public.resend_invitation(p_invitation_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '5s'
AS $function$
DECLARE
    v_row public.invitations;
    v_role TEXT;
BEGIN
    v_role := private.invitation_manager_role(p_invitation_id);
    SELECT * INTO v_row FROM public.invitations WHERE id = p_invitation_id;
    IF v_row.consumed_at IS NOT NULL OR v_row.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'INVITATION_NOT_PENDING' USING ERRCODE = 'P0001';
    END IF;
    -- 11-07b (D-11): a resend re-issues an owner/admin invitation (a new link that grants the role): recent authentication first.
    IF v_row.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;

    UPDATE public.invitations
       SET token_version = token_version + 1,
           token_hash = NULL,
           expires_at = now() + interval '72 hours'
     WHERE id = v_row.id
    RETURNING * INTO v_row;

    PERFORM private.invitation_enqueue_send(v_row.id, v_row.tenant_id, v_row.token_version);
    PERFORM private.invitation_audit(v_row.tenant_id, auth.uid(), v_role, 'staff.invite_resent', v_row.id,
        jsonb_build_object('role', v_row.role, 'token_version', v_row.token_version));

    RETURN jsonb_build_object('id', v_row.id, 'expires_at', v_row.expires_at, 'token_version', v_row.token_version);
END;
$function$;

-- suspend_member (000173): an owner/admin target needs recent authentication (after the owner-only check; the claim rolls back with it).
CREATE OR REPLACE FUNCTION public.suspend_member(p_tenant_id uuid, p_membership_id uuid, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_caller_role text;
    v_replay jsonb;
    v_target public.memberships;
    v_owners integer;
    v_sessions integer := 0;
    v_other_active boolean;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT m.role INTO v_caller_role
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.role_has_permission(v_caller_role, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_membership_id IS NULL THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.suspend_member',
                                      private.command_request_hash(jsonb_build_object('membership', p_membership_id)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT * INTO v_target FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_target.user_id = v_uid THEN
        RAISE EXCEPTION 'SELF_SUSPENSION' USING ERRCODE = 'P0001';
    END IF;
    IF v_target.role IN ('owner', 'admin') AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- 11-07b (D-11): suspending or reactivating an owner or an admin needs recent authentication (as remove_member).
    IF v_target.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;
    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF v_target.role = 'owner' THEN
        PERFORM 1 FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.role = 'owner' FOR UPDATE;
        SELECT count(*) INTO v_owners FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.role = 'owner' AND m.status = 'active';
        IF v_owners <= 1 THEN
            RAISE EXCEPTION 'LAST_OWNER' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    UPDATE public.memberships m SET status = 'suspended' WHERE m.id = v_target.id;

    -- D-6: the user's sessions end when this was their only active clinic; else the status gates refuse this clinic and the others keep working.
    v_other_active := EXISTS (SELECT 1 FROM public.memberships o WHERE o.user_id = v_target.user_id AND o.status = 'active');
    IF NOT v_other_active THEN
        BEGIN
            WITH s AS (DELETE FROM auth.sessions WHERE user_id = v_target.user_id RETURNING 1)
            SELECT count(*) INTO v_sessions FROM s;
        EXCEPTION
            WHEN insufficient_privilege THEN
                v_sessions := NULL;
        END;
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_caller_role, 'staff.suspended', 'membership', v_target.id,
            jsonb_build_object('target_user_id', v_target.user_id, 'role', v_target.role, 'sessions_revoked', v_sessions,
                               'other_clinics_active', v_other_active));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'membership_id', v_target.id, 'user_id', v_target.user_id, 'status', 'suspended', 'sessions_revoked', v_sessions, 'replayed', false));
END;
$function$;

-- reactivate_member (000173): the same for an owner/admin target.
CREATE OR REPLACE FUNCTION public.reactivate_member(p_tenant_id uuid, p_membership_id uuid, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_caller_role text;
    v_replay jsonb;
    v_target public.memberships;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT m.role INTO v_caller_role
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.role_has_permission(v_caller_role, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_membership_id IS NULL THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.reactivate_member',
                                      private.command_request_hash(jsonb_build_object('membership', p_membership_id)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT * INTO v_target FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_target.role IN ('owner', 'admin') AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- 11-07b (D-11): suspending or reactivating an owner or an admin needs recent authentication (as remove_member).
    IF v_target.role IN ('owner', 'admin') THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;
    IF v_target.status <> 'suspended' THEN
        RAISE EXCEPTION 'MEMBER_NOT_SUSPENDED' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.memberships m SET status = 'active' WHERE m.id = v_target.id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_caller_role, 'staff.reactivated', 'membership', v_target.id,
            jsonb_build_object('target_user_id', v_target.user_id, 'role', v_target.role));

    RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
        'membership_id', v_target.id, 'user_id', v_target.user_id, 'status', 'active', 'replayed', false));
END;
$function$;

-- Re-enabling a webhook (review LOW): `authenticated` keeps UPDATE (is_active) so a member can disable an endpoint at once;
-- turning one back on (false -> true) by a signed-in member needs recent authentication. No app path writes `is_active`
-- (the direct PostgREST path is the one this closes); service-role and definer paths without a user are not asked.
CREATE FUNCTION private.webhook_subscriptions_reenable_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL THEN
        PERFORM private.assert_recent_auth('sensitive');
    END IF;
    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION private.webhook_subscriptions_reenable_guard() IS
    'V2-11 11-07b (D-11): a signed-in member turning a webhook endpoint back on (is_active false -> true) needs recent authentication; disabling stays free.';

REVOKE ALL ON FUNCTION private.webhook_subscriptions_reenable_guard() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER webhook_subscriptions_reenable_guard
    BEFORE UPDATE OF is_active ON public.webhook_subscriptions
    FOR EACH ROW
    WHEN (NEW.is_active AND OLD.is_active IS DISTINCT FROM NEW.is_active)
    EXECUTE FUNCTION private.webhook_subscriptions_reenable_guard();

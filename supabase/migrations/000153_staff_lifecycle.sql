-- Migration: 000153_staff_lifecycle.sql
-- V2-11 plan 11-03 (AUTH-05 UI, AUTH-06 UI; D-6, D-7; AUTH_REDESIGN §3.6, §3.7; threat T-11-03). Numbered 000153 (11-NOTES E-9).
--
-- 1. public.suspend_member(p_tenant_id, p_membership_id, p_client_request_id) and public.reactivate_member(...): V2-07 commands (SECURITY DEFINER:
--    members hold no UPDATE of memberships.status). staff:invite in the session's active full clinic; an owner or admin target needs an owner caller
--    (42501 OWNER_REQUIRED); nobody suspends themself (SELF_SUSPENSION). Guard block, command_claim replay before anything else, the target row locked.
--    Suspend: active -> suspended (else MEMBER_NOT_ACTIVE); an owner target keeps the last-owner guard (owners locked as in change_member_role).
--    D-6: when the member has no other active membership every auth.sessions row of the user is deleted (refresh tokens cascade; a hosted refusal
--    keeps the suspension and answers sessions_revoked NULL, as remove_member, R-43); otherwise the status gates of every authz helper (000087) refuse
--    this clinic at once while the other clinics keep working. API keys, webhooks and invitations the member created are untouched (reversible).
--    Reactivate: suspended -> active (else MEMBER_NOT_SUSPENDED); a removed member is re-invited instead. Audit staff.suspended / staff.reactivated,
--    written directly by the definer function (as remove_member: the actions are not on log_audit's client list, so no member can forge one).
-- 2. public.transfer_ownership(p_tenant_id, p_membership_id, p_step_down, p_client_request_id): D-7. The caller is an active OWNER; the target an
--    ACTIVE ADMIN of the same clinic (else TRANSFER_TARGET_INVALID; a suspended or removed admin, a doctor, the caller). The owners are locked (the
--    change_member_role / remove_member lock), then one UPDATE statement makes the target owner and, with p_step_down, the caller admin, so the
--    clinic always keeps one active owner (the last-owner guard is re-checked after the write) and one settings/schedule signal is raised.
--    Audit staff.owner_transferred {target_user_id, stepped_down}. Recent authentication (D-11) is the server action's, wired in 11-04.
-- 3. public.team_page(p_tenant_id): the Team settings page in one INVOKER read. staff:invite in p_tenant_id; NULL otherwise (another clinic, a forged
--    tenant, no session). Members that are active or suspended (a removed member is not listed, so neither their email nor their last sign-in is
--    shown), with email and last sign-in from private.team_member_auth (DEFINER, only the clinic's non-removed members, only for a staff:invite
--    caller), pending invitations with their expiry, the caller's role and membership, and the clinic versions of the same snapshot.
-- Per-migration checklist: every function search_path ''; the commands DEFINER with lock_timeout 2s, EXECUTE authenticated only; the read INVOKER
-- STABLE, EXECUTE authenticated only; the DEFINER helper EXECUTE authenticated only (it checks the permission itself); no table, column, policy or
-- grant change on existing objects; machine reasons registered in lib/db/errors.ts. Synthetic data only in tests.

-- 1. Suspend and reactivate -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.suspend_member(p_tenant_id uuid, p_membership_id uuid, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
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
$$;
REVOKE ALL ON FUNCTION public.suspend_member(uuid, uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.suspend_member(uuid, uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.suspend_member(uuid, uuid, uuid) IS
    $c$V2-11 11-03 (D-6, AUTH-05): suspends a member of the session's active full clinic (reversible: reactivate_member). staff:invite; an owner/admin target needs an owner (OWNER_REQUIRED, 42501); SELF_SUSPENSION; MEMBER_NOT_ACTIVE; LAST_OWNER; MEMBER_NOT_FOUND (P0002, also another clinic). Guard block, command_claim replay first, the row locked. Ends every auth.sessions row of the user when they hold no other active membership (sessions_revoked NULL when refused); keys, webhooks and invitations untouched. Audit staff.suspended. Result: membership_id, user_id, status, sessions_revoked, replayed, versions.$c$;

CREATE FUNCTION public.reactivate_member(p_tenant_id uuid, p_membership_id uuid, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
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
$$;
REVOKE ALL ON FUNCTION public.reactivate_member(uuid, uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reactivate_member(uuid, uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.reactivate_member(uuid, uuid, uuid) IS
    $c$V2-11 11-03 (D-6, AUTH-05): gives a suspended member of the session's active full clinic their access back. staff:invite; an owner/admin target needs an owner (OWNER_REQUIRED, 42501); MEMBER_NOT_SUSPENDED (an active or removed member: a removed member is re-invited); MEMBER_NOT_FOUND (P0002, also another clinic). Guard block, command_claim replay first, the row locked. Audit staff.reactivated. Result: membership_id, user_id, status, replayed, versions.$c$;

-- 2. Owner transfer -------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.transfer_ownership(p_tenant_id uuid, p_membership_id uuid, p_step_down boolean, p_client_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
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
$$;
REVOKE ALL ON FUNCTION public.transfer_ownership(uuid, uuid, boolean, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.transfer_ownership(uuid, uuid, boolean, uuid) TO authenticated;
COMMENT ON FUNCTION public.transfer_ownership(uuid, uuid, boolean, uuid) IS
    $c$V2-11 11-03 (D-7, AUTH §3.7): an active owner of the session's active full clinic makes an active admin of the same clinic an owner and, with p_step_down, becomes an admin, in one statement. OWNER_REQUIRED (42501: the caller is not an active owner); TRANSFER_TARGET_INVALID (the target is not an active admin, or is the caller); INPUT_INVALID (p_step_down NULL); MEMBER_NOT_FOUND (P0002, also another clinic); LAST_OWNER re-checked after the write. Owners locked as in change_member_role. Guard block, command_claim replay first. Audit staff.owner_transferred. Recent authentication is the server action's (D-11, 11-04). Result: membership_id, user_id, role, caller_role, replayed, versions.$c$;

-- 3. The Team page ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.team_member_auth(p_tenant_id uuid)
RETURNS TABLE (user_id uuid, email text, last_sign_in_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT u.id, u.email::text, u.last_sign_in_at
      FROM auth.users u
     WHERE p_tenant_id IS NOT NULL
       AND public.has_permission(p_tenant_id, 'staff:invite')
       AND u.id IN (SELECT m.user_id FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.status IN ('active', 'suspended'))
$$;
REVOKE ALL ON FUNCTION private.team_member_auth(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION private.team_member_auth(uuid) TO authenticated;
COMMENT ON FUNCTION private.team_member_auth(uuid) IS
    $c$V2-11 11-03: the sign-in email and last sign-in (auth.users) of the active and suspended members of p_tenant_id, for a caller holding staff:invite there (has_permission: the session's active full clinic); no row otherwise. Never a removed member, never another clinic's user. Called by public.team_page.$c$;

CREATE FUNCTION public.team_page(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_me public.memberships;
    v_members jsonb;
    v_invitations jsonb;
    v_versions jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'staff:invite') THEN
        RETURN NULL;
    END IF;
    SELECT * INTO v_me FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', m.id, 'user_id', m.user_id, 'full_name', m.full_name, 'role', m.role, 'status', m.status, 'phone', m.phone,
               'qualifications', m.qualifications, 'medical_council_reg_no', m.medical_council_reg_no, 'default_specialty', m.default_specialty,
               'created_at', m.created_at, 'email', a.email, 'last_sign_in_at', a.last_sign_in_at, 'is_me', m.user_id = v_uid)
             ORDER BY (m.status = 'active') DESC,
                      array_position(ARRAY['owner', 'admin', 'doctor', 'nurse', 'receptionist'], m.role),
                      m.created_at, m.id), '[]'::jsonb)
      INTO v_members
      FROM public.memberships m
      LEFT JOIN private.team_member_auth(p_tenant_id) a ON a.user_id = m.user_id
     WHERE m.tenant_id = p_tenant_id AND m.status IN ('active', 'suspended');

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', i.id, 'invited_address', i.invited_address, 'role', i.role, 'expires_at', i.expires_at, 'created_at', i.created_at,
               'expired', i.expires_at <= now())
             ORDER BY i.created_at DESC, i.id), '[]'::jsonb)
      INTO v_invitations
      FROM public.invitations i
     WHERE i.tenant_id = p_tenant_id AND i.consumed_at IS NULL AND i.revoked_at IS NULL;

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    RETURN jsonb_build_object(
        'me', jsonb_build_object('membership_id', v_me.id, 'role', v_me.role),
        'members', v_members,
        'invitations', v_invitations,
        'versions', v_versions);
END;
$$;
REVOKE ALL ON FUNCTION public.team_page(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.team_page(uuid) TO authenticated;
COMMENT ON FUNCTION public.team_page(uuid) IS
    $c$V2-11 11-03: the Team settings page in one INVOKER read. staff:invite in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session. Returns me {membership_id, role}, members (active and suspended, never removed; active first, then by role) {id, user_id, full_name, role, status, phone, qualifications, medical_council_reg_no, default_specialty, created_at, email, last_sign_in_at, is_me}, pending invitations {id, invited_address, role, expires_at, created_at, expired}, versions.$c$;

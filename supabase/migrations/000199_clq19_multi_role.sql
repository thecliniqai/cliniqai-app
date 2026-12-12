-- 000199_clq19_multi_role.sql: CLQ-19 (more than one role per staff member), EXPAND step. Plan: CLQ-19-PLAN.md with the PO
-- decisions of 2026-12-11, which override the plan where they differ:
--   * D1: any combination of admin, doctor, nurse and receptionist. Owner is NOT combinable: an owner row holds exactly
--     {owner}; owner + doctor keeps working through tenants.owner_is_practicing_doctor, unchanged (D5 rejected: no doctor
--     backfill onto owners, the setting stays).
--   * D4: an owner or an admin may add or remove admin, doctor, nurse and receptionist (no extra owner / re-auth step);
--     at least one role always; the last admin cannot remove their own admin role, decided under a per-clinic lock.
--     Owner is never grantable here or in an invitation: ownership moves only through transfer_ownership.
--   * D11 / PO-3 amendment: permissions are the UNION of the member's roles.
--   * D8: audit event staff.member.roles_changed. D12: memberships.role stays as the derived highest role (owner > admin >
--     doctor > nurse > receptionist), for audit and display only; a pgTAP catalogue scan (clq19_multi_role.test.sql) fails on
--     any function or policy that decides a permission from it.
--
-- Expand only: `role` (memberships and invitations) is still written by legacy writers and kept in step by a trigger, and
-- the 3-argument invite_staff stays as a wrapper. The contract step (later PR) drops invite_staff(uuid,text,text) and
-- change_member_role. change_member_role is already closed to every API role here (review 2026-12-11): it wrote one role,
-- so it could collapse a multi-role member or mint a co-owner outside transfer_ownership (PO D4 point 3).
--
-- Function bodies replaced below are copied from their latest definitions (pg_get_functiondef on a fresh reset at
-- 000196), with only the role reads changed; session_bootstrap is the 000197 body (CLQ-18 specialties), since 000197 and 000198
-- run before this file. CREATE OR REPLACE keeps each one's owner, ACL and comment.

-- 1. Role-list helpers ------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.role_rank(p_role text)
RETURNS integer
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT array_position(ARRAY['owner', 'admin', 'doctor', 'nurse', 'receptionist']::text[], p_role)
$$;

-- A valid role set: at least one role, no NULL, only the five roles, no duplicate, and owner only on its own.
CREATE FUNCTION private.roles_valid(p_roles text[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT coalesce(p_roles IS NOT NULL
       AND cardinality(p_roles) >= 1
       AND array_ndims(p_roles) = 1
       AND array_position(p_roles, NULL) IS NULL
       AND p_roles <@ ARRAY['owner', 'admin', 'doctor', 'nurse', 'receptionist']::text[]
       AND cardinality(p_roles) = (SELECT count(DISTINCT r) FROM unnest(p_roles) AS r)
       AND (NOT ('owner' = ANY (p_roles)) OR cardinality(p_roles) = 1), false)
$$;

-- Canonical order (owner, admin, doctor, nurse, receptionist); duplicates are kept so the CHECK still sees them.
CREATE FUNCTION private.roles_normalize(p_roles text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE WHEN p_roles IS NULL THEN NULL
                ELSE coalesce((SELECT array_agg(r ORDER BY private.role_rank(r) NULLS LAST, r) FROM unnest(p_roles) AS r), ARRAY[]::text[])
           END
$$;

-- The derived single role: the highest of the set (display and audit only, D12).
CREATE FUNCTION private.primary_role(p_roles text[])
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT r FROM unnest(p_roles) AS r WHERE private.role_rank(r) IS NOT NULL ORDER BY private.role_rank(r) LIMIT 1
$$;

-- Pure functions of their argument (no table access). The CHECK constraints and the sync trigger below call them as the
-- writing role, so the roles that write memberships/invitations (authenticated: profile columns; service_role: seeds,
-- system paths) need EXECUTE; anon writes neither table.
REVOKE ALL ON FUNCTION private.role_rank(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.roles_valid(text[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.roles_normalize(text[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.primary_role(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.role_rank(text), private.roles_valid(text[]), private.roles_normalize(text[]),
    private.primary_role(text[]) TO authenticated, service_role;

-- Union permission (D11): true when any of the roles holds the permission. The CASE stays in authz.role_has_permission
-- (C19: no role table); same ACL as it.
CREATE FUNCTION authz.roles_have_permission(p_roles text[], p_perm text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT coalesce(bool_or(authz.role_has_permission(r, p_perm)), false) FROM unnest(p_roles) AS r
$$;
REVOKE ALL ON FUNCTION authz.roles_have_permission(text[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION authz.roles_have_permission(text[], text) TO authenticated, service_role;
COMMENT ON FUNCTION authz.roles_have_permission(text[], text) IS
    'CLQ-19 (D11): a member''s permission is the union of its roles: true when any role in p_roles holds p_perm (authz.role_has_permission per role).';

-- The per-clinic member-set lock (D4): every command that changes roles or takes a member out of the active set takes it
-- first, so the last-admin and last-owner counts never race. Transaction-scoped advisory lock; no API grant.
CREATE FUNCTION private.lock_member_set(p_tenant uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('clinicos.member_set:' || p_tenant::text, 0))
$$;
REVOKE ALL ON FUNCTION private.lock_member_set(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 2. memberships.roles ------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.memberships ADD COLUMN roles text[];
-- Backfill: the single role as a one-element set (D5 rejected: no doctor added onto owners). `roles` is not watched by any
-- existing trigger yet, so the copy bumps no clinic version.
UPDATE public.memberships SET roles = ARRAY[role];
ALTER TABLE public.memberships ALTER COLUMN roles SET NOT NULL;
-- An empty default means "derive from role" on INSERT (legacy writers name only role); the sync trigger fills it, and the
-- CHECK below refuses an empty set on every stored row.
ALTER TABLE public.memberships ALTER COLUMN roles SET DEFAULT '{}'::text[];
ALTER TABLE public.memberships
    ADD CONSTRAINT memberships_roles_valid CHECK (private.roles_valid(roles)),
    ADD CONSTRAINT memberships_role_is_primary CHECK (role = private.primary_role(roles));
COMMENT ON COLUMN public.memberships.roles IS
    'CLQ-19: the member''s roles (owner alone, or any of admin, doctor, nurse, receptionist), canonical order. Permissions are their union (authz.roles_have_permission). Written only by definer commands (no column grant). `role` is derived from it (the highest role) for display and audit.';
COMMENT ON COLUMN public.memberships.role IS
    'CLQ-19 (D12): derived, the highest of `roles` (owner > admin > doctor > nurse > receptionist), kept by memberships_roles_sync; display and audit only. Never use it for a permission decision (pgTAP clq19 catalogue scan).';

-- The sync trigger: a write of `roles` derives `role`; a legacy write of `role` alone (change_member_role, transfer_ownership,
-- fixtures) sets the set to that one role, which is what a single-role command means (an owner is always alone anyway).
CREATE FUNCTION private.roles_sync()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- No roles named (NULL or the empty default): the one role named.
        IF NEW.roles IS NULL OR cardinality(NEW.roles) = 0 THEN
            NEW.roles := CASE WHEN NEW.role IS NULL THEN NULL ELSE ARRAY[NEW.role] END;
        END IF;
    ELSIF NEW.roles IS NOT DISTINCT FROM OLD.roles AND NEW.role IS DISTINCT FROM OLD.role THEN
        NEW.roles := CASE WHEN NEW.role IS NULL THEN NULL ELSE ARRAY[NEW.role] END;
    END IF;
    NEW.roles := private.roles_normalize(NEW.roles);
    IF NEW.roles IS NOT NULL AND private.roles_valid(NEW.roles) THEN
        NEW.role := private.primary_role(NEW.roles);
    END IF;
    -- An invalid set is left for the CHECK constraints to refuse.
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.roles_sync() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.roles_sync() IS
    'CLQ-19: keeps `role` = the highest of `roles` on memberships and invitations (a write of roles wins; a legacy write of role alone sets roles to that one role).';

CREATE TRIGGER memberships_roles_sync
    BEFORE INSERT OR UPDATE OF role, roles ON public.memberships
    FOR EACH ROW EXECUTE FUNCTION private.roles_sync();

-- `roles` gets no column grant (the 000019 explicit-column pattern): REVOKE for clarity, nothing was granted.
REVOKE INSERT (roles), UPDATE (roles) ON public.memberships FROM anon, authenticated;

-- 3. invitations.roles -----------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.invitations ADD COLUMN roles text[];
UPDATE public.invitations SET roles = ARRAY[role];
ALTER TABLE public.invitations ALTER COLUMN roles SET NOT NULL;
ALTER TABLE public.invitations ALTER COLUMN roles SET DEFAULT '{}'::text[];
ALTER TABLE public.invitations
    ADD CONSTRAINT invitations_roles_valid CHECK (private.roles_valid(roles)),
    ADD CONSTRAINT invitations_role_is_primary CHECK (role = private.primary_role(roles));
COMMENT ON COLUMN public.invitations.roles IS
    'CLQ-19 (D9): the roles the invitee gets on acceptance (any of admin, doctor, nurse, receptionist; never owner for a new invitation). `role` is derived (the highest).';

CREATE TRIGGER invitations_roles_sync
    BEFORE INSERT OR UPDATE OF role, roles ON public.invitations
    FOR EACH ROW EXECUTE FUNCTION private.roles_sync();

-- Owner is never invitable (PO D4 point 3): refused on every new invitation, whoever writes it. Pending legacy rows are left
-- alone (they expire within 72 hours).
CREATE FUNCTION private.invitations_no_owner()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF 'owner' = ANY (NEW.roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.invitations_no_owner() FROM PUBLIC, anon, authenticated, service_role;
-- Named after invitations_roles_sync so it fires after it (BEFORE triggers run in name order) and sees the derived set.
CREATE TRIGGER invitations_zz_no_owner
    BEFORE INSERT ON public.invitations
    FOR EACH ROW EXECUTE FUNCTION private.invitations_no_owner();

REVOKE INSERT (roles), UPDATE (roles) ON public.invitations FROM anon, authenticated;
-- Readable where `role` is (invitations_select: staff:invite in the active clinic; token_hash stays ungranted).
GRANT SELECT (roles) ON public.invitations TO authenticated;

-- 4. set_member_roles: the role editor's command (D4, D6, D8) --------------------------------------------------------------------------------
-- D6: the work a doctor still has in the clinic, counted when doctor is removed (set_member_roles) and shown before a Make owner
-- (team_page): upcoming booked/confirmed/waiting visits, today's such visits whose time has passed, visits in consultation, and
-- today's walk-ins without a time. Invoker: under RLS in team_page, the definer's view in set_member_roles.
CREATE FUNCTION private.doctor_open_visits(p_tenant uuid, p_doctor uuid)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT count(*)::integer
      FROM public.visits v
     WHERE v.tenant_id = p_tenant AND v.doctor_id = p_doctor
       AND (v.status = 'in_consultation'
            OR (v.status IN ('booked', 'confirmed', 'waiting')
                AND (v.scheduled_at >= now()
                     OR public.tenant_local_date(p_tenant, coalesce(v.scheduled_at, v.created_at)) = public.tenant_local_date(p_tenant, now()))))
$$;
REVOKE ALL ON FUNCTION private.doctor_open_visits(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.doctor_open_visits(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION private.doctor_open_visits(uuid, uuid) IS
    'CLQ-19 D6: a doctor''s open work in the clinic (upcoming and today''s booked/confirmed/waiting visits, walk-ins of today without a time, visits in consultation); a count only.';

-- Owner or admin of the session's active, full clinic (staff:invite). Owner is never in the set and an owner row is never
-- edited here (OWNER_VIA_TRANSFER: ownership moves only through transfer_ownership). At least one role. The last active
-- admin cannot remove their own admin role (LAST_ADMIN), and the clinic keeps at least one active owner or admin; both are
-- counted under the per-clinic member-set lock. p_expected_roles is the set the editor showed (STALE_ROLES when another
-- device changed it meanwhile). No recent-auth step (PO D4 point 2 rejected). Audit staff.member.roles_changed.
CREATE FUNCTION public.set_member_roles(
    p_tenant_id uuid,
    p_membership_id uuid,
    p_roles text[],
    p_expected_roles text[],
    p_client_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_caller public.memberships;
    v_replay jsonb;
    v_target public.memberships;
    v_roles text[];
    v_expected text[];
    v_added text[];
    v_removed text[];
    v_future integer := 0;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The tenant is the session's active, full clinic; any other value reads as "not found".
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_caller
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND OR NOT authz.roles_have_permission(v_caller.roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_membership_id IS NULL THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_roles IS NOT NULL AND 'owner' = ANY (p_roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    v_roles := private.roles_normalize(p_roles);
    v_expected := private.roles_normalize(p_expected_roles);
    IF NOT private.roles_valid(v_roles) OR NOT private.roles_valid(v_expected) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.set_member_roles',
                                      private.command_request_hash(jsonb_build_object(
                                          'membership', p_membership_id, 'roles', to_jsonb(v_roles), 'expected', to_jsonb(v_expected))));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- Per-clinic lock first (the same order in every member-set command), then the rows.
    PERFORM private.lock_member_set(p_tenant_id);
    -- The caller is re-read under the lock: a concurrent removal or demotion of the caller is waited for.
    SELECT * INTO v_caller
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND OR NOT authz.roles_have_permission(v_caller.roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_target FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.id = p_membership_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_target.status <> 'active' THEN
        RAISE EXCEPTION 'MEMBER_NOT_ACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF 'owner' = ANY (v_target.roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    IF v_target.roles IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION 'STALE_ROLES' USING ERRCODE = 'P0001';
    END IF;

    SELECT coalesce(array_agg(r ORDER BY private.role_rank(r)), ARRAY[]::text[]) INTO v_added
      FROM unnest(v_roles) AS r WHERE NOT (r = ANY (v_target.roles));
    SELECT coalesce(array_agg(r ORDER BY private.role_rank(r)), ARRAY[]::text[]) INTO v_removed
      FROM unnest(v_target.roles) AS r WHERE NOT (r = ANY (v_roles));

    IF cardinality(v_added) = 0 AND cardinality(v_removed) = 0 THEN
        RETURN private.command_complete(p_tenant_id, p_client_request_id, jsonb_build_object(
            'membership_id', v_target.id, 'user_id', v_target.user_id, 'roles', to_jsonb(v_target.roles), 'role', v_target.role,
            'added', '[]'::jsonb, 'removed', '[]'::jsonb, 'future_visits', 0, 'changed', false, 'replayed', false));
    END IF;

    IF 'admin' = ANY (v_removed) THEN
        -- The last admin cannot remove their own admin role (CLQ-19 ticket, PO D4).
        IF v_target.user_id = v_uid AND NOT EXISTS (
            SELECT 1 FROM public.memberships m
             WHERE m.tenant_id = p_tenant_id AND m.status = 'active' AND m.id <> v_target.id AND 'admin' = ANY (m.roles)) THEN
            RAISE EXCEPTION 'LAST_ADMIN' USING ERRCODE = 'P0001';
        END IF;
        -- The clinic is never left without an active owner or admin.
        IF NOT EXISTS (
            SELECT 1 FROM public.memberships m
             WHERE m.tenant_id = p_tenant_id AND m.status = 'active' AND m.id <> v_target.id
               AND m.roles && ARRAY['owner', 'admin']::text[]) THEN
            RAISE EXCEPTION 'LAST_ADMIN' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    UPDATE public.memberships m SET roles = v_roles WHERE m.id = v_target.id;

    -- D6: removing doctor leaves the member's open work in place; the answer counts it for the warning.
    IF 'doctor' = ANY (v_removed) THEN
        v_future := private.doctor_open_visits(p_tenant_id, v_target.user_id);
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_caller.role, 'staff.member.roles_changed', 'membership', v_target.id,
            jsonb_build_object('target_user_id', v_target.user_id, 'from_roles', to_jsonb(v_target.roles), 'to_roles', to_jsonb(v_roles),
                               'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed))
            || CASE WHEN cardinality(v_caller.roles) > 1 THEN jsonb_build_object('actor_roles', to_jsonb(v_caller.roles)) ELSE '{}'::jsonb END);

    v_result := jsonb_build_object(
        'membership_id', v_target.id, 'user_id', v_target.user_id, 'roles', to_jsonb(v_roles), 'role', private.primary_role(v_roles),
        'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed), 'future_visits', v_future, 'changed', true, 'replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.set_member_roles(uuid, uuid, text[], text[], uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.set_member_roles(uuid, uuid, text[], text[], uuid) TO authenticated;
COMMENT ON FUNCTION public.set_member_roles(uuid, uuid, text[], text[], uuid) IS
    'CLQ-19 (D4, D6, D8): set a member''s roles (any non-empty set of admin, doctor, nurse, receptionist). Owner or admin of the active, full clinic; never owner (OWNER_VIA_TRANSFER); STALE_ROLES against p_expected_roles; LAST_ADMIN under the per-clinic lock; audit staff.member.roles_changed; answers {membership_id, user_id, roles, role, added, removed, future_visits, changed, replayed}.';

-- 5. invite_staff with a role list (D9) ------------------------------------------------------------------------------------------------------
-- The 000175 body with set semantics: "the same invitation" is the same role set. Owner is refused (OWNER_VIA_TRANSFER).
-- The approved invitation rules are kept: a set with admin is an owner's invitation and needs recent authentication.
CREATE FUNCTION public.invite_staff(p_tenant uuid, p_email text, p_roles text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_caller_role TEXT;
    v_email TEXT := lower(btrim(p_email));
    v_roles TEXT[];
    v_existing public.invitations;
    v_row public.invitations;
    v_replaced TEXT[];
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;

    v_caller_role := private.invitation_inviter_role(p_tenant);
    IF p_tenant IS NULL OR v_caller_role IS NULL THEN
        RAISE EXCEPTION 'STAFF_INVITE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF p_roles IS NOT NULL AND 'owner' = ANY (p_roles) THEN
        RAISE EXCEPTION 'OWNER_VIA_TRANSFER' USING ERRCODE = 'P0001';
    END IF;
    v_roles := private.roles_normalize(p_roles);
    IF NOT private.roles_valid(v_roles)
       OR v_email IS NULL OR char_length(v_email) > 254
       OR v_email !~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+\.[^@[:space:][:cntrl:]]+$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    IF 'admin' = ANY (v_roles) AND v_caller_role <> 'owner' THEN
        RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- 11-07b (D-11): an admin invitation grants the role when it is consumed: recent authentication first.
    IF 'admin' = ANY (v_roles) THEN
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
        IF v_existing.expires_at > now() AND v_existing.roles = v_roles THEN
            RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                      'role', v_existing.role, 'roles', to_jsonb(v_existing.roles));
        END IF;
        IF v_existing.expires_at > now() THEN
            -- 05-12 (M-REINVITE): a pending invitation for ANOTHER role set is replaced, never silently kept. Revoking an
            -- owner/admin invitation is owner-only, as in revoke_invitation.
            IF v_existing.roles && ARRAY['owner', 'admin']::text[] AND v_caller_role <> 'owner' THEN
                RAISE EXCEPTION 'OWNER_REQUIRED' USING ERRCODE = '42501';
            END IF;
            v_replaced := v_existing.roles;
        END IF;
        -- An expired, or replaced, pending invitation is revoked first; a new one follows.
        UPDATE public.invitations
           SET revoked_at = now(), revoked_by = v_uid, token_hash = NULL
         WHERE id = v_existing.id;
        IF v_replaced IS NOT NULL THEN
            PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invite_revoked', v_existing.id,
                jsonb_build_object('role', v_existing.role, 'roles', to_jsonb(v_existing.roles), 'token_version', v_existing.token_version,
                                   'replaced_by_role', private.primary_role(v_roles), 'replaced_by_roles', to_jsonb(v_roles)));
        END IF;
    END IF;

    INSERT INTO public.invitations (tenant_id, role, roles, invited_address, token_hash, expires_at, created_by)
    VALUES (p_tenant, private.primary_role(v_roles), v_roles, v_email, NULL, now() + interval '72 hours', v_uid)
    ON CONFLICT (tenant_id, lower(invited_address)) WHERE consumed_at IS NULL AND revoked_at IS NULL DO NOTHING
    RETURNING * INTO v_row;

    IF v_row.id IS NULL THEN
        -- A concurrent invite for the same address won: return it (its STORED roles), enqueue nothing.
        SELECT * INTO v_existing
          FROM public.invitations i
         WHERE i.tenant_id = p_tenant
           AND lower(i.invited_address) = v_email
           AND i.consumed_at IS NULL
           AND i.revoked_at IS NULL;
        RETURN jsonb_build_object('id', v_existing.id, 'expires_at', v_existing.expires_at, 'deduped', true,
                                  'role', v_existing.role, 'roles', to_jsonb(v_existing.roles));
    END IF;

    PERFORM private.invitation_enqueue_send(v_row.id, p_tenant, v_row.token_version);
    PERFORM private.invitation_audit(p_tenant, v_uid, v_caller_role, 'staff.invited', v_row.id,
        jsonb_build_object('role', v_row.role, 'roles', to_jsonb(v_row.roles), 'token_version', v_row.token_version)
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('replaced_role', private.primary_role(v_replaced), 'replaced_roles', to_jsonb(v_replaced)) END);

    RETURN jsonb_build_object('id', v_row.id, 'expires_at', v_row.expires_at, 'deduped', false, 'role', v_row.role,
                              'roles', to_jsonb(v_row.roles))
        || CASE WHEN v_replaced IS NULL THEN '{}'::jsonb
                ELSE jsonb_build_object('replaced_role', private.primary_role(v_replaced), 'replaced_roles', to_jsonb(v_replaced)) END;
END;
$$;
REVOKE ALL ON FUNCTION public.invite_staff(uuid, text, text[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.invite_staff(uuid, text, text[]) TO authenticated;
COMMENT ON FUNCTION public.invite_staff(uuid, text, text[]) IS
    'CLQ-19 (D9): AUTH-06 invitation with a role list (any non-empty set of admin, doctor, nurse, receptionist; owner refused: OWNER_VIA_TRANSFER). p_tenant = the session clinic with staff:invite; a set with admin is an owner''s invitation with recent authentication; one pending invitation per address (same set = deduped, another set replaces it); never returns a token.';

-- The legacy single-role signature (until the contract step): the same command with a one-role set; owner refused.
CREATE OR REPLACE FUNCTION public.invite_staff(p_tenant uuid, p_email text, p_role text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    IF private.invitation_inviter_role(p_tenant) IS NULL OR p_tenant IS NULL THEN
        RAISE EXCEPTION 'STAFF_INVITE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_role IS NULL OR p_role NOT IN ('owner', 'admin', 'doctor', 'receptionist', 'nurse') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN public.invite_staff(p_tenant, p_email, ARRAY[p_role]::text[]);
END;
$$;
COMMENT ON FUNCTION public.invite_staff(uuid, text, text) IS
    'Legacy (CLQ-19 expand): invite_staff(p_tenant, p_email, ARRAY[p_role]); owner refused (OWNER_VIA_TRANSFER). Dropped in the CLQ-19 contract step.';

-- 6. Union permissions in every SQL function that read a single role (CLQ-19 D11/D12; catalogue scan of a fresh reset) ---------------
-- authz.tenant_ids_with
CREATE OR REPLACE FUNCTION authz.tenant_ids_with(p_perm text)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT m.tenant_id
      FROM public.memberships m
     WHERE m.user_id = auth.uid()
       AND m.status = 'active'
       AND m.tenant_id IN (SELECT authz.full_tenant_ids())
       AND authz.roles_have_permission(m.roles, p_perm)
$function$;

-- authz.today_topic_allowed
CREATE OR REPLACE FUNCTION authz.today_topic_allowed(p_topic text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_tenant uuid;
BEGIN
    IF p_topic IS NULL OR auth.uid() IS NULL
       OR p_topic !~ '^today:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RETURN false;
    END IF;
    v_tenant := substr(p_topic, 7)::uuid;
    RETURN EXISTS (
        SELECT 1
          FROM public.memberships m
         WHERE m.user_id = auth.uid()
           AND m.tenant_id = v_tenant
           AND m.status = 'active'
           AND authz.roles_have_permission(m.roles, 'appointments:view')
           AND billing_internal.tenant_access_level(v_tenant, now()) = 'full'
    );
END;
$function$;

-- private.ai_gate
CREATE OR REPLACE FUNCTION private.ai_gate(p_feature text, p_visit_id uuid, OUT r_code text, OUT r_tenant uuid, OUT r_period text, OUT r_limit bigint)
 RETURNS record
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_active uuid;
    v_patient uuid;
    v_roles text[];
    v_quota_key text;
    v_units bigint;
    v_live bigint;
BEGIN
    SELECT k.quota_key INTO v_quota_key
      FROM public.entitlement_keys k
     WHERE k.key = p_feature AND k.kind = 'boolean' AND k.key LIKE 'ai.%';
    IF p_feature IS NULL OR NOT FOUND THEN
        RAISE EXCEPTION 'AI_FEATURE_UNKNOWN' USING ERRCODE = 'P0001';
    END IF;
    -- 05-12 (IND L-2): the limit comes from the feature's own quota key; an unmetered AI feature is refused.
    IF v_quota_key IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.entitlement_keys q WHERE q.key = v_quota_key AND q.kind = 'limit'
    ) THEN
        RAISE EXCEPTION 'AI_QUOTA_NOT_CONFIGURED' USING ERRCODE = 'P0001';
    END IF;

    r_code := 'forbidden';
    IF v_uid IS NULL OR p_visit_id IS NULL THEN
        RETURN;
    END IF;

    -- Tenant and patient from the visit; the visit's clinic must be the session's active clinic (R-42).
    v_active := authz.active_tenant_id();
    SELECT v.tenant_id, v.patient_id INTO r_tenant, v_patient FROM public.visits v WHERE v.id = p_visit_id;
    IF NOT FOUND OR v_active IS NULL OR r_tenant IS DISTINCT FROM v_active THEN
        r_tenant := NULL;
        RETURN;
    END IF;

    IF billing_internal.tenant_access_level(r_tenant, now()) IS DISTINCT FROM 'full' THEN
        r_code := 'locked';
        RETURN;
    END IF;

    SELECT m.roles INTO v_roles
      FROM public.memberships m
     WHERE m.tenant_id = r_tenant AND m.user_id = v_uid AND m.status = 'active';
    IF v_roles IS NULL OR NOT authz.roles_have_permission(v_roles, 'consultations:edit') THEN
        r_code := 'forbidden';
        RETURN;
    END IF;

    IF NOT coalesce((SELECT (ps.ai_features -> p_feature) = 'true'::jsonb FROM public.platform_settings ps WHERE ps.id), false) THEN
        r_code := 'killed';
        RETURN;
    END IF;

    IF NOT coalesce(billing_internal.has_entitlement(r_tenant, p_feature, now()), false) THEN
        r_code := 'not_entitled';
        RETURN;
    END IF;

    IF NOT coalesce((SELECT s.enabled FROM public.tenant_ai_settings s WHERE s.tenant_id = r_tenant), false) THEN
        r_code := 'not_opted_in';
        RETURN;
    END IF;

    IF coalesce((SELECT p.ai_processing_objected FROM public.patients p WHERE p.id = v_patient), false) THEN
        r_code := 'patient_objected';
        RETURN;
    END IF;

    -- 05-12 (H-AITZ): the period is independent of tenants.timezone.
    r_period := private.ai_period(r_tenant, now());
    r_limit := coalesce(billing_internal.entitlement_limit(r_tenant, v_quota_key, now()), 0);

    SELECT coalesce((SELECT u.units FROM public.ai_usage_monthly u
                      WHERE u.tenant_id = r_tenant AND u.period = r_period AND u.feature = p_feature), 0)
      INTO v_units;
    SELECT count(*) INTO v_live
      FROM public.ai_quota_reservations r
     WHERE r.tenant_id = r_tenant AND r.feature = p_feature AND r.period = r_period AND r.expires_at > now();
    r_code := CASE WHEN v_units + v_live >= r_limit THEN 'over_quota' ELSE 'ok' END;
END;
$function$;

-- private.ai_reservation_tenant
CREATE OR REPLACE FUNCTION private.ai_reservation_tenant()
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid := authz.active_tenant_id();
    v_roles text[];
BEGIN
    IF v_uid IS NOT NULL AND v_tenant IS NOT NULL THEN
        SELECT m.roles INTO v_roles
          FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.status = 'active';
    END IF;
    IF v_roles IS NULL OR NOT authz.roles_have_permission(v_roles, 'consultations:edit') THEN
        RAISE EXCEPTION 'AI_FORBIDDEN' USING ERRCODE = 'P0001';
    END IF;
    RETURN v_tenant;
END;
$function$;

-- private.api_principal
CREATE OR REPLACE FUNCTION private.api_principal(p_key_hash text, p_scope text, OUT o_code text, OUT o_tenant_id uuid, OUT o_key_id uuid, OUT o_user_id uuid)
 RETURNS record
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
    SELECT k.id, k.tenant_id, k.created_by, k.scopes, m.roles AS member_roles
      INTO v_key
      FROM public.api_keys k
      JOIN public.memberships m ON m.id = k.principal_membership_id
     WHERE k.key_hash = encode(extensions.digest(p_key_hash, 'sha256'), 'hex')
       AND k.revoked_at IS NULL
       AND k.expires_at > now()
       AND m.tenant_id = k.tenant_id
       AND m.user_id = k.created_by
       AND m.status = 'active';
    IF NOT FOUND OR NOT authz.roles_have_permission(v_key.member_roles, 'clinic:manage') THEN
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
$function$;

-- private.available_slots_core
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
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end
          FROM jsonb_array_elements(v_day -> 'shifts') s
    ),
    grid AS (
        SELECT DISTINCT
               ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
               ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end
          FROM shifts sh
         CROSS JOIN LATERAL generate_series(
               0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n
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

-- private.slot_conflicts
CREATE OR REPLACE FUNCTION private.slot_conflicts(p_tenant_id uuid, p_doctor_id uuid, p_start timestamp with time zone, p_duration_minutes integer, p_timezone text, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_sched jsonb;
    v_day jsonb;
    v_local timestamp;
    v_minute integer;
    v_shift jsonb;
    v_in_shift boolean := false;
    v_out text[] := ARRAY[]::text[];
    v_end timestamptz := p_start + make_interval(mins => p_duration_minutes);
BEGIN
    -- The doctor is an active clinician of the clinic (G-9).
    SELECT m.availability_schedule INTO v_sched
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    v_sched := private.effective_schedule(v_sched);

    -- 1. The doctor's working shifts, on the clinic-local weekday and time of day (a stored NULL reads as the default, G-3).
    v_local := p_start AT TIME ZONE p_timezone;
    v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM v_local)::integer];
    IF v_day IS NOT NULL AND coalesce((v_day ->> 'enabled')::boolean, false) THEN
        FOR v_shift IN SELECT s.value FROM jsonb_array_elements(v_day -> 'shifts') s LOOP
            IF v_minute >= (substr(v_shift ->> 'start', 1, 2)::integer * 60 + substr(v_shift ->> 'start', 4, 2)::integer)
               AND v_minute + p_duration_minutes <= (substr(v_shift ->> 'end', 1, 2)::integer * 60 + substr(v_shift ->> 'end', 4, 2)::integer) THEN
                v_in_shift := true;
                EXIT;
            END IF;
        END LOOP;
    END IF;
    IF NOT v_in_shift THEN
        v_out := array_append(v_out, 'off_duty');
    END IF;

    -- 2. Schedule blocks: the doctor's own and clinic-wide (doctor_id null).
    IF EXISTS (SELECT 1 FROM public.schedule_blocks b
                WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL)
                  AND b.start_time < v_end AND b.end_time > p_start) THEN
        v_out := array_append(v_out, 'blocked');
    END IF;

    -- 3. A booked visit of the doctor: the rows visits_no_double_booking (000063) keeps apart; the visit being moved is not one.
    IF EXISTS (SELECT 1 FROM public.visits v
                WHERE v.tenant_id = p_tenant_id AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
                  AND v.scheduled_at IS NOT NULL AND NOT v.is_overbooked AND v.status NOT IN ('cancelled', 'no_show')
                  AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
                  AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes) && tstzrange(p_start, v_end, '[)')) THEN
        v_out := array_append(v_out, 'taken');
    END IF;
    RETURN v_out;
END;
$function$;

-- private.doctor_day_off
CREATE OR REPLACE FUNCTION private.doctor_day_off(p_tenant_id uuid, p_doctor_id uuid, p_local_date date)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_local_date IS NULL THEN
        RETURN false;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule INTO v_sched
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN false;
    END IF;
    v_day := private.effective_schedule(v_sched) -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                                                     )[extract(isodow FROM p_local_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false)
       OR coalesce(jsonb_array_length(v_day -> 'shifts'), 0) = 0 THEN
        RETURN true;
    END IF;
    -- D3: an all-day block of the doctor or of the whole clinic that touches the clinic-local date.
    RETURN EXISTS (
        SELECT 1 FROM public.schedule_blocks b
         WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL) AND b.all_day
           AND b.start_time < ((p_local_date + 1)::timestamp AT TIME ZONE v_tz)
           AND b.end_time > (p_local_date::timestamp AT TIME ZONE v_tz));
END;
$function$;

-- private.doctor_day_shifts
CREATE OR REPLACE FUNCTION private.doctor_day_shifts(p_tenant_id uuid, p_doctor_id uuid, p_local_date date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT coalesce((
        SELECT jsonb_agg(jsonb_build_object('start', s.value ->> 'start', 'end', s.value ->> 'end') ORDER BY s.value ->> 'start')
          FROM public.memberships m
         CROSS JOIN LATERAL (SELECT private.effective_schedule(m.availability_schedule)
                                    -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                                       )[extract(isodow FROM p_local_date)::integer] AS d) x
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN coalesce((x.d ->> 'enabled')::boolean, false)
                                                      THEN coalesce(x.d -> 'shifts', '[]'::jsonb) ELSE '[]'::jsonb END) s
         WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
           AND authz.roles_have_permission(m.roles, 'consultations:edit')), '[]'::jsonb)
$function$;

-- private.visit_outside_hours
CREATE OR REPLACE FUNCTION private.visit_outside_hours(p_tenant_id uuid, p_doctor_id uuid, p_start timestamp with time zone, p_duration_minutes integer)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_day jsonb;
    v_local timestamp;
    v_minute integer;
    v_shift jsonb;
    v_in_shift boolean := false;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_start IS NULL OR p_duration_minutes IS NULL THEN
        RETURN false;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule INTO v_sched
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    -- Not an active clinician: no answer to give (the commands raise DOCTOR_NOT_FOUND themselves).
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN false;
    END IF;
    v_sched := private.effective_schedule(v_sched);

    -- The shift test of private.slot_conflicts step 1, unchanged (clinic-local weekday and minutes).
    v_local := p_start AT TIME ZONE v_tz;
    v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM v_local)::integer];
    IF v_day IS NOT NULL AND coalesce((v_day ->> 'enabled')::boolean, false) THEN
        FOR v_shift IN SELECT s.value FROM jsonb_array_elements(v_day -> 'shifts') s LOOP
            IF v_minute >= (substr(v_shift ->> 'start', 1, 2)::integer * 60 + substr(v_shift ->> 'start', 4, 2)::integer)
               AND v_minute + p_duration_minutes <= (substr(v_shift ->> 'end', 1, 2)::integer * 60 + substr(v_shift ->> 'end', 4, 2)::integer) THEN
                v_in_shift := true;
                EXIT;
            END IF;
        END LOOP;
    END IF;
    RETURN NOT v_in_shift;
END;
$function$;

-- private.step_create_visit
CREATE OR REPLACE FUNCTION private.step_create_visit(p_tenant_id uuid, p_patient_id uuid, p_doctor_id uuid, p_origin text, p_scheduled_at timestamp with time zone, p_duration_minutes integer, p_reason text, p_overbooked boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_reason text := NULLIF(btrim(p_reason), '');
    v_id uuid;
    v_overbooked boolean;
    v_outside boolean;
    v_meta jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_origin IS NULL OR p_origin NOT IN ('scheduled', 'walk_in')
       OR (p_origin = 'scheduled' AND p_scheduled_at IS NULL)
       OR p_duration_minutes IS NULL OR p_duration_minutes NOT BETWEEN 5 AND 480
       OR char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The patient and the doctor must belong to the clinic (the FKs and RLS do not check this: P0-13). A removed or
    -- suspended member cannot be given new work; a soft-deleted or erased patient gets no new visit (AR-L6).
    PERFORM 1 FROM public.patients p
     WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 000099 (G-9): the doctor is an active clinician (a role that holds consultations:edit: owner, doctor), not any member.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.visits (tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at,
                               estimated_duration_minutes, reason_for_visit, is_overbooked, created_by)
    VALUES (
        p_tenant_id, p_patient_id, p_doctor_id, p_origin,
        CASE WHEN p_origin = 'walk_in' THEN 'waiting' ELSE 'booked' END,
        CASE WHEN p_origin = 'walk_in' THEN NULL ELSE p_scheduled_at END,
        p_duration_minutes, v_reason, coalesce(p_overbooked, false), v_uid
    )
    RETURNING id, is_overbooked, booked_outside_hours INTO v_id, v_overbooked, v_outside;

    v_meta := jsonb_build_object('origin_type', p_origin, 'fields_changed', jsonb_build_array('created'));
    IF p_origin = 'scheduled' THEN
        -- 000196 (L-2): the override outcome of the booking.
        v_meta := v_meta || jsonb_build_object('is_overbooked', v_overbooked, 'booked_outside_hours', v_outside);
    END IF;
    PERFORM private.log_command_audit(p_tenant_id, 'visit.create', 'visit', v_id, v_meta);
    RETURN v_id;
END;
$function$;

-- private.slot_board_core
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
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end
          FROM jsonb_array_elements(v_day -> 'shifts') s
    ),
    grid AS (
        SELECT DISTINCT
               ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
               ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end
          FROM shifts sh
         CROSS JOIN LATERAL generate_series(
               0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n
    ),
    -- The slot's range is built for every slot (not only when a visit is compared), so a slot whose end is before its start (a shift
    -- across the spring-forward gap) raises 22000 exactly as available_slots_core does (schedule_range.test.sql case 19).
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

-- public.register_and_book
CREATE OR REPLACE FUNCTION public.register_and_book(p_tenant_id uuid, p_patient_id uuid, p_new_patient jsonb, p_doctor_id uuid, p_scheduled_at timestamp with time zone, p_duration_minutes integer, p_overbook boolean, p_client_request_id uuid, p_reason text DEFAULT NULL::text, p_override_off_duty boolean DEFAULT false, p_override_block boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_new jsonb := CASE WHEN p_new_patient IS NULL OR jsonb_typeof(p_new_patient) = 'null' THEN NULL ELSE p_new_patient END;
    v_overbook boolean := coalesce(p_overbook, false);
    v_off_duty_ok boolean := coalesce(p_override_off_duty, false);
    v_block_ok boolean := coalesce(p_override_block, false);
    v_replay jsonb;
    v_tz text;
    v_conflicts text[] := ARRAY[]::text[];
    v_off_duty boolean := false;
    v_overbooked boolean;
    v_patient_id uuid := p_patient_id;
    v_visit_id uuid;
    v_attempt integer := 0;
    v_message jsonb;
    v_result jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then appointments:edit there (plus patients:edit when a patient is registered).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit')
       OR (v_new IS NOT NULL AND NOT public.has_permission(p_tenant_id, 'patients:edit')) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF (p_patient_id IS NULL) = (v_new IS NULL) OR p_doctor_id IS NULL OR p_scheduled_at IS NULL
       OR p_duration_minutes IS NULL OR p_duration_minutes NOT BETWEEN 5 AND 480 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF v_new IS NOT NULL THEN
        v_new := private.patient_input_normalize(v_new);
    END IF;

    -- 3. Claim.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.register_and_book',
        private.command_request_hash(jsonb_build_object('patient', p_patient_id, 'new', v_new, 'doctor', p_doctor_id,
                               'at', extract(epoch FROM p_scheduled_at)::text, 'duration', p_duration_minutes,
                               'overbook', v_overbook, 'reason', NULLIF(btrim(p_reason), ''),
                               'off_duty_ok', v_off_duty_ok, 'block_ok', v_block_ok))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. References, then the slot (unless overbooked): a refusal here writes nothing, and no patient is registered.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_patient_id IS NOT NULL THEN
        PERFORM 1 FROM public.patients p
         WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;

    -- 000196 (CLQ-9, 6.1, 6.2): the conflicts are always computed (DOCTOR_NOT_FOUND for a non-clinician), and the doctor's day off
    -- (a weekly day off or an all-day block, D1/D3) refuses the booking whatever the flags. Nothing has been written yet.
    v_conflicts := private.slot_conflicts(p_tenant_id, p_doctor_id, p_scheduled_at, p_duration_minutes, v_tz);
    IF private.doctor_day_off(p_tenant_id, p_doctor_id, (p_scheduled_at AT TIME ZONE v_tz)::date) THEN
        RAISE EXCEPTION 'SLOT_DAY_OFF' USING ERRCODE = 'P0001';
    END IF;
    -- 000099 (G-1, kept): unless p_overbook, off duty, blocked and taken are evaluated independently and each override clears
    -- only its own conflict (an override never hides a block or a taken slot).
    IF NOT v_overbook THEN
        v_off_duty := 'off_duty' = ANY (v_conflicts);
        IF v_off_duty AND NOT v_off_duty_ok THEN
            RAISE EXCEPTION 'SLOT_OFF_DUTY' USING ERRCODE = 'P0001';
        ELSIF 'blocked' = ANY (v_conflicts) AND NOT v_block_ok THEN
            RAISE EXCEPTION 'SLOT_BLOCKED' USING ERRCODE = 'P0001';
        ELSIF 'taken' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000196 (D2, 6.4): overbooked means "really shares its slot"; an outside-hours booking holds its own time (the trigger marks it).
    v_overbooked := v_overbook AND 'taken' = ANY (v_conflicts);

    -- 5. Writes: patient (when new), the scheduled visit, the booking message, in one transaction.
    IF v_new IS NOT NULL THEN
        v_patient_id := private.step_create_patient(p_tenant_id, v_new);
    END IF;

    -- Two concurrent inserts of conflicting slots can each find the other's uncommitted row while checking
    -- visits_no_double_booking; PostgreSQL then aborts one as a deadlock (40P01) instead of 23P01. The other goes on, so
    -- one retry answers definitively: 23P01 (taken) or the booking itself. Both end as SLOT_TAKEN for the loser.
    LOOP
        v_attempt := v_attempt + 1;
        BEGIN
            v_visit_id := private.step_create_visit(p_tenant_id, v_patient_id, p_doctor_id, 'scheduled', p_scheduled_at,
                                                    p_duration_minutes, p_reason, v_overbooked);
            EXIT;
        EXCEPTION
            WHEN exclusion_violation THEN
                -- 000196 (CLQ-9, 6.5): a concurrent booking took the slot after the check. The user confirmed overbooking, so the
                -- write is retried once as overbooked (outside visits_no_double_booking); otherwise the slot is taken.
                IF v_overbook AND NOT v_overbooked AND v_attempt < 3 THEN
                    v_overbooked := true;
                ELSE
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
            WHEN deadlock_detected THEN
                IF v_attempt >= 3 THEN
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
        END;
    END LOOP;

    v_message := private.step_enqueue_booking_message(p_tenant_id, v_visit_id, v_patient_id, p_doctor_id, p_scheduled_at, v_tz);

    v_result := jsonb_build_object(
        'patient_id', v_patient_id,
        'patient_created', v_new IS NOT NULL,
        'visit_id', v_visit_id,
        'message_enqueued', coalesce((v_message ->> 'enqueued')::boolean, false),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

-- public.reschedule_visit
CREATE OR REPLACE FUNCTION public.reschedule_visit(p_tenant_id uuid, p_visit_id uuid, p_new_scheduled_at timestamp with time zone, p_client_request_id uuid, p_doctor_id uuid DEFAULT NULL::uuid, p_duration_minutes integer DEFAULT NULL::integer, p_overbook boolean DEFAULT false, p_override_off_duty boolean DEFAULT false, p_override_block boolean DEFAULT false, p_notify boolean DEFAULT false, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_row_version bigint;
    v_uid uuid := auth.uid();
    v_overbook boolean := coalesce(p_overbook, false);
    v_off_duty_ok boolean := coalesce(p_override_off_duty, false);
    v_block_ok boolean := coalesce(p_override_block, false);
    v_notify boolean := coalesce(p_notify, false);
    v_replay jsonb;
    v_visit record;
    v_tz text;
    v_doctor uuid;
    v_duration integer;
    v_conflicts text[] := ARRAY[]::text[];
    v_off_duty boolean := false;
    v_overbooked boolean;
    v_outside boolean;
    v_attempt integer := 0;
    v_message jsonb := jsonb_build_object('enqueued', false);
    v_patient record;
    v_result jsonb;
BEGIN
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then appointments:edit there.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_visit_id IS NULL OR p_new_scheduled_at IS NULL
       OR (p_duration_minutes IS NOT NULL AND p_duration_minutes NOT BETWEEN 5 AND 480) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.reschedule_visit',
        private.command_request_hash(jsonb_build_object('visit', p_visit_id, 'at', extract(epoch FROM p_new_scheduled_at)::text,
                                                        'doctor', p_doctor_id, 'duration', p_duration_minutes,
                                                        'overbook', v_overbook, 'off_duty_ok', v_off_duty_ok,
                                                        'block_ok', v_block_ok, 'notify', v_notify))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock the visit (commands on one visit run one after the other) and decide.
    SELECT v.status, v.scheduled_at, v.doctor_id, v.estimated_duration_minutes, v.patient_id, v.metadata, v.row_version
      INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_version IS NOT NULL AND v_visit.row_version IS DISTINCT FROM p_expected_version THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    -- Booked, confirmed, or a no-show that is rebooked (R-7). A waiting, in-consultation, completed or cancelled visit is not moved.
    IF v_visit.status NOT IN ('booked', 'confirmed', 'no_show') THEN
        RAISE EXCEPTION 'VISIT_NOT_RESCHEDULABLE' USING ERRCODE = 'P0001';
    END IF;
    IF p_new_scheduled_at <= now() THEN
        RAISE EXCEPTION 'SLOT_IN_PAST' USING ERRCODE = 'P0001';
    END IF;
    v_doctor := coalesce(p_doctor_id, v_visit.doctor_id);
    v_duration := coalesce(p_duration_minutes, v_visit.estimated_duration_minutes, 15);
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;

    -- 5. The slot (unless overbooked): off duty, blocked and taken are evaluated independently, the visit never conflicts
    --    with itself, and each override clears only its own conflict (as register_and_book, 000099 G-1). A doctor who is not an
    --    active clinician is DOCTOR_NOT_FOUND (inside slot_conflicts; checked here too for an overbooked move).
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_doctor AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 000196 (CLQ-9, 6.1, 6.2): the conflicts are always computed (DOCTOR_NOT_FOUND for a non-clinician), and the doctor's day off
    -- (a weekly day off or an all-day block, D1/D3) refuses the booking whatever the flags. Nothing has been written yet.
    v_conflicts := private.slot_conflicts(p_tenant_id, v_doctor, p_new_scheduled_at, v_duration, v_tz, p_visit_id);
    IF private.doctor_day_off(p_tenant_id, v_doctor, (p_new_scheduled_at AT TIME ZONE v_tz)::date) THEN
        RAISE EXCEPTION 'SLOT_DAY_OFF' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_overbook THEN
        v_off_duty := 'off_duty' = ANY (v_conflicts);
        IF v_off_duty AND NOT v_off_duty_ok THEN
            RAISE EXCEPTION 'SLOT_OFF_DUTY' USING ERRCODE = 'P0001';
        ELSIF 'blocked' = ANY (v_conflicts) AND NOT v_block_ok THEN
            RAISE EXCEPTION 'SLOT_BLOCKED' USING ERRCODE = 'P0001';
        ELSIF 'taken' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000196 (D2, 6.4): overbooked means "really shares its slot"; an outside-hours move holds its own time (the trigger marks it).
    v_overbooked := v_overbook AND 'taken' = ANY (v_conflicts);

    -- 6. Write: the new time, doctor and duration, status back to booked (the confirmation is cleared; a no-show is rebooked).
    --    Two moves into one slot: the loser's UPDATE waits on the exclusion constraint, then fails with 23P01 (or a deadlock that
    --    survives one retry): SLOT_TAKEN.
    LOOP
        v_attempt := v_attempt + 1;
        BEGIN
            UPDATE public.visits
               SET scheduled_at = p_new_scheduled_at,
                   doctor_id = v_doctor,
                   estimated_duration_minutes = v_duration,
                   is_overbooked = v_overbooked,
                   status = 'booked',
                   metadata = coalesce(metadata, '{}'::jsonb) - 'clinic_confirmed' - 'confirmed_at' - 'confirmed_by'
                              - 'confirmed_via' - 'patient_confirmed',
                   updated_at = now()
             WHERE id = p_visit_id AND tenant_id = p_tenant_id
            RETURNING booked_outside_hours INTO v_outside;
            EXIT;
        EXCEPTION
            WHEN exclusion_violation THEN
                -- 000196 (CLQ-9, 6.5): a concurrent booking took the slot after the check. The user confirmed overbooking, so the
                -- write is retried once as overbooked (outside visits_no_double_booking); otherwise the slot is taken.
                IF v_overbook AND NOT v_overbooked AND v_attempt < 3 THEN
                    v_overbooked := true;
                ELSE
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
            WHEN deadlock_detected THEN
                IF v_attempt >= 3 THEN
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
        END;
    END LOOP;

    PERFORM private.log_command_audit(p_tenant_id, 'visit.reschedule', 'visit', p_visit_id,
        jsonb_build_object(
            'old_status', v_visit.status, 'new_status', 'booked', 'is_overbooked', v_overbooked,
            'booked_outside_hours', v_outside,
            'old_scheduled_at', to_char(v_visit.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'new_scheduled_at', to_char(p_new_scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));

    -- 7. The patient's message and the webhook event, in the same transaction.
    IF v_notify THEN
        SELECT p.full_name INTO v_patient FROM public.patients p WHERE p.id = v_visit.patient_id AND p.tenant_id = p_tenant_id;
        v_message := private.step_enqueue_visit_message(
            p_tenant_id, p_visit_id, v_visit.patient_id, 'appointment_rescheduled',
            jsonb_build_object(
                'patient_name', left(coalesce(NULLIF(btrim(v_patient.full_name), ''), 'Patient'), 200),
                'doctor_name', left(private.doctor_display_name(p_tenant_id, v_doctor), 200),
                'new_date_time', to_char(p_new_scheduled_at AT TIME ZONE v_tz, 'FMDD Mon YYYY, FMHH12:MI am')),
            'appointment_rescheduled:' || p_visit_id::text || ':' || extract(epoch FROM p_new_scheduled_at)::bigint::text);
    END IF;
    PERFORM public.enqueue_webhook_event(p_tenant_id, 'appointment.rescheduled', p_visit_id);

    SELECT v.row_version INTO v_row_version FROM public.visits v WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    v_result := jsonb_build_object(
        'visit_id', p_visit_id,
        'row_version', v_row_version,
        'is_overbooked', v_overbooked,
        'message_enqueued', coalesce((v_message ->> 'enqueued')::boolean, false),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

-- public.slot_board
CREATE OR REPLACE FUNCTION public.slot_board(p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_tenant uuid := (SELECT authz.full_tenant_ids() LIMIT 1);
    v_day_off boolean;
BEGIN
    IF v_tenant IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(v_tenant, 'appointments:view') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Not a clinician of the session's clinic (another clinic's doctor id included): the same answer as an empty slot list.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND THEN
        RETURN jsonb_build_object('day_off', false, 'shifts', '[]'::jsonb, 'slots', '[]'::jsonb);
    END IF;
    v_day_off := private.doctor_day_off(v_tenant, p_doctor_id, p_date);
    RETURN jsonb_build_object(
        'day_off', v_day_off,
        'shifts', private.doctor_day_shifts(v_tenant, p_doctor_id, p_date),
        'slots', CASE WHEN v_day_off THEN '[]'::jsonb ELSE (
            SELECT coalesce(jsonb_agg(jsonb_build_object('start', c.slot_start, 'end', c.slot_end, 'booked', c.booked, 'held', c.held)
                                      ORDER BY c.slot_start), '[]'::jsonb)
              FROM private.slot_board_core(v_tenant, p_doctor_id, p_date, p_exclude_visit_id) c) END);
END;
$function$;

-- public.add_to_waitlist
CREATE OR REPLACE FUNCTION public.add_to_waitlist(p_tenant_id uuid, p_patient_id uuid, p_target_date date, p_client_request_id uuid, p_doctor_id uuid DEFAULT NULL::uuid, p_time_window text DEFAULT NULL::text, p_priority integer DEFAULT 0, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_window text := NULLIF(btrim(p_time_window), '');
    v_notes text := NULLIF(btrim(p_notes), '');
    v_priority integer := coalesce(p_priority, 0);
    v_replay jsonb;
    v_entry_id uuid;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_patient_id IS NULL OR p_target_date IS NULL OR v_priority NOT BETWEEN 0 AND 10
       OR char_length(v_window) > 100 OR char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.add_to_waitlist',
        private.command_request_hash(jsonb_build_object('patient', p_patient_id, 'date', p_target_date, 'doctor', p_doctor_id,
                                                        'window', v_window, 'priority', v_priority, 'notes', v_notes))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- The patient and the doctor must belong to the clinic (P0-13: the FKs and RLS do not check this).
    PERFORM 1 FROM public.patients p
     WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_doctor_id IS NOT NULL THEN
        PERFORM 1 FROM public.memberships m
         WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
           AND authz.roles_have_permission(m.roles, 'consultations:edit');
        IF NOT FOUND THEN
            RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;

    INSERT INTO public.waitlist_entries (tenant_id, patient_id, doctor_id, target_date, time_window, priority, notes, status, created_by)
    VALUES (p_tenant_id, p_patient_id, p_doctor_id, p_target_date, v_window, v_priority, v_notes, 'waiting', v_uid)
    RETURNING id INTO v_entry_id;
    PERFORM private.log_command_audit(p_tenant_id, 'waitlist.add', 'waitlist', v_entry_id,
                                      jsonb_build_object('target_date', p_target_date::text, 'priority', v_priority));

    v_result := jsonb_build_object('entry_id', v_entry_id, 'replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$;

-- public.api_v1_slots
CREATE OR REPLACE FUNCTION public.api_v1_slots(p_key_hash text, p_doctor_id uuid, p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
           AND authz.roles_have_permission(m.roles, 'consultations:edit')) THEN
        PERFORM private.api_usage_error(v_p.o_tenant_id, v_p.o_key_id);
        RETURN private.api_v1_answer('NOT_FOUND');
    END IF;

    WITH doctors AS (
        SELECT m.user_id, private.doctor_display_name(m.tenant_id, m.user_id) AS display_name
          FROM public.memberships m
         WHERE m.tenant_id = v_p.o_tenant_id AND m.status = 'active'
           AND authz.roles_have_permission(m.roles, 'consultations:edit')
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
$function$;

-- private.patients_ai_objection_audit
CREATE OR REPLACE FUNCTION private.patients_ai_objection_audit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_role text;
    v_roles text[];
BEGIN
    IF TG_OP = 'INSERT' AND NOT NEW.ai_processing_objected THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.ai_processing_objected IS NOT DISTINCT FROM OLD.ai_processing_objected THEN
        RETURN NULL;
    END IF;
    IF v_uid IS NOT NULL THEN
        SELECT m.role, m.roles INTO v_role, v_roles
          FROM public.memberships m
         WHERE m.tenant_id = NEW.tenant_id AND m.user_id = v_uid AND m.status = 'active';
        -- AI §4.6: the objection is editable by the doctor or the receptionist; clearing it is the DPDP-relevant change.
        -- CTO ruling 2026-11-15 (000094): an owner who holds every permission of the doctor role (a practising owner)
        -- may clear it too. Admins and nurses may not. CLQ-19 (D11): a member holding doctor or receptionist among their roles may.
        IF TG_OP = 'UPDATE' AND NOT NEW.ai_processing_objected
           AND NOT coalesce(v_roles && ARRAY['doctor', 'receptionist']::text[], false)
           AND NOT (coalesce('owner' = ANY (v_roles), false) AND NOT EXISTS (
                   SELECT 1
                     FROM unnest(authz.permission_keys()) AS k(perm)
                    WHERE authz.role_has_permission('doctor', k.perm)
                      AND NOT authz.roles_have_permission(v_roles, k.perm))) THEN
            RAISE EXCEPTION 'AI_OBJECTION_CLEAR_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
    END IF;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, action, entity_type, entity_id, metadata)
    VALUES (NEW.tenant_id, v_uid, coalesce(v_role, 'system'), CASE WHEN v_uid IS NULL THEN 'system' ELSE 'user' END,
            CASE WHEN NEW.ai_processing_objected THEN 'patient.ai_objection.set' ELSE 'patient.ai_objection.cleared' END,
            'patient', NEW.id, '{}'::jsonb);
    RETURN NULL;
END;
$function$;

-- private.referrals_directory_consent_guard
CREATE OR REPLACE FUNCTION private.referrals_directory_consent_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_target_changed BOOLEAN;
    v_clinical BOOLEAN;
BEGIN
    -- a. Actor columns (user path).
    IF v_uid IS NOT NULL THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.referring_doctor_id IS DISTINCT FROM v_uid
               OR (NEW.closed_by IS NOT NULL AND NEW.closed_by <> v_uid) THEN
                RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
            END IF;
        ELSIF NEW.referring_doctor_id IS DISTINCT FROM OLD.referring_doctor_id
              OR (NEW.closed_by IS DISTINCT FROM OLD.closed_by AND NEW.closed_by IS NOT NULL AND NEW.closed_by <> v_uid) THEN
            RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
    END IF;

    v_target_changed := TG_OP = 'INSERT'
        OR NEW.target_tenant_id IS DISTINCT FROM OLD.target_tenant_id
        OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id;

    -- d. A listed target clinic other than the referral's own (000062).
    IF NEW.target_tenant_id IS NOT NULL AND v_target_changed THEN
        IF NEW.target_tenant_id = NEW.tenant_id
           OR NOT EXISTS (
               SELECT 1
               FROM public.tenants t
               WHERE t.id = NEW.target_tenant_id
                 AND t.referral_directory_listed
           ) THEN
            RAISE EXCEPTION 'REFERRAL_TARGET_NOT_LISTED' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- b. The target doctor practises in the target clinic: an ACTIVE member there (05-12, IND L-7).
    IF NEW.target_doctor_id IS NOT NULL
       AND (v_target_changed OR NEW.target_doctor_id IS DISTINCT FROM OLD.target_doctor_id) THEN
        IF NEW.target_tenant_id IS NULL
           OR NOT EXISTS (
               SELECT 1
               FROM public.memberships m
               WHERE m.tenant_id = NEW.target_tenant_id
                 AND m.user_id = NEW.target_doctor_id
                 AND m.status = 'active'
                 AND authz.roles_have_permission(m.roles, 'consultations:edit')
           ) THEN
            RAISE EXCEPTION 'REFERRAL_TARGET_DOCTOR_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- c. Consent covers every clinical field the target clinic reads.
    IF TG_OP = 'INSERT'
       OR v_target_changed
       OR NEW.patient_consents_history_sharing IS DISTINCT FROM OLD.patient_consents_history_sharing
       OR NEW.consented_history_snapshot IS DISTINCT FROM OLD.consented_history_snapshot
       OR NEW.clinical_summary IS DISTINCT FROM OLD.clinical_summary
       OR NEW.provisional_diagnosis IS DISTINCT FROM OLD.provisional_diagnosis
       OR NEW.active_medications_snapshot IS DISTINCT FROM OLD.active_medications_snapshot
       OR NEW.investigations_advised IS DISTINCT FROM OLD.investigations_advised THEN

        IF NEW.consented_history_snapshot IS NOT NULL
           AND jsonb_typeof(NEW.consented_history_snapshot) <> 'null'
           AND NEW.patient_consents_history_sharing IS NOT TRUE THEN
            RAISE EXCEPTION 'REFERRAL_CONSENT_REQUIRED' USING ERRCODE = 'P0001';
        END IF;

        v_clinical := NULLIF(btrim(NEW.clinical_summary), '') IS NOT NULL
            OR NULLIF(btrim(NEW.provisional_diagnosis), '') IS NOT NULL
            OR (NEW.active_medications_snapshot IS NOT NULL
                AND NEW.active_medications_snapshot NOT IN ('null'::jsonb, '[]'::jsonb, '{}'::jsonb))
            OR coalesce(cardinality(NEW.investigations_advised), 0) > 0;

        IF NEW.target_tenant_id IS NOT NULL AND v_clinical AND NEW.patient_consents_history_sharing IS NOT TRUE THEN
            RAISE EXCEPTION 'REFERRAL_CONSENT_REQUIRED' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;

-- public.log_audit
CREATE OR REPLACE FUNCTION public.log_audit(p_tenant uuid, p_action text, p_entity_type text, p_entity_id uuid, p_metadata jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    v_role TEXT;
    v_roles TEXT[];
    v_id BIGINT;
    v_metadata JSONB;
    v_key TEXT;
    v_value JSONB;
BEGIN
    IF v_uid IS NULL OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM authz.active_tenant_id() THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;

    SELECT m.role, m.roles INTO v_role, v_roles
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant
       AND m.user_id = v_uid;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;

    IF p_action IS NULL OR p_action !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$' OR char_length(p_action) > 100
       OR p_entity_type IS NULL OR p_entity_type !~ '^[a-z][a-z0-9_]{0,49}$'
       OR (p_metadata IS NOT NULL AND (jsonb_typeof(p_metadata) <> 'object' OR octet_length(p_metadata::text) > 4096)) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- Actions (INT L-5). Reserved prefixes first, so a planted dpdp./auth./billing./ops. event is a refusal, not a typo.
    IF p_action ~ '^(dpdp|auth|billing|ops)\.' THEN
        IF p_action = 'dpdp.data_export' AND authz.roles_have_permission(v_roles, 'exports:create') THEN
            NULL;
        ELSIF p_action = 'dpdp.patient_erasure'
              AND authz.roles_have_permission(v_roles, 'patients:edit')
              AND p_entity_type = 'patient'
              AND EXISTS (
                  SELECT 1
                    FROM public.patients pt
                   WHERE pt.tenant_id = p_tenant
                     AND pt.id = p_entity_id
                     AND pt.is_deleted
              ) THEN
            NULL;
        ELSE
            RAISE EXCEPTION 'AUDIT_ACTION_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
    ELSIF NOT (p_action = ANY (private.audit_client_actions())) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'invoice.payment_recorded'
       AND coalesce(current_setting('clinicos.record_payment_id', true), '') = '' THEN
        RAISE EXCEPTION 'AUDIT_ACTION_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- Metadata: allow-listed keys, bounded scalar values.
    v_metadata := CASE WHEN p_metadata IS NULL THEN NULL ELSE p_metadata - 'system_actor' END;
    IF v_metadata IS NOT NULL THEN
        IF (SELECT count(*) FROM jsonb_object_keys(v_metadata)) > 20 THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        FOR v_key, v_value IN SELECT e.key, e.value FROM jsonb_each(v_metadata) e LOOP
            IF NOT (v_key = ANY (private.audit_metadata_keys())) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
            IF jsonb_typeof(v_value) = 'array' THEN
                IF jsonb_array_length(v_value) > 50
                   OR EXISTS (
                       SELECT 1
                         FROM jsonb_array_elements(v_value) a(el)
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
    VALUES (p_tenant, v_uid, v_role, 'user', NULL, p_action, p_entity_type, p_entity_id, v_metadata)
    RETURNING id INTO v_id;

    RETURN v_id;
END;
$function$;

-- public.remove_member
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
    v_caller_roles TEXT[];
    v_reason TEXT := NULLIF(btrim(p_reason), '');
    v_full UUID;
    v_lock_tenant UUID;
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
    -- CLQ-19: the per-clinic member-set lock comes before the row lock (the order of every member-set command). A
    -- membership's clinic never changes, so it is read first without a lock.
    SELECT m.tenant_id INTO v_lock_tenant FROM public.memberships m WHERE m.id = p_membership_id;
    IF v_lock_tenant IS NOT NULL AND v_lock_tenant IN (v_full, v_active) THEN
        PERFORM private.lock_member_set(v_lock_tenant);
    END IF;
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

    SELECT m.role, m.roles INTO v_caller_role, v_caller_roles
      FROM public.memberships m
     WHERE m.tenant_id = v_target.tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.roles_have_permission(v_caller_roles, 'staff:invite') THEN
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

-- public.suspend_member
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
    v_caller_roles text[];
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
    SELECT m.role, m.roles INTO v_caller_role, v_caller_roles
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.roles_have_permission(v_caller_roles, 'staff:invite') THEN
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

    -- CLQ-19: the per-clinic member-set lock first, then the caller is read again under it (a concurrent demotion or
    -- removal of the caller is waited for), as set_member_roles and remove_member.
    PERFORM private.lock_member_set(p_tenant_id);
    v_caller_role := NULL;
    SELECT m.role, m.roles INTO v_caller_role, v_caller_roles
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.roles_have_permission(v_caller_roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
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

-- public.reactivate_member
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
    v_caller_roles text[];
    v_replay jsonb;
    v_target public.memberships;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT m.role, m.roles INTO v_caller_role, v_caller_roles
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.roles_have_permission(v_caller_roles, 'staff:invite') THEN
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

    -- CLQ-19: the per-clinic member-set lock first, then the caller is read again under it (as suspend_member).
    PERFORM private.lock_member_set(p_tenant_id);
    v_caller_role := NULL;
    SELECT m.role, m.roles INTO v_caller_role, v_caller_roles
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF v_caller_role IS NULL OR NOT authz.roles_have_permission(v_caller_roles, 'staff:invite') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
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

-- public.today_board
CREATE OR REPLACE FUNCTION public.today_board(p_tenant_id uuid, p_mode text, p_doctor_id uuid DEFAULT NULL::uuid, p_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_tz text;
    v_zone text;
    v_day date;
    v_start timestamptz;
    v_end timestamptz;
    v_doctor uuid;
    v_allergies boolean;
    v_vitals boolean;
    v_billing boolean;
    v_follow boolean;
    v_versions jsonb;
    v_doctors jsonb;
    v_visits jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_mode IS NULL OR p_mode NOT IN ('front', 'triage', 'doctor') THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:view') THEN
        RETURN NULL;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The database's own resolution of the stored zone (case-insensitive IANA name, else Asia/Kolkata), as tenant_local_date reads it.
    SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_day := coalesce(p_date, (now() AT TIME ZONE v_zone)::date);
    v_start := v_day::timestamp AT TIME ZONE v_zone;
    v_end := (v_day + 1)::timestamp AT TIME ZONE v_zone;

    v_doctor := CASE WHEN p_doctor_id IS NOT NULL THEN p_doctor_id WHEN p_mode = 'doctor' THEN v_uid END;
    v_allergies := public.has_permission(p_tenant_id, 'vitals:view') OR public.has_permission(p_tenant_id, 'consultations:view');
    v_vitals := public.has_permission(p_tenant_id, 'consultations:view');
    v_billing := public.has_permission(p_tenant_id, 'billing:view');
    v_follow := public.has_permission(p_tenant_id, 'appointments:edit');

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.user_id, 'full_name', d.full_name) ORDER BY d.created_at, d.id), '[]'::jsonb)
      INTO v_doctors
      FROM public.memberships d
     WHERE d.tenant_id = p_tenant_id
       AND ('doctor' = ANY (d.roles) OR (d.role = 'owner' AND coalesce((SELECT t.owner_is_practicing_doctor FROM public.tenants t WHERE t.id = p_tenant_id), true)));

    -- 000170 (F-9): the board's live invoices (the visit's latest that is not cancelled or void, as before) and their net paid in one aggregate.
    WITH inv AS (
        SELECT DISTINCT ON (bv.id) bv.id AS visit_id, i0.id, i0.total_amount, i0.row_version
          FROM public.visits bv
          JOIN public.invoices i0 ON i0.visit_id = bv.id AND i0.tenant_id = p_tenant_id AND i0.status NOT IN ('cancelled', 'void')
         WHERE v_billing
           AND bv.tenant_id = p_tenant_id
           AND bv.status = 'completed'
           AND (v_doctor IS NULL OR bv.doctor_id = v_doctor)
           AND ((bv.scheduled_at >= v_start AND bv.scheduled_at < v_end)
                OR (bv.scheduled_at IS NULL AND bv.created_at >= v_start AND bv.created_at < v_end))
         ORDER BY bv.id, i0.created_at DESC, i0.id
    ), bal AS (
        -- private.invoice_balance's net_paid: Σ payments - Σ refunds of the bill.
        SELECT m.invoice_id, sum(m.amount) AS paid
          FROM (SELECT py.invoice_id, py.amount FROM public.payments py
                 WHERE py.tenant_id = p_tenant_id AND py.invoice_id IN (SELECT inv.id FROM inv)
                UNION ALL
                SELECT rf.invoice_id, -rf.amount FROM public.invoice_refunds rf
                 WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id IN (SELECT inv.id FROM inv)) m
         GROUP BY m.invoice_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', v.id,
               'patient_id', v.patient_id,
               'doctor_id', v.doctor_id,
               'origin_type', v.origin_type,
               'status', v.status,
               'scheduled_at', v.scheduled_at,
               'is_overbooked', v.is_overbooked,
               'booked_outside_hours', v.booked_outside_hours,
               'created_at', v.created_at,
               'signed_at', v.signed_at,
               'row_version', v.row_version,
               'patient', CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
                   'full_name', p.full_name, 'phone', p.phone, 'sex', p.sex, 'age', p.age, 'date_of_birth', p.date_of_birth) END,
               'has_allergy', CASE WHEN v_allergies THEN coalesce(cardinality(p.allergies), 0) > 0 END,
               'token', CASE WHEN q.id IS NULL THEN NULL ELSE jsonb_build_object(
                   'token_number', q.token_number, 'priority', q.priority, 'created_at', q.created_at) END,
               'vitals', CASE WHEN v_vitals THEN n.vitals END,
               'invoice', CASE WHEN v_billing AND v.status = 'completed' AND i.id IS NOT NULL THEN jsonb_build_object(
                   'id', i.id, 'total_amount', i.total_amount, 'paid', coalesce(pay.paid, 0), 'row_version', i.row_version) END,
               'follow_up', CASE WHEN v_follow AND v.status = 'completed' AND f.id IS NOT NULL THEN jsonb_build_object(
                   'date', f.follow_up_date,
                   'booked', EXISTS (
                       SELECT 1 FROM public.visits fv
                        WHERE fv.tenant_id = p_tenant_id AND fv.patient_id = v.patient_id AND fv.doctor_id = v.doctor_id
                          AND fv.status IN ('booked', 'confirmed')
                          AND fv.scheduled_at >= v_start - interval '3 days'
                          AND (fv.scheduled_at AT TIME ZONE v_zone)::date >= f.follow_up_date - 3)) END
           ) ORDER BY coalesce(v.scheduled_at, v.created_at), v.id), '[]'::jsonb)
      INTO v_visits
      FROM public.visits v
      LEFT JOIN public.patients p ON p.id = v.patient_id AND p.tenant_id = p_tenant_id
      LEFT JOIN LATERAL (SELECT q0.id, q0.token_number, q0.priority, q0.created_at FROM public.queue_tokens q0
                          WHERE q0.visit_id = v.id AND q0.tenant_id = p_tenant_id ORDER BY q0.created_at, q0.id LIMIT 1) q ON true
      LEFT JOIN public.clinical_notes n ON v_vitals AND n.visit_id = v.id AND n.tenant_id = p_tenant_id
      LEFT JOIN inv i ON i.visit_id = v.id
      LEFT JOIN bal pay ON pay.invoice_id = i.id
      LEFT JOIN LATERAL (SELECT f0.id, f0.follow_up_date FROM public.follow_ups f0
                          WHERE v_follow AND v.status = 'completed' AND f0.visit_id = v.id AND f0.tenant_id = p_tenant_id
                          ORDER BY f0.created_at DESC, f0.id LIMIT 1) f ON true
     WHERE v.tenant_id = p_tenant_id
       AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
       AND ((v.scheduled_at >= v_start AND v.scheduled_at < v_end)
            OR (v.scheduled_at IS NULL AND v.created_at >= v_start AND v.created_at < v_end));

    RETURN jsonb_build_object('time_zone', v_tz, 'versions', v_versions, 'doctors', v_doctors, 'visits', v_visits);
END;
$function$;

-- public.schedule_range
CREATE OR REPLACE FUNCTION public.schedule_range(p_tenant_id uuid, p_from date, p_to date, p_include_slots boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    c_max_days constant integer := 42;
    v_tz text;
    v_zone text;
    v_start timestamptz;
    v_end timestamptz;
    v_versions jsonb;
    v_clinicians jsonb;
    v_blocks jsonb;
    v_visits jsonb;
    v_waitlist jsonb;
    v_slots jsonb;
    v_slot_load jsonb;
    v_out jsonb;
BEGIN
    IF auth.uid() IS NULL OR p_tenant_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_include_slots IS NULL THEN
        RETURN NULL;
    END IF;
    IF p_to < p_from OR p_to - p_from + 1 > c_max_days THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:view') THEN
        RETURN NULL;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The database's own resolution of the stored zone (case-insensitive IANA name, else Asia/Kolkata), as today_board reads it.
    SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_start := p_from::timestamp AT TIME ZONE v_zone;
    v_end := (p_to + 1)::timestamp AT TIME ZONE v_zone;

    SELECT jsonb_build_object('schedule', max(cv.version) FILTER (WHERE cv.domain = 'schedule'),
                              'queue', max(cv.version) FILTER (WHERE cv.domain = 'queue'))
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id AND cv.domain IN ('schedule', 'queue');

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', m.user_id,
               'full_name', m.full_name,
               'specialty', m.default_specialty,
               'slot_minutes', greatest(coalesce(m.default_slot_duration_minutes, 15), 5),
               'schedule', coalesce(m.availability_schedule, '{
      "monday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "tuesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "wednesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "thursday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "friday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "saturday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "sunday": {"enabled": false, "shifts": []}
    }'::jsonb)
           ) ORDER BY m.created_at, m.user_id), '[]'::jsonb)
      INTO v_clinicians
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id
       AND m.status = 'active'
       AND ('doctor' = ANY (m.roles) OR (m.role = 'owner' AND coalesce((SELECT t.owner_is_practicing_doctor FROM public.tenants t WHERE t.id = p_tenant_id), true)));

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', b.id, 'doctor_id', b.doctor_id, 'start_time', b.start_time, 'end_time', b.end_time, 'all_day', b.all_day, 'reason', b.reason
           ) ORDER BY b.start_time, b.id), '[]'::jsonb)
      INTO v_blocks
      FROM public.schedule_blocks b
     WHERE b.tenant_id = p_tenant_id AND b.start_time < v_end AND b.end_time >= v_start;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', v.id,
               'patient_id', v.patient_id,
               'doctor_id', v.doctor_id,
               'status', v.status,
               'scheduled_at', v.scheduled_at,
               'estimated_duration_minutes', v.estimated_duration_minutes,
               'is_overbooked', v.is_overbooked,
               'booked_outside_hours', v.booked_outside_hours,
               'created_at', v.created_at,
               'signed_at', v.signed_at,
               'row_version', v.row_version,
               'clinic_confirmed', v.metadata ->> 'clinic_confirmed',
               'patient_confirmed', v.metadata ->> 'patient_confirmed',
               'patient_name', p.full_name
           ) ORDER BY v.scheduled_at, v.id), '[]'::jsonb)
      INTO v_visits
      FROM public.visits v
      LEFT JOIN public.patients p ON p.id = v.patient_id AND p.tenant_id = p_tenant_id
     WHERE v.tenant_id = p_tenant_id
       AND v.scheduled_at >= v_start AND v.scheduled_at < v_end
       AND v.status <> 'cancelled';

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', w.id, 'target_date', w.target_date, 'doctor_id', w.doctor_id, 'priority', w.priority, 'time_window', w.time_window,
               'created_at', w.created_at, 'patient_name', p.full_name
           ) ORDER BY w.priority DESC, w.created_at, w.id), '[]'::jsonb)
      INTO v_waitlist
      FROM public.waitlist_entries w
      LEFT JOIN public.patients p ON p.id = w.patient_id AND p.tenant_id = p_tenant_id
     WHERE w.tenant_id = p_tenant_id AND w.status = 'waiting' AND w.target_date BETWEEN p_from AND p_to;

    v_out := jsonb_build_object('zone', v_tz, 'server_now', now(), 'versions', v_versions, 'clinicians', v_clinicians, 'blocks', v_blocks,
                                'visits', v_visits, 'waitlist', v_waitlist);

    IF p_include_slots AND p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        -- 000196 (L-3): public.slot_board reads the session's active full clinic, not p_tenant_id. For any other clinic (a member's
        -- second clinic, a locked clinic) no slot data is attached rather than another clinic's grid.
        v_out := v_out || jsonb_build_object('slots', '[]'::jsonb, 'slot_load', '[]'::jsonb);
    ELSIF p_include_slots THEN
        -- 000196 (CLQ-9): one public.slot_board per clinician and date (the definer read of the same grid; an INVOKER function cannot
        -- call the private core). `slots` keeps its shape and content: the entries that are not held, which equal
        -- public.available_slots (pgTAP parity). `slot_load` adds every grid slot with its booked count and held flag, and the day off.
        WITH c AS (
            SELECT (e ->> 'id')::uuid AS doctor_id, o AS ord FROM jsonb_array_elements(v_clinicians) WITH ORDINALITY x(e, o)
        ), b AS (
            SELECT c.doctor_id, c.ord, d.day::date AS day, public.slot_board(c.doctor_id, d.day::date) AS board
              FROM c CROSS JOIN generate_series(p_from, p_to, interval '1 day') d(day)
        ), g AS (
            SELECT b.doctor_id, b.ord, b.day, coalesce((b.board ->> 'day_off')::boolean, false) AS day_off,
                   (SELECT coalesce(jsonb_agg(jsonb_build_array(
                               (extract(hour FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)) * 60
                                + extract(minute FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)))::integer,
                               round(extract(epoch FROM ((s ->> 'end')::timestamptz - (s ->> 'start')::timestamptz)) / 60)::integer
                           ) ORDER BY (s ->> 'start')::timestamptz) FILTER (WHERE NOT (s ->> 'held')::boolean), '[]'::jsonb)
                      FROM jsonb_array_elements(coalesce(b.board -> 'slots', '[]'::jsonb)) s) AS free_slots,
                   (SELECT coalesce(jsonb_agg(jsonb_build_array(
                               (extract(hour FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)) * 60
                                + extract(minute FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)))::integer,
                               round(extract(epoch FROM ((s ->> 'end')::timestamptz - (s ->> 'start')::timestamptz)) / 60)::integer,
                               (s ->> 'booked')::integer,
                               CASE WHEN (s ->> 'held')::boolean THEN 1 ELSE 0 END
                           ) ORDER BY (s ->> 'start')::timestamptz), '[]'::jsonb)
                      FROM jsonb_array_elements(coalesce(b.board -> 'slots', '[]'::jsonb)) s) AS load_slots
              FROM b
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object('doctor_id', g.doctor_id, 'date', g.day, 'slots', g.free_slots) ORDER BY g.ord, g.day)
                            FILTER (WHERE jsonb_array_length(g.free_slots) > 0), '[]'::jsonb),
               coalesce(jsonb_agg(jsonb_build_object('doctor_id', g.doctor_id, 'date', g.day, 'day_off', g.day_off, 'slots', g.load_slots)
                                  ORDER BY g.ord, g.day)
                            FILTER (WHERE g.day_off OR jsonb_array_length(g.load_slots) > 0), '[]'::jsonb)
          INTO v_slots, v_slot_load
          FROM g;
        v_out := v_out || jsonb_build_object('slots', v_slots, 'slot_load', v_slot_load);
    END IF;

    RETURN v_out;
END;
$function$;

-- public.session_bootstrap: rebased on 000197 (CLQ-18 `clinic.specialties`), which runs first; only the role reads and `roles` are added.
CREATE OR REPLACE FUNCTION public.session_bootstrap(p_tenant_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_name text;
    v_tenant record;
    v_zone text;
    v_doctors jsonb;
    v_clinics jsonb;
    v_settings bigint;
    v_specialties text[]; -- 000197
    v_roles text[]; -- 000199
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT m.role::text, m.roles, m.full_name INTO v_role, v_roles, v_name
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- 000132 (adversarial N4): the same gate as public.has_permission: p_tenant_id must be the session's ACTIVE clinic (authz.active_tenant_id, the
    -- x-clinicos-tenant header) with full access. A member of a locked, onboarding or other (not the session's) clinic gets NULL, as the route answers.
    IF NOT EXISTS (SELECT 1 FROM authz.full_tenant_ids() f WHERE f = p_tenant_id) THEN
        RETURN NULL;
    END IF;

    SELECT t.id, t.name, t.timezone, t.owner_is_practicing_doctor, t.rx_paper_size, t.rx_letterhead_mode,
           t.letterhead_top_margin, t.letterhead_bottom_margin, t.specialties -- 000197: t.specialties
      INTO v_tenant
      FROM public.tenants t
     WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The database's own resolution of the stored zone (case-insensitive IANA name, else Asia/Kolkata), as today_board and schedule_range read it.
    SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tenant.timezone) ORDER BY z.name LIMIT 1;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');

    -- 000197 (CLQ-18 D2, D5): the effective template specialities: the stored ones that are released, in the released order; none = general physician.
    v_specialties := ARRAY(SELECT e.s
                             FROM unnest(private.enabled_specialties()) WITH ORDINALITY AS e(s, ord)
                            WHERE e.s = ANY (coalesce(v_tenant.specialties, '{}'::text[]))
                            ORDER BY e.ord);
    IF cardinality(v_specialties) = 0 THEN
        v_specialties := ARRAY['general_physician']::text[];
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', m.user_id,
               'full_name', coalesce(nullif(btrim(m.full_name), ''), CASE WHEN 'doctor' = ANY (m.roles) THEN 'Doctor' ELSE 'Clinic Doctor' END),
               'specialty', nullif(btrim(m.default_specialty), '')
           ) ORDER BY m.created_at, m.user_id), '[]'::jsonb)
      INTO v_doctors
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id
       AND m.status = 'active'
       AND ('doctor' = ANY (m.roles) OR (m.role = 'owner' AND coalesce(v_tenant.owner_is_practicing_doctor, true)));

    SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY t.id), '[]'::jsonb)
      INTO v_clinics
      FROM public.memberships m
      JOIN public.tenants t ON t.id = m.tenant_id
     WHERE m.user_id = v_uid AND m.status = 'active';

    SELECT cv.version INTO v_settings FROM public.clinic_versions cv WHERE cv.tenant_id = p_tenant_id AND cv.domain = 'settings';

    RETURN jsonb_build_object(
        'profile', jsonb_build_object('id', v_uid, 'full_name', nullif(btrim(v_name), '')),
        'clinic', jsonb_build_object('id', v_tenant.id, 'name', v_tenant.name, 'zone', v_zone, 'specialties', to_jsonb(v_specialties)), -- 000197: specialties
        'roles', to_jsonb(v_roles), -- 000199
        'role', v_role,
        'doctors', v_doctors,
        'clinics', v_clinics,
        'rx_print', jsonb_build_object(
            'paper_size', v_tenant.rx_paper_size,
            'letterhead_mode', v_tenant.rx_letterhead_mode,
            'top_margin', v_tenant.letterhead_top_margin,
            'bottom_margin', v_tenant.letterhead_bottom_margin),
        'versions', jsonb_build_object('settings', coalesce(v_settings, 0)));
END;
$$;

-- public.enqueue_message
CREATE OR REPLACE FUNCTION public.enqueue_message(p_tenant_id uuid, p_patient_id uuid, p_visit_id uuid, p_channel text, p_message_type text, p_template_id text, p_template_params jsonb, p_recipient_phone text, p_recipient_user_id uuid, p_metadata jsonb, p_run_at timestamp with time zone DEFAULT now(), p_dedupe_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
         WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.roles && v_template.request_roles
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
$function$;

-- private.step_enqueue_booking_message
CREATE OR REPLACE FUNCTION private.step_enqueue_booking_message(p_tenant_id uuid, p_visit_id uuid, p_patient_id uuid, p_doctor_id uuid, p_scheduled_at timestamp with time zone, p_timezone text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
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
                    WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.roles && v_template.request_roles) THEN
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
$function$;

-- public.create_share_token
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
    v_roles TEXT[];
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
        SELECT m.role, m.roles INTO v_role, v_roles FROM public.memberships m WHERE m.tenant_id = v_tenant AND m.user_id = v_uid;
    END IF;

    IF v_role IS NULL THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    -- V2-13 13-05a (A-1): no new link to a restricted patient's record, for anyone (the record is read-only).
    IF private.restricted_lookup(v_tenant, private.share_resource_patient(v_tenant, p_resource_type, p_resource_id), NULL) THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    IF NOT (v_roles && public.share_type_roles(p_resource_type))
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

-- public.revoke_share_token
CREATE OR REPLACE FUNCTION public.revoke_share_token(p_token_id uuid)
 RETURNS timestamp with time zone
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid UUID := auth.uid();
    t public.document_share_tokens;
    v_role TEXT;
    v_roles TEXT[];
    v_now TIMESTAMPTZ := now();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
    END IF;

    SELECT * INTO t FROM public.document_share_tokens s WHERE s.id = p_token_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    -- 05-02c (R-42): only a token of the session's active clinic.
    IF t.tenant_id = (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        SELECT m.role, m.roles INTO v_role, v_roles FROM public.memberships m WHERE m.tenant_id = t.tenant_id AND m.user_id = v_uid;
    END IF;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;

    IF NOT (v_roles && public.share_type_roles(t.resource_type))
       OR (t.resource_type = 'invoice' AND NOT private.share_invoice_allowed(t.tenant_id, t.resource_id)) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;

    IF t.revoked_at IS NOT NULL THEN
        RETURN t.revoked_at;
    END IF;

    UPDATE public.document_share_tokens SET revoked_at = v_now WHERE id = t.id;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (
        t.tenant_id,
        v_uid,
        v_role,
        'share_token.revoke',
        t.resource_type,
        COALESCE(t.resource_id, t.document_id),
        jsonb_build_object('token_id', t.id)
    );

    RETURN v_now;
END;
$function$;

-- public.team_page
CREATE OR REPLACE FUNCTION public.team_page(p_tenant_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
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
               'id', m.id, 'user_id', m.user_id, 'full_name', m.full_name, 'role', m.role, 'roles', to_jsonb(m.roles), 'status', m.status, 'phone', m.phone,
               'qualifications', m.qualifications, 'medical_council_reg_no', m.medical_council_reg_no, 'default_specialty', m.default_specialty,
               'created_at', m.created_at, 'email', a.email, 'last_sign_in_at', a.last_sign_in_at, 'is_me', m.user_id = v_uid,
               -- CLQ-19 D6: a doctor's open work (the Make owner warning); 0 for a member without the doctor role.
               'open_visits', CASE WHEN 'doctor' = ANY (m.roles) THEN private.doctor_open_visits(p_tenant_id, m.user_id) ELSE 0 END)
             ORDER BY (m.status = 'active') DESC,
                      array_position(ARRAY['owner', 'admin', 'doctor', 'nurse', 'receptionist'], m.role),
                      m.created_at, m.id), '[]'::jsonb)
      INTO v_members
      FROM public.memberships m
      LEFT JOIN private.team_member_auth(p_tenant_id) a ON a.user_id = m.user_id
     WHERE m.tenant_id = p_tenant_id AND m.status IN ('active', 'suspended');

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', i.id, 'invited_address', i.invited_address, 'role', i.role, 'roles', to_jsonb(i.roles), 'expires_at', i.expires_at, 'created_at', i.created_at,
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
        'me', jsonb_build_object('membership_id', v_me.id, 'role', v_me.role, 'roles', to_jsonb(v_me.roles)),
        -- CLQ-19: whether an owner is listed as a doctor (the clinic setting, D5 rejected: it stays); the Make owner warning reads it.
        'owner_practises', coalesce((SELECT t.owner_is_practicing_doctor FROM public.tenants t WHERE t.id = p_tenant_id), true),
        'members', v_members,
        'invitations', v_invitations,
        'versions', v_versions);
END;
$function$;

-- public.peek_invitation
CREATE OR REPLACE FUNCTION public.peek_invitation(p_token_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_row RECORD;
    v_local TEXT;
    v_status TEXT;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    SELECT i.role, i.roles, i.invited_address, i.expires_at, i.consumed_at, i.revoked_at, t.name AS clinic_name
      INTO v_row
      FROM public.invitations i
      JOIN public.tenants t ON t.id = i.tenant_id
     WHERE i.token_hash = p_token_hash;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    v_status := CASE
        WHEN v_row.consumed_at IS NOT NULL THEN 'used'
        WHEN v_row.revoked_at IS NOT NULL THEN 'revoked'
        WHEN v_row.expires_at <= now() THEN 'expired'
        ELSE 'pending'
    END;
    v_local := split_part(v_row.invited_address, '@', 1);
    RETURN jsonb_build_object(
        'status', v_status,
        'clinic_name', v_row.clinic_name,
        'role', v_row.role,
        'roles', to_jsonb(v_row.roles),
        'masked_email', left(v_local, 1) || '***@' || split_part(v_row.invited_address, '@', 2)
    );
END;
$function$;

-- private.invitation_consume
CREATE OR REPLACE FUNCTION private.invitation_consume(p_user uuid, p_token_hash text, p_require_confirmed boolean, p_idempotent boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_invite public.invitations;
    v_email TEXT;
    v_confirmed TIMESTAMPTZ;
    v_member public.memberships;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Invalid invitation token' USING ERRCODE = 'P0001';
    END IF;

    -- Lock the invitation row so two redemptions serialise.
    SELECT * INTO v_invite FROM public.invitations i WHERE i.token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid invitation token' USING ERRCODE = 'P0001';
    END IF;

    IF v_invite.consumed_at IS NOT NULL THEN
        IF p_idempotent AND v_invite.consumed_by = p_user THEN
            RETURN v_invite.tenant_id;
        END IF;
        RAISE EXCEPTION 'Invitation has already been used' USING ERRCODE = 'P0001';
    END IF;

    IF v_invite.revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'INVITATION_REVOKED' USING ERRCODE = 'P0001';
    END IF;

    IF v_invite.expires_at <= now() THEN
        RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = 'P0001';
    END IF;

    -- The bearer of the hash is not enough: the account must own the invited address (H-INVITE, T-05-27).
    SELECT u.email, u.email_confirmed_at INTO v_email, v_confirmed FROM auth.users u WHERE u.id = p_user;
    IF v_email IS NULL OR lower(btrim(v_email)) IS DISTINCT FROM lower(btrim(v_invite.invited_address)) THEN
        RAISE EXCEPTION 'INVITATION_EMAIL_MISMATCH' USING ERRCODE = '42501';
    END IF;
    IF p_require_confirmed AND v_confirmed IS NULL THEN
        RAISE EXCEPTION 'INVITATION_EMAIL_UNCONFIRMED' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_member
      FROM public.memberships m
     WHERE m.user_id = p_user AND m.tenant_id = v_invite.tenant_id
       FOR UPDATE;
    IF FOUND THEN
        IF v_member.status <> 'removed' THEN
            RAISE EXCEPTION 'ALREADY_MEMBER' USING ERRCODE = 'P0001';
        END IF;
        -- R-32: a removed member who is invited again gets the same row back, with the invited roles (CLQ-19, D9).
        UPDATE public.memberships
           SET status = 'active', roles = v_invite.roles, removed_at = NULL, removed_by = NULL
         WHERE id = v_member.id;
    ELSE
        INSERT INTO public.memberships (user_id, tenant_id, role, roles)
        VALUES (p_user, v_invite.tenant_id, v_invite.role, v_invite.roles)
        RETURNING * INTO v_member;
    END IF;

    UPDATE public.invitations
       SET consumed_at = now(), consumed_by = p_user
     WHERE id = v_invite.id;

    PERFORM private.invitation_audit(v_invite.tenant_id, p_user, v_invite.role, 'staff.invite_accepted', v_invite.id,
        jsonb_build_object('role', v_invite.role, 'roles', to_jsonb(v_invite.roles), 'membership_id', v_member.id,
                           'reactivated', v_member.status = 'removed'));

    RETURN v_invite.tenant_id;
END;
$function$;

-- public.transfer_ownership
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

    -- CLQ-19: the per-clinic member-set lock first. The target becomes {owner} and a stepping-down owner {admin}
    -- (legacy `role` writes; memberships_roles_sync sets the set): an owner is never combined with other roles.
    PERFORM private.lock_member_set(p_tenant_id);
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

-- private.cv_memberships_update
CREATE OR REPLACE FUNCTION private.cv_memberships_update()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_ids uuid[];
BEGIN
    SELECT array_agg(DISTINCT n.tenant_id ORDER BY n.tenant_id) INTO v_ids
      FROM new_rows n JOIN old_rows o ON o.id = n.id
     WHERE o.availability_schedule IS DISTINCT FROM n.availability_schedule
        OR o.default_slot_duration_minutes IS DISTINCT FROM n.default_slot_duration_minutes
        OR o.role IS DISTINCT FROM n.role
        OR o.roles IS DISTINCT FROM n.roles
        OR o.status IS DISTINCT FROM n.status
        OR o.full_name IS DISTINCT FROM n.full_name
        OR o.default_specialty IS DISTINCT FROM n.default_specialty;
    PERFORM private.clinic_bump(v_ids, 'schedule');
    PERFORM private.clinic_bump(v_ids, 'settings');
    RETURN NULL;
END;
$function$;

-- private.audit_logs_actor_guard
CREATE OR REPLACE FUNCTION private.audit_logs_actor_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_role TEXT;
    v_roles TEXT[];
BEGIN
    IF current_user IN ('authenticated', 'anon') THEN
        IF auth.uid() IS NULL THEN
            RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
        -- 05-02c: an API-role writer writes only for its active clinic (R-42).
        IF NEW.tenant_id IS NULL OR NEW.tenant_id IS DISTINCT FROM authz.active_tenant_id() THEN
            RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
        NEW.actor_id := auth.uid();
        NEW.actor_type := 'user';
        NEW.api_key_id := NULL;
        IF NEW.metadata IS NOT NULL AND jsonb_typeof(NEW.metadata) = 'object' THEN
            NEW.metadata := NEW.metadata - 'system_actor';
        END IF;
        SELECT m.role, m.roles INTO v_role, v_roles
        FROM public.memberships m
        WHERE m.tenant_id = NEW.tenant_id
          AND m.user_id = auth.uid();
        IF v_role IS NOT NULL THEN
            NEW.actor_role := v_role;
            -- CLQ-19 (D8): actor_role is the highest role; a member with more than one role is named in full in the metadata.
            IF cardinality(v_roles) > 1 AND (NEW.metadata IS NULL OR jsonb_typeof(NEW.metadata) = 'object') THEN
                NEW.metadata := coalesce(NEW.metadata, '{}'::jsonb) || jsonb_build_object('actor_roles', to_jsonb(v_roles));
            END IF;
        ELSIF NEW.actor_role = 'system' THEN
            RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;

-- 7. In-app notifications: a role-addressed notification reaches a member holding that role among theirs (CLQ-19, D11).
-- The 000073 expressions with `m.role = recipient_role` -> `recipient_role = ANY (m.roles)` and the owner/admin clause on
-- the set; nothing else changes.
ALTER POLICY in_app_notifications_select ON public.in_app_notifications
    USING (
        tenant_id IN (SELECT authz.full_tenant_ids())
        AND (
            recipient_user_id = (SELECT auth.uid())
            OR (recipient_user_id IS NULL AND (
                recipient_role IS NULL
                OR EXISTS (
                    SELECT 1 FROM public.memberships m
                     WHERE m.tenant_id = in_app_notifications.tenant_id
                       AND m.user_id = (SELECT auth.uid())
                       AND (in_app_notifications.recipient_role = ANY (m.roles)
                            OR (m.roles && ARRAY['owner', 'admin']::text[]
                                AND in_app_notifications.recipient_role = ANY (ARRAY['owner', 'admin', 'receptionist']::text[])))
                )
            ))
        )
        AND coalesce(metadata ->> 'patient_id', '') <> ALL (ARRAY(SELECT h::text FROM authz.hidden_patient_ids() AS h))
    );

ALTER POLICY in_app_notifications_update ON public.in_app_notifications
    USING (
        tenant_id IN (SELECT authz.full_tenant_ids())
        AND (
            recipient_user_id = (SELECT auth.uid())
            OR (recipient_user_id IS NULL AND (
                recipient_role IS NULL
                OR EXISTS (
                    SELECT 1 FROM public.memberships m
                     WHERE m.tenant_id = in_app_notifications.tenant_id
                       AND m.user_id = (SELECT auth.uid())
                       AND (in_app_notifications.recipient_role = ANY (m.roles)
                            OR (m.roles && ARRAY['owner', 'admin']::text[]
                                AND in_app_notifications.recipient_role = ANY (ARRAY['owner', 'admin', 'receptionist']::text[])))
                )
            ))
        )
    )
    WITH CHECK (
        tenant_id IN (SELECT authz.full_tenant_ids())
        AND (
            recipient_user_id = (SELECT auth.uid())
            OR (recipient_user_id IS NULL AND (
                recipient_role IS NULL
                OR EXISTS (
                    SELECT 1 FROM public.memberships m
                     WHERE m.tenant_id = in_app_notifications.tenant_id
                       AND m.user_id = (SELECT auth.uid())
                       AND (in_app_notifications.recipient_role = ANY (m.roles)
                            OR (m.roles && ARRAY['owner', 'admin']::text[]
                                AND in_app_notifications.recipient_role = ANY (ARRAY['owner', 'admin', 'receptionist']::text[])))
                )
            ))
        )
    );

-- 8. The legacy single-role command is closed (review 2026-12-11) -------------------------------------------------------------------------
-- change_member_role (000090/000175) writes ONE role: through the sync trigger it collapses a multi-role member to that role
-- (no lock, no STALE check) and, for an owner caller, can make a co-owner outside transfer_ownership (its most-sensitive
-- recent authentication, lock and audit; PO D4 point 3). The app calls set_member_roles and transfer_ownership only, so no
-- API role keeps EXECUTE; the contract step drops the function.
REVOKE ALL ON FUNCTION public.change_member_role(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- Migration: 000300_platform_portal.sql (provisional number; renumbered above feature/v2's highest at merge)
-- V2-13c plan 13C-01 (SUB-09 portal shell, AUTH-08 platform side; SUBSCRIPTIONS_AND_PLANS §9.2, AUTH_REDESIGN §4.6;
-- decisions D-1, D-2, D-3, D-15; threats T-13C-01, T-13C-02).
--
-- 1. `platform.whoami()` (SECURITY DEFINER, authenticated only): what the portal layout needs to route the caller:
--    `{admin: false}` for anyone without an active platform_admins row (the layout answers 404, no hint the portal
--    exists); for an admin `{admin: true, aal, verified_factors}` (verified TOTP factors of the caller only). It is the
--    one platform.* function WITHOUT the actor rule: it must answer an aal1 admin (the MFA page), it reads nothing but
--    the caller's own rows and writes nothing.
-- 2. `platform.tenant_list(p_filter, p_actor)`: the tenant list as a CLOSED column list (D-2): clinic name and dates,
--    subscription state and dates, plan code, comp, owner name and email, and two counts (active members, patients:
--    count(*) only, never a clinical column). Actor rule first; filter keys are closed (`status`, `q`); at most 500
--    rows; one `tenant.list` audit row per call (the result reveals owner contact data).
-- 3. Caller-bound entry points in `public` for the portal (SECURITY INVOKER, EXECUTE for authenticated only): the
--    `platform` schema stays out of the Data API (000080), so the portal's server code calls
--    `public.platform_<name>(...)`, which calls `platform.<name>(...)` as the same `authenticated` session: the actor
--    rule sees a JWT caller and requires `is_platform_admin()` (row + aal2). No p_actor parameter (it would be ignored).
-- 4. D-15 (IND I-4): platform actor ids are not exposed to clinic owners: `subscription_events.actor_id` and
--    loses its column SELECT for `authenticated` (every other column keeps it; `tenant_entitlement_overrides` has no
--    `authenticated` grant at all); owner-facing copy names platform actors "CliniQ support".

-- 1. -----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.whoami()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  select case
    when (select auth.uid()) is not null and exists (
      select 1 from public.platform_admins a where a.user_id = (select auth.uid()) and a.revoked_at is null)
    then jsonb_build_object(
      'admin', true,
      'aal', coalesce((select auth.jwt()) ->> 'aal', 'aal1'),
      'verified_factors', (select count(*)::int from auth.mfa_factors f
                            where f.user_id = (select auth.uid())
                              and f.factor_type = 'totp'
                              and f.status = 'verified'))
    else jsonb_build_object('admin', false)
  end
$$;
REVOKE EXECUTE ON FUNCTION platform.whoami() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.whoami() TO authenticated;
COMMENT ON FUNCTION platform.whoami() IS
    'V2-13c 13C-01 (D-3): the portal layout''s routing facts for the caller only: {admin:false}, or {admin:true, aal, verified_factors}. No actor rule by design (answers an aal1 admin); reads only the caller''s rows; writes nothing.';

-- 2. -----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.tenant_list(p_filter jsonb DEFAULT '{}'::jsonb, p_actor uuid DEFAULT NULL)
RETURNS TABLE (
    tenant_id uuid,
    clinic_name text,
    created_at timestamptz,
    status text,
    plan_code text,
    trial_end timestamptz,
    current_period_end timestamptz,
    access_ends_at timestamptz,
    grace_until timestamptz,
    cancel_at_period_end boolean,
    expired_at timestamptz,
    archive_at timestamptz,
    archived_at timestamptz,
    purge_at timestamptz,
    purged_at timestamptz,
    comp_until timestamptz,
    owner_name text,
    owner_email text,
    member_count integer,
    patient_count integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_filter jsonb := coalesce(p_filter, '{}'::jsonb);
    v_status text;
    v_q text;
    v_rows integer;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    -- Closed filter: an object with at most `status` (a known state) and `q` (1..100 characters of the clinic name).
    IF jsonb_typeof(v_filter) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_filter) k WHERE k NOT IN ('status', 'q')) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_status := nullif(btrim(v_filter ->> 'status'), '');
    v_q := nullif(btrim(v_filter ->> 'q'), '');
    IF (v_status IS NOT NULL AND v_status NOT IN
            ('incomplete', 'trialing', 'active', 'past_due', 'expired', 'archived', 'purged'))
       OR (v_q IS NOT NULL AND length(v_q) > 100) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    RETURN QUERY
    SELECT t.id, t.name, t.created_at, s.status, p.code,
           s.trial_end, s.current_period_end, s.access_ends_at, s.grace_until, s.cancel_at_period_end,
           s.expired_at, s.archive_at, s.archived_at, s.purge_at, s.purged_at, s.comp_until,
           o.full_name, o.email,
           (SELECT count(*)::int FROM public.memberships m WHERE m.tenant_id = t.id AND m.status = 'active'),
           (SELECT count(*)::int FROM public.patients pt WHERE pt.tenant_id = t.id)
      FROM public.tenants t
      LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
      LEFT JOIN public.plan_prices pp ON pp.id = s.plan_price_id
      LEFT JOIN public.plans p ON p.id = pp.plan_id
      LEFT JOIN LATERAL (
          SELECT m.full_name, u.email::text AS email
            FROM public.memberships m
            JOIN auth.users u ON u.id = m.user_id
           WHERE m.tenant_id = t.id AND m.role = 'owner' AND m.status = 'active'
           ORDER BY m.created_at
           LIMIT 1) o ON true
     WHERE (v_status IS NULL OR s.status = v_status)
       AND (v_q IS NULL OR t.name ILIKE '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%')
     ORDER BY t.created_at DESC, t.id
     LIMIT 500;
    GET DIAGNOSTICS v_rows = ROW_COUNT;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'tenant.list', NULL,
            jsonb_build_object('filter', jsonb_build_object('status', v_status, 'q_length', length(v_q)), 'rows', v_rows));
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.tenant_list(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.tenant_list(jsonb, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.tenant_list(jsonb, uuid) IS
    'V2-13c 13C-01 (SUB §9.3, D-2): tenant list, closed columns (metadata, subscription dates, owner contact, member and patient counts); actor rule; audited (tenant.list).';

-- 3. -----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.platform_whoami()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$ select platform.whoami() $$;

CREATE FUNCTION public.platform_tenant_list(p_filter jsonb DEFAULT '{}'::jsonb)
RETURNS SETOF jsonb
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$ select to_jsonb(l) from platform.tenant_list(p_filter) l $$;

REVOKE EXECUTE ON FUNCTION public.platform_whoami() FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.platform_tenant_list(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_whoami() TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_tenant_list(jsonb) TO authenticated;
COMMENT ON FUNCTION public.platform_whoami() IS 'V2-13c portal entry (INVOKER) for platform.whoami(); authenticated only.';
COMMENT ON FUNCTION public.platform_tenant_list(jsonb) IS
    'V2-13c portal entry (INVOKER) for platform.tenant_list(); the actor rule inside requires is_platform_admin() (row + aal2).';

-- 4. -----------------------------------------------------------------------------------------------------------------
-- D-15: column privileges replace the table SELECT of `authenticated`; RLS (billing_tenant_ids) is unchanged.
DO $$
DECLARE
    v_cols text;
BEGIN
    SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position) INTO v_cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'subscription_events' AND c.column_name <> 'actor_id';
    EXECUTE 'REVOKE SELECT ON TABLE public.subscription_events FROM authenticated';
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.subscription_events TO authenticated', v_cols);

END;
$$;

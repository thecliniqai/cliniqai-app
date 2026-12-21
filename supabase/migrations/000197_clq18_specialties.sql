-- 000197 — CLQ-18 Parts 1-2: the speciality release gate (plan CLQ-15-17-18 §3.2; PO decisions 2026-12-11, D1-D5).
--
-- 1. public.platform_settings.enabled_specialties: the platform-wide list of released specialities (default {general_physician}; set by SQL, as
--    api_v1_enabled is, D1). CHECK: every element is a catalogue key and general_physician is always in it.
-- 2. public.tenants.specialties moves from display labels to keys (a lossless rename of the six known labels; anything else is dropped, the count
--    RAISEd as a NOTICE: clinic configuration, no PHI). Existing non-GP choices are kept (D2). Then a CHECK: every element is a catalogue key.
-- 3. private.enabled_specialties() (SECURITY DEFINER, platform_settings has no API grant) and public.enabled_specialties() (INVOKER wrapper,
--    authenticated only) for the Settings picker and the server's checks.
-- 4. The backend gate: a BEFORE INSERT OR UPDATE OF specialties trigger on public.tenants refuses any speciality ADDED (NEW minus OLD) that is not
--    released, with SPECIALTY_NOT_AVAILABLE (P0001). It fires for every writer (the settings action, a direct PostgREST PATCH, service role, SQL);
--    a speciality already stored is kept (D2). RLS on tenants is unchanged.
-- 5. public.session_bootstrap gains clinic.specialties: the clinic's effective template specialities, stored ∩ released (released order), or
--    {general_physician} when that is empty (D5: a clinic with none is GP). CREATE OR REPLACE of the 000133 body, changed only as marked "000197".
-- 6. private.cv_tenants_update (000175 body) also moves the clinic's settings version when tenants.specialties changes, so an open shell re-reads the
--    bootstrap and the consult's template tiles follow without a reload (Part 2).
-- Expand-only: one new column, one data rename, two CHECKs, four functions (one a migration helper), one trigger, two replaced functions. Rollout: the app's zod schemas
-- accept the keys and the bootstrap field in the same release.
-- Deploy order: this migration and the app build that carries CLQ-18 go out together (apply the migration, then promote that build at once).
-- The bootstrap schema (features/session/bootstrap.ts) is strict both ways: an older build refuses session_bootstrap's new clinic.specialties
-- key, and this build refuses an answer without it, so either half alone leaves the signed-in shell without its bootstrap.

-- 1. The released specialities ---------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings ADD COLUMN enabled_specialties text[] NOT NULL DEFAULT '{general_physician}';
ALTER TABLE public.platform_settings ADD CONSTRAINT platform_settings_enabled_specialties_check CHECK (
    enabled_specialties <@ ARRAY['general_physician', 'dental', 'obgyn', 'pediatrics', 'dermatology', 'orthopedics']::text[]
    AND 'general_physician' = ANY (enabled_specialties)
    AND array_position(enabled_specialties, NULL) IS NULL
);
COMMENT ON COLUMN public.platform_settings.enabled_specialties IS
    'CLQ-18 (000197, D1): the specialities released platform-wide (catalogue keys; general_physician always). Set by SQL; read through private.enabled_specialties(). A clinic can add only these to tenants.specialties (trigger tenants_specialties_gate).';

-- 2. tenants.specialties: labels -> keys, then a CHECK ------------------------------------------------------------------------------------------
-- The rename as a function (no API grant), so pgTAP can check it on synthetic values: each known label or key -> its key, first position kept,
-- duplicates and unknown text dropped.
CREATE FUNCTION private.clq18_specialty_keys(p_values text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT coalesce(array_agg(m.k ORDER BY m.first_at), '{}'::text[])
      FROM (SELECT x.k, min(x.ord) AS first_at
              FROM (SELECT CASE lower(btrim(u.s))
                               WHEN 'general physician' THEN 'general_physician' WHEN 'general_physician' THEN 'general_physician'
                               WHEN 'dental' THEN 'dental'
                               WHEN 'gynaecology/obstetrics' THEN 'obgyn' WHEN 'obgyn' THEN 'obgyn'
                               WHEN 'pediatrics' THEN 'pediatrics'
                               WHEN 'dermatology' THEN 'dermatology'
                               WHEN 'orthopedics' THEN 'orthopedics'
                           END AS k, u.ord
                      FROM unnest(coalesce(p_values, '{}'::text[])) WITH ORDINALITY AS u(s, ord)) x
             WHERE x.k IS NOT NULL
             GROUP BY x.k) m
$$;
REVOKE ALL ON FUNCTION private.clq18_specialty_keys(text[]) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.clq18_specialty_keys(text[]) IS
    'CLQ-18 (000197): the one-off label -> key rename of tenants.specialties (known labels and keys kept in first position, the rest dropped). Migration helper; no API grant.';

DO $$
DECLARE
    v_dropped bigint;
BEGIN
    SELECT coalesce(sum(cardinality(t.specialties) - cardinality(private.clq18_specialty_keys(t.specialties))), 0) INTO v_dropped
      FROM public.tenants t
     WHERE t.specialties IS NOT NULL;

    UPDATE public.tenants t
       SET specialties = private.clq18_specialty_keys(t.specialties)
     WHERE t.specialties IS NOT NULL
       AND t.specialties IS DISTINCT FROM private.clq18_specialty_keys(t.specialties);

    IF v_dropped > 0 THEN
        RAISE NOTICE '000197: % speciality value(s) dropped from tenants.specialties (unknown text or duplicates)', v_dropped;
    END IF;
END;
$$;

ALTER TABLE public.tenants ADD CONSTRAINT tenants_specialties_catalogue CHECK (
    specialties <@ ARRAY['general_physician', 'dental', 'obgyn', 'pediatrics', 'dermatology', 'orthopedics']::text[]
    AND array_position(specialties, NULL) IS NULL
);
COMMENT ON COLUMN public.tenants.specialties IS
    'CLQ-18 (000197): the clinic''s practice specialities as catalogue keys (features/clinics/specialties.ts). Only released ones (platform_settings.enabled_specialties) can be added; a stored one is kept when it is not released (D2). Empty = general physician (D5).';

-- 3. The released list for signed-in readers ---------------------------------------------------------------------------------------------------
CREATE FUNCTION private.enabled_specialties()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT coalesce((SELECT ps.enabled_specialties FROM public.platform_settings ps WHERE ps.id), ARRAY['general_physician']::text[])
$$;
REVOKE ALL ON FUNCTION private.enabled_specialties() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.enabled_specialties() TO authenticated;
COMMENT ON FUNCTION private.enabled_specialties() IS
    'CLQ-18 (000197): platform_settings.enabled_specialties (catalogue keys; no tenant data). Definer because platform_settings has no API grant.';

CREATE FUNCTION public.enabled_specialties()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT private.enabled_specialties()
$$;
REVOKE ALL ON FUNCTION public.enabled_specialties() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enabled_specialties() TO authenticated;
COMMENT ON FUNCTION public.enabled_specialties() IS
    'CLQ-18 (000197): the specialities released platform-wide (catalogue keys), for the Settings picker and the server''s checks. Signed in only. INVOKER.';

-- 4. The backend gate ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.tenants_specialties_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_enabled text[] := private.enabled_specialties();
    v_old text[] := CASE WHEN TG_OP = 'UPDATE' THEN coalesce(OLD.specialties, '{}'::text[]) ELSE '{}'::text[] END;
BEGIN
    IF EXISTS (SELECT 1
                 FROM unnest(coalesce(NEW.specialties, '{}'::text[])) s
                WHERE s IS NOT NULL
                  AND NOT (s = ANY (v_old))
                  AND NOT (s = ANY (v_enabled))) THEN
        RAISE EXCEPTION 'SPECIALTY_NOT_AVAILABLE' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.tenants_specialties_gate() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.tenants_specialties_gate() IS
    'CLQ-18 (000197): BEFORE INSERT OR UPDATE OF specialties on tenants: a speciality added (not in OLD) that is not in platform_settings.enabled_specialties raises SPECIALTY_NOT_AVAILABLE (P0001). Kept ones pass (D2). Every writer. No API grant.';

CREATE TRIGGER tenants_specialties_gate
    BEFORE INSERT OR UPDATE OF specialties ON public.tenants
    FOR EACH ROW EXECUTE FUNCTION private.tenants_specialties_gate();

-- 5. The bootstrap answers the clinic's effective specialities (000133 body; changed only as marked "000197") ----------------------------------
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
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT m.role::text, m.full_name INTO v_role, v_name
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
               'full_name', coalesce(nullif(btrim(m.full_name), ''), CASE WHEN m.role = 'doctor' THEN 'Doctor' ELSE 'Clinic Doctor' END),
               'specialty', nullif(btrim(m.default_specialty), '')
           ) ORDER BY m.created_at, m.user_id), '[]'::jsonb)
      INTO v_doctors
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id
       AND m.status = 'active'
       AND (m.role = 'doctor' OR (m.role = 'owner' AND coalesce(v_tenant.owner_is_practicing_doctor, true)));

    SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY t.id), '[]'::jsonb)
      INTO v_clinics
      FROM public.memberships m
      JOIN public.tenants t ON t.id = m.tenant_id
     WHERE m.user_id = v_uid AND m.status = 'active';

    SELECT cv.version INTO v_settings FROM public.clinic_versions cv WHERE cv.tenant_id = p_tenant_id AND cv.domain = 'settings';

    RETURN jsonb_build_object(
        'profile', jsonb_build_object('id', v_uid, 'full_name', nullif(btrim(v_name), '')),
        'clinic', jsonb_build_object('id', v_tenant.id, 'name', v_tenant.name, 'zone', v_zone, 'specialties', to_jsonb(v_specialties)), -- 000197: specialties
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
REVOKE ALL ON FUNCTION public.session_bootstrap(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.session_bootstrap(uuid) TO authenticated;
COMMENT ON FUNCTION public.session_bootstrap(uuid) IS
    'V2-09e 09E-13 (R-13), 000132 (N4), 000197 (CLQ-18): the session bootstrap of the session''s active, full clinic: {profile, clinic{id, name, zone, specialties}, role, doctors, clinics, rx_print, versions{settings}} from one statement; NULL unless the caller is an active member and the clinic is authz.full_tenant_ids (the gate of has_permission). clinic.specialties = the stored specialities that are released platform-wide, else {general_physician}. Display data only: no fee, invoice, payment, subscription, access, entitlement or permission. INVOKER.';

-- 6. A speciality change moves the settings version (000175 body; changed only as marked "000197") --------------------------------------------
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
             OR o.referral_directory_listed IS DISTINCT FROM n.referral_directory_listed
             -- 000197 (CLQ-18): the bootstrap's clinic.specialties.
             OR o.specialties IS DISTINCT FROM n.specialties),
        'settings');
    RETURN NULL;
END;
$function$;

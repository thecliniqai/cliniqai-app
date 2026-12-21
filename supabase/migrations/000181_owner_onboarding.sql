-- V2-13b 13B-02 (AUTH-07, SUB-03; SUB §4, §5.1, §5.4; AUTH §3.1, §3.3; plan D-8, D-9, D-10, D-11, D-18): owner onboarding.
--
-- 1. platform_settings.public_signup_open (D-10, default false): code-less checkout needs it true AND supplier_gstin set.
-- 2. billing_internal.gstin_valid(text): GSTIN format + mod-36 checksum (SUB §4: format and checksum only, no GSTN API).
-- 3. public.billing_profiles (tenant_id PK): legal name, optional GSTIN (its state prefix = state_code), GST state code (place of
--    supply), address, billing email, WhatsApp billing opt-in (D-12: channel off), the branch question (D-11), version. SELECT for
--    owner/admin of the active clinic (authz.billing_tenant_ids(), works while incomplete/locked); writes only through
--    public.save_billing_profile (definer; owner/admin; p_expected_version → ROW_CHANGED; audit billing.profile_saved; bumps
--    `settings`). No command_claim: it refuses clinics that are not full, and an upsert by value is idempotent (13B-NOTES E-21).
-- 4. billing_internal.billing_owner_ledger (D-9): one row per owner account: normalised email, trial_consumed_at, first_charge_at, a
--    platform grant for one more clinic (`trial` | `charge`). Filled by a row trigger on tenant_subscriptions (incomplete → trialing
--    or active; first paid period). No API role can read it.
-- 5. tenant_subscriptions gains trial_eligible (a repeat owner's clinic starts with an immediate charge, SUB §4/SUB-D5) and
--    checkout_started_at (the 60-minute expiry of a `created` provider subscription, SUB §5.1).
-- 6. public.create_clinic_with_owner(p_name) (same signature, from 000001 + 000019): refuses an unverified email (EMAIL_UNVERIFIED;
--    AUTH §3.1: a mandate is never created for an unverified email), a second clinic while one is incomplete
--    (INCOMPLETE_CLINIC_EXISTS), and a user who already used a trial, owned a clinic or was removed from one, unless a platform
--    grant exists (NEW_CLINIC_NOT_ALLOWED; D-8 closes AD-3 "unlimited clinics"). The grant is consumed; a `charge` grant (or no
--    trial left) sets trial_eligible = false. Serialised per user (advisory lock).
-- 7. public.my_clinic_creation_eligibility(): the caller's own verdict for /clinic/new (allowed | email_unverified | has_clinic |
--    not_allowed), so the page shows the neutral AUTH §3.3 page instead of the form.
-- 8. platform.grant_owner_new_clinic(p_user, p_with_trial, p_reason): the admin override (actor rule, platform_audit_log).
-- 9. billing_internal.begin_checkout(p_tenant, p_provider_subscription_id, p_plan_price_id, p_allow_unlinked_price, p_now): stores the
--    created provider subscription on the incomplete clinic BEFORE checkout opens (13B-01 FF-1); refuses a second one while a
--    `created` one is younger than 60 minutes (CHECKOUT_IN_PROGRESS), a clinic that is not incomplete (NOT_INCOMPLETE), and a price
--    that is not purchasable or has no provider plan id (PRICE_NOT_PURCHASABLE; D-18: only BILLING_PROVIDER=fake passes
--    p_allow_unlinked_price). public.billing_begin_checkout_system wraps it (service role; features/subscriptions/system.ts, D-4).
-- 10. public.my_billing_overview(): the caller-bound read of the billing pages (owner/admin of the active clinic): status, dates,
--    masked mandate, trial eligibility, checkout pending, the profile, the Standard price, and whether code-less signup is open.
-- 11. Housekeeping (SUB §5.1): billing_internal.stale_checkouts(p_now) lists `created` subscriptions of incomplete clinics older than
--    60 minutes; billing_internal.checkout_expired(p_tenant, p_sub, p_now) clears the mapping after the provider cancel. The job
--    `billing.housekeeping` (hourly, pg_cron billing-housekeeping, dedupe per hour) runs them. Deleting incomplete clinics after
--    7 days and purging unconfirmed auth users wait for V2-13's purge machinery (13B-NOTES, deferred).
-- 12. The ₹749 extra-branch price row (D-11, CTO-1): plan `extra_branch`, addon, hidden, not purchasable.

-- 1. -----------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings ADD COLUMN public_signup_open boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.platform_settings.public_signup_open IS
    '13B-02 (D-10): code-less trial checkout is open only when this is true AND supplier_gstin is set ("no debit without a GSTIN", SUB §14.8).';

-- 2. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.gstin_valid(p_gstin text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
    c constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    s integer := 0;
    v integer;
BEGIN
    IF p_gstin IS NULL OR p_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' THEN
        RETURN false;
    END IF;
    FOR i IN 1..14 LOOP
        v := (strpos(c, substr(p_gstin, i, 1)) - 1) * (CASE WHEN i % 2 = 0 THEN 2 ELSE 1 END);
        s := s + v / 36 + v % 36;
    END LOOP;
    RETURN substr(c, ((36 - s % 36) % 36) + 1, 1) = substr(p_gstin, 15, 1);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.gstin_valid(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.gstin_valid(text) TO service_role;
COMMENT ON FUNCTION billing_internal.gstin_valid(text) IS
    '13B-02 (SUB §4): GSTIN format (15 chars) and the mod-36 check character. lib/billing/gstin.ts is its TypeScript twin.';

CREATE FUNCTION billing_internal.gst_state_code_valid(p_code text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT p_code IS NOT NULL AND p_code = ANY (ARRAY[
        '01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24',
        '26','27','29','30','31','32','33','34','35','36','37','38','97'])
$$;
REVOKE ALL ON FUNCTION billing_internal.gst_state_code_valid(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.gst_state_code_valid(text) TO service_role;
COMMENT ON FUNCTION billing_internal.gst_state_code_valid(text) IS
    '13B-02: the GST state codes in use (01-38 without the retired 25 and 28, plus 97 Other Territory). lib/billing/gst-states.ts lists the same codes.';

-- 3. -----------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.billing_profiles (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
    legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 2 AND 200),
    gstin text CHECK (gstin IS NULL OR billing_internal.gstin_valid(gstin)),
    state_code text NOT NULL CHECK (billing_internal.gst_state_code_valid(state_code)),
    address text CHECK (address IS NULL OR char_length(address) <= 500),
    billing_email text CHECK (billing_email IS NULL OR (char_length(billing_email) <= 254 AND billing_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
    whatsapp_billing_opt_in boolean NOT NULL DEFAULT false,
    plans_branches boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT billing_profiles_gstin_state CHECK (gstin IS NULL OR substr(gstin, 1, 2) = state_code)
);
ALTER TABLE public.billing_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY billing_profiles_select ON public.billing_profiles FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.billing_tenant_ids()));
REVOKE ALL ON public.billing_profiles FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.billing_profiles TO authenticated, service_role;
COMMENT ON TABLE public.billing_profiles IS
    '13B-02 (SUB §5.1 step 3): the clinic''s GST billing profile (buyer of the SaaS invoice). Owner/admin SELECT of the active clinic; writes only via public.save_billing_profile.';

CREATE FUNCTION public.save_billing_profile(
    p_tenant_id uuid,
    p_legal_name text,
    p_gstin text,
    p_state_code text,
    p_address text,
    p_billing_email text,
    p_whatsapp_billing_opt_in boolean,
    p_plans_branches boolean,
    p_expected_version integer DEFAULT NULL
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
    v_role text;
    v_row public.billing_profiles;
    v_name text := NULLIF(btrim(p_legal_name), '');
    v_gstin text := NULLIF(upper(btrim(p_gstin)), '');
    v_state text := NULLIF(btrim(p_state_code), '');
    v_address text := NULLIF(btrim(p_address), '');
    v_email text := NULLIF(lower(btrim(p_billing_email)), '');
    v_existed boolean;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.billing_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active' AND m.role IN ('owner', 'admin');
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 2 AND 200
       OR NOT billing_internal.gst_state_code_valid(v_state)
       OR (v_gstin IS NOT NULL AND (NOT billing_internal.gstin_valid(v_gstin) OR substr(v_gstin, 1, 2) <> v_state))
       OR (v_address IS NOT NULL AND char_length(v_address) > 500)
       OR (v_email IS NOT NULL AND (char_length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_row FROM public.billing_profiles b WHERE b.tenant_id = p_tenant_id FOR UPDATE;
    v_existed := FOUND;
    IF p_expected_version IS NOT NULL AND (NOT v_existed OR v_row.version <> p_expected_version) THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;

    IF v_existed THEN
        UPDATE public.billing_profiles b
           SET legal_name = v_name, gstin = v_gstin, state_code = v_state, address = v_address, billing_email = v_email,
               whatsapp_billing_opt_in = coalesce(p_whatsapp_billing_opt_in, false),
               plans_branches = coalesce(p_plans_branches, false), version = b.version + 1, updated_at = now()
         WHERE b.tenant_id = p_tenant_id
        RETURNING * INTO v_row;
    ELSE
        INSERT INTO public.billing_profiles (tenant_id, legal_name, gstin, state_code, address, billing_email,
                                             whatsapp_billing_opt_in, plans_branches)
        VALUES (p_tenant_id, v_name, v_gstin, v_state, v_address, v_email, coalesce(p_whatsapp_billing_opt_in, false),
                coalesce(p_plans_branches, false))
        RETURNING * INTO v_row;
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'billing.profile_saved', 'billing_profile', p_tenant_id,
            jsonb_build_object('created', NOT v_existed, 'has_gstin', v_gstin IS NOT NULL, 'state_code', v_state,
                               'plans_branches', v_row.plans_branches, 'version', v_row.version));
    PERFORM private.clinic_bump(ARRAY[p_tenant_id], 'settings');

    RETURN jsonb_build_object('tenant_id', p_tenant_id, 'version', v_row.version, 'created', NOT v_existed);
END;
$$;
REVOKE ALL ON FUNCTION public.save_billing_profile(uuid, text, text, text, text, text, boolean, boolean, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.save_billing_profile(uuid, text, text, text, text, text, boolean, boolean, integer) TO authenticated;
COMMENT ON FUNCTION public.save_billing_profile(uuid, text, text, text, text, text, boolean, boolean, integer) IS
    $c$13B-02 (SUB §5.1 step 3): upserts the billing profile of the session's active clinic; owner/admin (FORBIDDEN 42501 otherwise, also another clinic); INPUT_INVALID (name, GST state, GSTIN format/checksum/state prefix, email, address); p_expected_version → ROW_CHANGED (lock then compare). Audit billing.profile_saved (no values but the state and flags); bumps settings. Works while the clinic is incomplete or locked (billing scope).$c$;

-- 4. -----------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.billing_owner_ledger (
    owner_user_id uuid PRIMARY KEY,
    email_normalised text,
    phone_normalised text,
    trial_consumed_at timestamptz,
    first_charge_at timestamptz,
    new_clinic_grant text CHECK (new_clinic_grant IS NULL OR new_clinic_grant IN ('trial', 'charge')),
    grant_by uuid,
    grant_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_billing_owner_ledger_email ON billing_internal.billing_owner_ledger (email_normalised);
ALTER TABLE billing_internal.billing_owner_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.billing_owner_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON billing_internal.billing_owner_ledger TO service_role;
COMMENT ON TABLE billing_internal.billing_owner_ledger IS
    '13B-02 (D-9, SUB §4 one trial per owner): owner accounts that consumed a trial or paid a first charge, and the platform grant of one more clinic. Written by triggers and definer functions only; no tenant access.';

ALTER TABLE public.tenant_subscriptions
    ADD COLUMN trial_eligible boolean NOT NULL DEFAULT true,
    ADD COLUMN checkout_started_at timestamptz;
COMMENT ON COLUMN public.tenant_subscriptions.trial_eligible IS
    '13B-02 (SUB §4, SUB-D5): false for a repeat owner''s clinic (immediate first charge, no trial) unless a platform grant allowed a trial.';
COMMENT ON COLUMN public.tenant_subscriptions.checkout_started_at IS
    '13B-02 (SUB §5.1): when the stored provider subscription was created for checkout; a `created` one older than 60 minutes is cancelled by billing.housekeeping.';

CREATE FUNCTION private.billing_ledger_from_subscription()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('trialing', 'active') THEN
        INSERT INTO billing_internal.billing_owner_ledger AS l (owner_user_id, email_normalised, trial_consumed_at, first_charge_at)
        SELECT m.user_id, lower(btrim(u.email)),
               CASE WHEN NEW.status = 'trialing' OR NEW.trial_consumed THEN now() END,
               CASE WHEN NEW.status = 'active' THEN now() END
          FROM public.memberships m
          LEFT JOIN auth.users u ON u.id = m.user_id
         WHERE m.tenant_id = NEW.tenant_id AND m.role = 'owner' AND m.status = 'active'
        ON CONFLICT (owner_user_id) DO UPDATE
           SET trial_consumed_at = coalesce(l.trial_consumed_at, EXCLUDED.trial_consumed_at),
               first_charge_at = coalesce(l.first_charge_at, EXCLUDED.first_charge_at),
               email_normalised = coalesce(EXCLUDED.email_normalised, l.email_normalised),
               updated_at = now();
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.billing_ledger_from_subscription() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.billing_ledger_from_subscription() IS
    '13B-02 (D-9): row trigger: a subscription entering trialing/active marks every active owner of the clinic in the ledger (trial_consumed_at / first_charge_at, first value kept).';
CREATE TRIGGER tenant_subscriptions_owner_ledger AFTER UPDATE OF status ON public.tenant_subscriptions
    FOR EACH ROW EXECUTE FUNCTION private.billing_ledger_from_subscription();

-- Backfill: owners of clinics that already consumed a trial or are past incomplete.
INSERT INTO billing_internal.billing_owner_ledger (owner_user_id, email_normalised, trial_consumed_at, first_charge_at)
SELECT DISTINCT ON (m.user_id) m.user_id, lower(btrim(u.email)),
       CASE WHEN s.trial_consumed OR s.trial_start IS NOT NULL THEN coalesce(s.trial_start, s.updated_at) END,
       CASE WHEN s.current_period_start IS NOT NULL THEN s.current_period_start END
  FROM public.memberships m
  JOIN public.tenant_subscriptions s ON s.tenant_id = m.tenant_id
  LEFT JOIN auth.users u ON u.id = m.user_id
 WHERE m.role = 'owner' AND s.status <> 'incomplete'
 ORDER BY m.user_id, s.updated_at
ON CONFLICT (owner_user_id) DO NOTHING;

-- 6. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.clinic_creation_verdict(p_uid uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_uid IS NULL THEN 'not_allowed'
        WHEN NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid AND u.email_confirmed_at IS NOT NULL) THEN 'email_unverified'
        WHEN EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = p_uid AND m.status = 'active') THEN 'has_clinic'
        WHEN EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = p_uid AND l.new_clinic_grant IS NOT NULL)
            THEN 'allowed'
        WHEN EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l
                      WHERE l.owner_user_id = p_uid AND (l.trial_consumed_at IS NOT NULL OR l.first_charge_at IS NOT NULL))
            THEN 'not_allowed'
        -- Removed from a clinic, or owned one before (AUTH §3.3 neutral page): never pushed into a new clinic and a new trial.
        WHEN EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = p_uid) THEN 'not_allowed'
        ELSE 'allowed'
    END
$$;
REVOKE ALL ON FUNCTION private.clinic_creation_verdict(uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.clinic_creation_verdict(uuid) IS
    '13B-02 (D-8, AUTH §3.3): allowed | email_unverified | has_clinic | not_allowed for a user. A platform grant allows one more clinic.';

CREATE OR REPLACE FUNCTION public.create_clinic_with_owner(p_name TEXT)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_user_id UUID;
    v_tenant_id UUID;
    v_verdict TEXT;
    v_grant TEXT;
    v_consumed BOOLEAN;
BEGIN
    v_user_id := auth.uid();
    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF p_name IS NULL OR trim(p_name) = '' THEN
        RAISE EXCEPTION 'Clinic name cannot be empty';
    END IF;

    -- 13B-02 (D-8): one decision per user at a time.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('create_clinic:' || v_user_id::text, 0));

    v_verdict := private.clinic_creation_verdict(v_user_id);
    IF v_verdict = 'email_unverified' THEN
        RAISE EXCEPTION 'EMAIL_UNVERIFIED' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.memberships m JOIN public.tenant_subscriptions s ON s.tenant_id = m.tenant_id
                WHERE m.user_id = v_user_id AND m.status = 'active' AND m.role = 'owner' AND s.status = 'incomplete') THEN
        RAISE EXCEPTION 'INCOMPLETE_CLINIC_EXISTS' USING ERRCODE = 'P0001';
    END IF;
    IF v_verdict = 'not_allowed' THEN
        RAISE EXCEPTION 'NEW_CLINIC_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    SELECT l.new_clinic_grant, (l.trial_consumed_at IS NOT NULL OR l.first_charge_at IS NOT NULL)
      INTO v_grant, v_consumed
      FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = v_user_id FOR UPDATE;

    -- Insert tenant (the tenants_create_subscription trigger adds the incomplete subscription row)
    INSERT INTO public.tenants (name)
    VALUES (trim(p_name))
    RETURNING id INTO v_tenant_id;

    -- Insert initial owner membership
    INSERT INTO public.memberships (user_id, tenant_id, role)
    VALUES (v_user_id, v_tenant_id, 'owner');

    IF v_grant IS NOT NULL THEN
        UPDATE billing_internal.billing_owner_ledger l
           SET new_clinic_grant = NULL, updated_at = now()
         WHERE l.owner_user_id = v_user_id;
    END IF;
    IF coalesce(v_grant, '') = 'charge' OR (coalesce(v_consumed, false) AND coalesce(v_grant, '') <> 'trial') THEN
        UPDATE public.tenant_subscriptions s SET trial_eligible = false WHERE s.tenant_id = v_tenant_id;
    END IF;

    RETURN v_tenant_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.create_clinic_with_owner(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_clinic_with_owner(TEXT) TO authenticated;
COMMENT ON FUNCTION public.create_clinic_with_owner(TEXT) IS
    $c$Onboarding: creates the clinic and the caller's owner membership atomically. 13B-02 (D-8): EMAIL_UNVERIFIED (no confirmed email), INCOMPLETE_CLINIC_EXISTS (the caller owns an incomplete clinic), NEW_CLINIC_NOT_ALLOWED (trial used, owned or removed before, no platform grant). A grant is consumed; a charge grant or a used trial makes the clinic trial_eligible = false.$c$;

-- 7. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.my_clinic_creation_eligibility()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT private.clinic_creation_verdict(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.my_clinic_creation_eligibility() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_clinic_creation_eligibility() TO authenticated;
COMMENT ON FUNCTION public.my_clinic_creation_eligibility() IS
    '13B-02 (AUTH §3.3): the caller''s own verdict for /clinic/new: allowed | email_unverified | has_clinic | not_allowed (the neutral page).';

-- 8. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.grant_owner_new_clinic(p_user uuid, p_with_trial boolean, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text := NULLIF(btrim(p_reason), '');
    v_grant text := CASE WHEN p_with_trial THEN 'trial' ELSE 'charge' END;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    IF p_user IS NULL OR p_with_trial IS NULL OR v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_user) THEN
        RAISE EXCEPTION 'USER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO billing_internal.billing_owner_ledger AS l (owner_user_id, email_normalised, new_clinic_grant, grant_by, grant_at)
    SELECT p_user, lower(btrim(u.email)), v_grant, v_actor, now() FROM auth.users u WHERE u.id = p_user
    ON CONFLICT (owner_user_id) DO UPDATE
       SET new_clinic_grant = EXCLUDED.new_clinic_grant, grant_by = EXCLUDED.grant_by, grant_at = EXCLUDED.grant_at, updated_at = now();
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'billing.owner_new_clinic_granted', NULL,
            jsonb_build_object('user_id', p_user, 'grant', v_grant, 'reason', v_reason));
    RETURN jsonb_build_object('user_id', p_user, 'grant', v_grant);
END;
$$;
REVOKE ALL ON FUNCTION platform.grant_owner_new_clinic(uuid, boolean, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION platform.grant_owner_new_clinic(uuid, boolean, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.grant_owner_new_clinic(uuid, boolean, text, uuid) IS
    '13B-02 (D-8, SUB §4 admin override): lets a repeat owner create one more clinic, with a trial (p_with_trial) or an immediate first charge. Actor rule private.platform_actor; platform_audit_log billing.owner_new_clinic_granted.';

-- 9. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.begin_checkout(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_price record;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_plan_price_id IS NULL
       OR p_provider_subscription_id IS NULL OR p_provider_subscription_id !~ '^[A-Za-z0-9_]{1,64}$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.status <> 'incomplete' THEN
        RAISE EXCEPTION 'NOT_INCOMPLETE' USING ERRCODE = 'P0001';
    END IF;
    IF s.provider_subscription_id IS NOT NULL AND coalesce(s.provider_status, 'created') = 'created'
       AND s.checkout_started_at IS NOT NULL AND s.checkout_started_at > p_now - interval '60 minutes' THEN
        RAISE EXCEPTION 'CHECKOUT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions o
                WHERE o.provider_subscription_id = p_provider_subscription_id AND o.tenant_id <> p_tenant) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT pp.id, pp.provider_plan_id, p.purchasable, p.kind, p.status, pp.active_from, pp.active_until
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE pp.id = p_plan_price_id;
    IF NOT FOUND OR NOT v_price.purchasable OR v_price.kind <> 'base' OR v_price.status <> 'active'
       OR v_price.active_from > p_now OR (v_price.active_until IS NOT NULL AND v_price.active_until <= p_now)
       OR (v_price.provider_plan_id IS NULL AND NOT coalesce(p_allow_unlinked_price, false)) THEN
        RAISE EXCEPTION 'PRICE_NOT_PURCHASABLE' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = p_provider_subscription_id, plan_price_id = p_plan_price_id, provider_status = 'created',
           checkout_started_at = p_now, version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', 'incomplete', 'incomplete', 'owner',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id, 'plan_price_id', p_plan_price_id,
                               'trial_eligible', s.trial_eligible), p_now);
    RETURN jsonb_build_object('tenant_id', p_tenant, 'provider_subscription_id', p_provider_subscription_id,
                              'trial_eligible', s.trial_eligible);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz) IS
    '13B-02 (SUB §5.1 step 4, D-18, FF-1): stores the created provider subscription and price on the incomplete clinic before checkout opens. NOT_INCOMPLETE, CHECKOUT_IN_PROGRESS (a created one younger than 60 min), PRICE_NOT_PURCHASABLE (not purchasable/base/active, or no provider plan id unless p_allow_unlinked_price), INPUT_INVALID (also an id stored on another clinic). Event checkout.started.';

CREATE FUNCTION public.billing_begin_checkout_system(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    RETURN billing_internal.begin_checkout(p_tenant, p_provider_subscription_id, p_plan_price_id, p_allow_unlinked_price, p_now);
END;
$$;
REVOKE ALL ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz) IS
    '13B-02: the owner checkout server action''s entry (features/subscriptions/system.ts, service role, no session): billing_internal.begin_checkout at the billing clock.';

-- 10. ----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.my_billing_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.billing_tenant_ids() LIMIT 1);
    s public.tenant_subscriptions;
    v_profile jsonb;
    v_price jsonb;
    v_open boolean;
BEGIN
    IF auth.uid() IS NULL OR v_tenant IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = v_tenant;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email, 'whatsapp_billing_opt_in', b.whatsapp_billing_opt_in,
                              'plans_branches', b.plans_branches, 'version', b.version)
      INTO v_profile FROM public.billing_profiles b WHERE b.tenant_id = v_tenant;
    SELECT jsonb_build_object('id', pp.id, 'base_paise', pp.base_amount_paise, 'charge_paise', pp.charge_amount_paise,
                              'trial_days', coalesce(p.trial_days, 14))
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE p.code = 'standard' AND p.kind = 'base' AND p.purchasable AND p.status = 'active'
       AND pp.active_from <= now() AND (pp.active_until IS NULL OR pp.active_until > now())
     ORDER BY pp.active_from DESC LIMIT 1;
    SELECT (ps.public_signup_open AND ps.supplier_gstin IS NOT NULL) INTO v_open FROM public.platform_settings ps LIMIT 1;
    RETURN jsonb_build_object(
        'tenant_id', v_tenant,
        'status', s.status,
        'access_level', billing_internal.tenant_access_level(v_tenant, now()),
        'trial_start', s.trial_start, 'trial_end', s.trial_end,
        'current_period_end', s.current_period_end, 'access_ends_at', s.access_ends_at,
        'cancel_at_period_end', s.cancel_at_period_end, 'canceled_at', s.canceled_at, 'grace_until', s.grace_until,
        'comp_until', s.comp_until, 'mandate_method', s.mandate_method, 'mandate_display', s.mandate_display,
        'trial_eligible', s.trial_eligible,
        'checkout_pending', s.status = 'incomplete' AND s.provider_subscription_id IS NOT NULL
                            AND coalesce(s.provider_status, 'created') = 'created',
        'checkout_started_at', s.checkout_started_at,
        'version', s.version,
        'profile', v_profile,
        'price', v_price,
        'signup_open', coalesce(v_open, false));
END;
$$;
REVOKE ALL ON FUNCTION public.my_billing_overview() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_billing_overview() TO authenticated;
COMMENT ON FUNCTION public.my_billing_overview() IS
    '13B-02: caller-bound billing read of the active clinic for owner/admin (NULL otherwise): status, access level, dates, masked mandate, trial eligibility, checkout pending, profile, the Standard price, signup_open (D-10). No provider ids.';

-- 11. ----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.stale_checkouts(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, provider_subscription_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT s.tenant_id, s.provider_subscription_id
      FROM public.tenant_subscriptions s
     WHERE s.status = 'incomplete' AND s.provider_subscription_id IS NOT NULL
       AND coalesce(s.provider_status, 'created') = 'created'
       AND s.checkout_started_at IS NOT NULL AND s.checkout_started_at <= p_now - interval '60 minutes'
     ORDER BY s.checkout_started_at
     LIMIT 200
$$;
REVOKE ALL ON FUNCTION billing_internal.stale_checkouts(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.stale_checkouts(timestamptz) TO service_role;

CREATE FUNCTION billing_internal.checkout_expired(p_tenant uuid, p_provider_subscription_id text, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = NULL, provider_status = NULL, checkout_started_at = NULL,
           version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant AND t.status = 'incomplete'
       AND t.provider_subscription_id = p_provider_subscription_id
       AND coalesce(t.provider_status, 'created') = 'created'
       AND t.checkout_started_at <= p_now - interval '60 minutes';
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.expired', 'incomplete', 'incomplete', 'system',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id), p_now);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.checkout_expired(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.checkout_expired(uuid, text, timestamptz) TO service_role;

CREATE FUNCTION public.billing_housekeeping_system(p_action text, p_tenant uuid, p_provider_subscription_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'list_stale' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('tenant_id', x.tenant_id, 'subscription_id', x.provider_subscription_id))
                           FROM billing_internal.stale_checkouts(p_now) x), '[]'::jsonb);
    ELSIF p_action = 'expire' THEN
        RETURN to_jsonb(billing_internal.checkout_expired(p_tenant, p_provider_subscription_id, p_now));
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_housekeeping_system(text, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_housekeeping_system(text, uuid, text, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_housekeeping_system(text, uuid, text, timestamptz) IS
    '13B-02 (SUB §5.1): the billing.housekeeping job''s entry (service role): list_stale (created checkouts older than 60 min) | expire (clear one after the provider cancel).';

CREATE FUNCTION ops.enqueue_billing_housekeeping()
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    SELECT ops.enqueue_job(
        'billing.housekeeping', NULL, '{}'::jsonb,
        'billing-housekeeping:' || to_char(date_trunc('hour', now()) AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24'),
        now(), 3
    );
$$;
REVOKE ALL ON FUNCTION ops.enqueue_billing_housekeeping() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION ops.enqueue_billing_housekeeping() IS
    '13B-02: enqueues the billing.housekeeping job of the current hour (dedupe billing-housekeeping:<YYYYMMDDTHH UTC>, no tenant). pg_cron billing-housekeeping, hourly. postgres only.';
SELECT cron.schedule('billing-housekeeping', '7 * * * *', 'select ops.enqueue_billing_housekeeping()');

-- 12. ----------------------------------------------------------------------------------------------------------------------
INSERT INTO public.plans (code, name, kind, category, purchasable, visibility, description)
VALUES ('extra_branch', 'Extra branch', 'addon', 'core', false, 'hidden',
        'v2.1 (CTO-1): each extra location of a multi-branch clinic. Not purchasable in v2.0.')
ON CONFLICT (code) DO NOTHING;
INSERT INTO public.plan_prices (plan_id, billing_model, base_amount_paise, tax_rate_bp, "interval", interval_count)
SELECT p.id, 'flat_recurring', 74900, 1800, 'month', 1 FROM public.plans p
 WHERE p.code = 'extra_branch' AND NOT EXISTS (SELECT 1 FROM public.plan_prices x WHERE x.plan_id = p.id);

-- 13. The signup verify limiter (AUTH §3.1: 5 code checks per 15 minutes per address). private.rate_limit_policies from 000175 + one row.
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
          ('auth.event.user',    60,   10, 'internal'),
          -- V2-13b 13B-02 (AUTH §3.1): owner signup code checks per address (key = HMAC of the normalised address, as the ip scope).
          ('signup.verify',     900,    5, 'ip')
      ) AS v(bucket, window_s, max_hits, scope)
$function$;

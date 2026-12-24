-- CLQ-43 (bug 5): a new owner's sidebar showed their email instead of their name. The shell reads the name from the session bootstrap's
-- profile (`memberships.full_name`, 000199), and `create_clinic_with_owner` inserted the owner's membership without one, so every clinic
-- created through onboarding had an owner without a name. The same function (000185), with only the owner's name added to the insert.
-- No data change: existing memberships keep their stored name (an owner without one sets it in Settings > Team, as before).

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
    v_full_name TEXT;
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
    IF v_verdict IN ('not_allowed', 'has_clinic') THEN
        RAISE EXCEPTION 'NEW_CLINIC_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    SELECT l.new_clinic_grant, (l.trial_consumed_at IS NOT NULL OR l.first_charge_at IS NOT NULL)
      INTO v_grant, v_consumed
      FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = v_user_id FOR UPDATE;

    -- Insert tenant (the tenants_create_subscription trigger adds the incomplete subscription row)
    INSERT INTO public.tenants (name)
    VALUES (trim(p_name))
    RETURNING id INTO v_tenant_id;

    -- CLQ-43: the owner's own name, as typed at signup (`user_metadata.full_name`; `name` from an OAuth provider), is saved on the membership,
    -- which the shell, the doctor directory and the documents read. Trimmed and capped as the signup form caps it (120); none = NULL (the shell
    -- then shows the email). The caller's own metadata only: auth.users of v_user_id = auth.uid().
    -- Metadata is the caller's to edit (auth.updateUser): control and bidi/format characters (newlines, U+202E, zero-width) are
    -- dropped before it can reach the sidebar or a printed letter; runs of whitespace become one space.
    SELECT nullif(left(btrim(regexp_replace(regexp_replace(
             coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', ''),
             '\s+', ' ', 'g'), '[[:cntrl:]\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]', '', 'g')), 120), '')
      INTO v_full_name
      FROM auth.users u WHERE u.id = v_user_id;

    -- Insert initial owner membership
    INSERT INTO public.memberships (user_id, tenant_id, role, full_name)
    VALUES (v_user_id, v_tenant_id, 'owner', v_full_name);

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

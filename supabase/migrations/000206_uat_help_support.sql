-- Migration: 000206_uat_help_support.sql
-- V2-15 plan 15-06 (D-10; roadmap §17.1 "Product and operations": an in-app help page, a support contact and a UAT feedback
-- channel). Expand only: three nullable columns, one reader, one platform setter. No tenant data is read or written.
--
-- 1. public.platform_settings.support_email, support_phone, uat_feedback_url: the platform's support contact and the UAT feedback
--    link shown on /help. NULL = not set (the page then says so). Format checks in the table, so no writer can store a script URL:
--    the feedback link is `mailto:` or `https://` only (a WhatsApp link is https://wa.me/...).
-- 2. public.help_support() (SECURITY DEFINER, search_path ''): answers exactly those three fields to a signed-in user with an
--    active clinic membership, NULL to anyone else. platform_settings has no API grant, hence definer. No tenant data, no other
--    setting. Works at any access level (a locked clinic's staff can still reach support). EXECUTE for authenticated only.
-- 3. platform.set_support_settings(patch, reason, actor): the platform admin's setter, by a closed key list, under the actor rule
--    (private.platform_actor: aal2 platform admin for a JWT caller; an active platform admin as p_actor from the SQL editor), one
--    platform_audit_log row with the before and after of the changed keys, as platform.update_settings (000188).
--    A separate function (not a new key in update_settings) so the 000188 function is not redefined here.

-- 1. Columns -----------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings
    ADD COLUMN support_email text,
    ADD COLUMN support_phone text,
    ADD COLUMN uat_feedback_url text;
ALTER TABLE public.platform_settings
    ADD CONSTRAINT platform_settings_support_email_check CHECK (
        support_email IS NULL OR (length(support_email) <= 254 AND support_email ~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$')),
    ADD CONSTRAINT platform_settings_support_phone_check CHECK (
        support_phone IS NULL OR support_phone ~ '^\+[1-9][0-9]{7,14}$'),
    ADD CONSTRAINT platform_settings_uat_feedback_url_check CHECK (
        uat_feedback_url IS NULL OR (length(uat_feedback_url) <= 500
            AND uat_feedback_url ~ '^(mailto:[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(\?[A-Za-z0-9._~%&=+-]*)?|https://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(/[A-Za-z0-9._~%/?&=+#:-]*)?)$'));
COMMENT ON COLUMN public.platform_settings.support_email IS
    'V2-15 15-06 (000206, D-10): the support e-mail shown on /help. NULL = not set. Set by platform.set_support_settings; read by public.help_support().';
COMMENT ON COLUMN public.platform_settings.support_phone IS
    'V2-15 15-06 (000206, D-10): the support phone (E.164) shown on /help. NULL = not set. Set by platform.set_support_settings.';
COMMENT ON COLUMN public.platform_settings.uat_feedback_url IS
    'V2-15 15-06 (000206, D-10): the UAT feedback channel link on /help (mailto: or https:// only, e.g. https://wa.me/...). NULL = not set.';

-- 2. The reader ----------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.help_support()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT jsonb_build_object('support_email', ps.support_email, 'support_phone', ps.support_phone,
                              'uat_feedback_url', ps.uat_feedback_url)
      FROM public.platform_settings ps
     WHERE ps.id
       AND (SELECT auth.uid()) IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = (SELECT auth.uid()) AND m.status = 'active')
$$;
REVOKE ALL ON FUNCTION public.help_support() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.help_support() TO authenticated;
COMMENT ON FUNCTION public.help_support() IS
    'V2-15 15-06 (000206, D-10): the support e-mail, support phone and UAT feedback link for /help; NULL unless the caller has an active clinic membership. No tenant data, no other setting. Definer because platform_settings has no API grant. Authenticated only.';

-- 3. The platform setter -------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.set_support_settings(p_patch jsonb, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_keys constant text[] := ARRAY['support_email', 'support_phone', 'uat_feedback_url'];
    v_key text;
    v_before public.platform_settings;
    v_after public.platform_settings;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key IN SELECT jsonb_object_keys(p_patch) LOOP
        IF NOT v_key = ANY (v_keys) THEN
            RAISE 'SETTING_UNKNOWN' USING ERRCODE = 'P0001';
        END IF;
        IF jsonb_typeof(p_patch -> v_key) NOT IN ('string', 'null') THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;

    SELECT * INTO v_before FROM public.platform_settings s WHERE s.id FOR UPDATE;
    BEGIN
        UPDATE public.platform_settings s SET
            support_email = CASE WHEN p_patch ? 'support_email' THEN nullif(lower(btrim(p_patch ->> 'support_email')), '') ELSE s.support_email END,
            support_phone = CASE WHEN p_patch ? 'support_phone' THEN nullif(btrim(p_patch ->> 'support_phone'), '') ELSE s.support_phone END,
            uat_feedback_url = CASE WHEN p_patch ? 'uat_feedback_url' THEN nullif(btrim(p_patch ->> 'uat_feedback_url'), '') ELSE s.uat_feedback_url END,
            updated_at = now()
         WHERE s.id
        RETURNING s.* INTO v_after;
    EXCEPTION WHEN check_violation THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'settings.support_update', NULL,
            jsonb_build_object('reason', v_reason, 'keys', (SELECT jsonb_agg(k ORDER BY k) FROM jsonb_object_keys(p_patch) k),
                               'before', (SELECT jsonb_object_agg(k, to_jsonb(v_before) -> k) FROM jsonb_object_keys(p_patch) k),
                               'after', (SELECT jsonb_object_agg(k, to_jsonb(v_after) -> k) FROM jsonb_object_keys(p_patch) k)));
    RETURN jsonb_build_object('support_email', v_after.support_email, 'support_phone', v_after.support_phone,
                              'uat_feedback_url', v_after.uat_feedback_url);
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.set_support_settings(jsonb, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.set_support_settings(jsonb, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.set_support_settings(jsonb, text, uuid) IS
    'V2-15 15-06 (000206, D-10): sets support_email, support_phone and uat_feedback_url (closed key list; string or null; table checks). Actor rule (aal2 platform admin, or p_actor from the SQL editor); one settings.support_update audit row with before and after.';

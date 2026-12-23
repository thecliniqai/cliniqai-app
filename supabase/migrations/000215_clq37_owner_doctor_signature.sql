-- Migration: 000215_clq37_owner_doctor_signature.sql
-- CLQ-37: a clinic owner who is the clinic's practising doctor (tenants.owner_is_practicing_doctor, default true) can keep their own
-- signature, as every other part of the app already treats them as a doctor (the doctor directory, today_board, schedule_range,
-- session_bootstrap: 000125, 000130, 000131, 000199). The signature commands of CLQ-32 (000212) admitted only the doctor role.
--
-- The rule is the directory's, word for word (000199): the member holds the doctor role, OR their role is owner while the clinic's
-- owner_is_practicing_doctor is on (NULL counts as on, as everywhere else). The admin role alone never qualifies; an owner whose clinic
-- says the owner does not practise is refused as before (SIGNATURE_DOCTOR_ONLY).
--
-- Re-stated with only that change (every other line is 000212's):
-- 1. private.signature_doctor_context(): the caller's active, full clinic where the rule holds (live session and auth.uid() are still
--    asserted by every command; no command takes a user or tenant argument).
-- 2. private.signature_capture_state(): a "Sign on my phone" token whose member no longer meets the rule answers not_found.
-- 3. Storage policy doctor_signatures_insert_own (doctor-signatures bucket): the write-once INSERT at the reserved version, for a
--    member who meets the rule. SELECT stays own objects only.
-- Unchanged: RLS on doctor_signatures / doctor_signature_pending / doctor_signature_settings (own rows in a full clinic, no role term),
-- the Rx freeze trigger (000213: the image only when the prescribing doctor signs themself) and every grant and REVOKE.

-- 1. The signing member's context ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.signature_doctor_context(OUT o_tenant uuid, OUT o_role text)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_DOCTOR_ONLY' USING ERRCODE = '42501';
    END IF;
    SELECT m.tenant_id, m.role INTO o_tenant, o_role
      FROM public.memberships m
      JOIN public.tenants t ON t.id = m.tenant_id
     WHERE m.user_id = v_uid
       AND m.tenant_id = authz.active_tenant_id()
       AND m.tenant_id IN (SELECT authz.full_tenant_ids())
       AND m.status = 'active'
       AND ('doctor' = ANY (m.roles) OR (m.role = 'owner' AND coalesce(t.owner_is_practicing_doctor, true)));
    IF o_tenant IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_DOCTOR_ONLY' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.signature_doctor_context() FROM PUBLIC, anon, authenticated, service_role;

-- 2. The phone page's view of a token -----------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.signature_capture_state(p_row public.doctor_signature_captures)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_row.id IS NULL THEN 'not_found'
        WHEN NOT EXISTS (SELECT 1 FROM public.memberships m
                           JOIN public.tenants t ON t.id = m.tenant_id
                          WHERE m.tenant_id = p_row.tenant_id AND m.user_id = p_row.user_id AND m.status = 'active'
                            AND ('doctor' = ANY (m.roles) OR (m.role = 'owner' AND coalesce(t.owner_is_practicing_doctor, true))))
             OR billing_internal.tenant_access_level(p_row.tenant_id, now()) IS DISTINCT FROM 'full' THEN 'not_found'
        WHEN p_row.used_at IS NOT NULL THEN 'used'
        WHEN p_row.revoked_at IS NOT NULL OR p_row.expires_at <= now() THEN 'expired'
        WHEN p_row.upload_attempts >= 3 THEN 'exhausted'
        ELSE 'ok'
    END;
$$;
REVOKE ALL ON FUNCTION private.signature_capture_state(public.doctor_signature_captures) FROM PUBLIC, anon, authenticated, service_role;

-- 3. The write-once upload ----------------------------------------------------------------------------------------------------------
-- Runs as the caller (authenticated): memberships and tenants are read under their own RLS (the caller's own membership and clinic).
ALTER POLICY doctor_signatures_insert_own ON storage.objects
  WITH CHECK (
    bucket_id = 'doctor-signatures'
    AND (SELECT public.session_is_live())
    AND EXISTS (
        SELECT 1
          FROM public.doctor_signature_pending p
          JOIN public.memberships m
            ON m.tenant_id = p.tenant_id AND m.user_id = p.user_id AND m.status = 'active'
          JOIN public.tenants t ON t.id = p.tenant_id
         WHERE p.user_id = (SELECT auth.uid())
           AND p.tenant_id IN (SELECT authz.full_tenant_ids())
           AND ('doctor' = ANY (m.roles) OR (m.role = 'owner' AND coalesce(t.owner_is_practicing_doctor, true)))
           -- Qualified: public.tenants has a `name` column too, which an unqualified `name` would bind to inside this subquery.
           AND objects.name = p.tenant_id::text || '/' || p.user_id::text || '/sig_v' || p.version::text || '.png')
  );

-- Comments: "doctor role" now reads "a doctor of the clinic" (the directory rule).
COMMENT ON FUNCTION public.stage_doctor_signature(text, text) IS
    'CLQ-32: the doctor''s own upload or drawing (base64 PNG, re-validated chunk by chunk: IHDR <= 600x200, PLTE/tRNS/IDAT/IEND only, '
    '<= 150 KB) into their pending slot in the active, full clinic, with the object version it may be uploaded at. Live session, a doctor '
    'of the clinic only (the doctor role, or the owner while owner_is_practicing_doctor; CLQ-37) (SIGNATURE_DOCTOR_ONLY); at most 5 '
    'unconfirmed uploads (SIGNATURE_TOO_MANY_UPLOADS); ends open phone codes; audited (doctor_signature.pending_staged). Never activates. '
    'Result: sha256, width, height, version.';
COMMENT ON FUNCTION public.start_signature_capture() IS
    'CLQ-32: a "Sign on my phone" token for the calling doctor in the active, full clinic: 256 random bits returned once, SHA-256 stored, '
    '10 minutes, single use; at most 5 per doctor per hour (SIGNATURE_RATE_LIMITED); revokes the doctor''s earlier open tokens. Live '
    'session, a doctor of the clinic only (the doctor role, or the practising owner; CLQ-37); audited (doctor_signature.capture_started).';
COMMENT ON FUNCTION public.activate_doctor_signature(text, text) IS
    'CLQ-32 (D3, D4, D6): the calling doctor''s pending image becomes their active signature: live session, a doctor of the active, full '
    'clinic (the doctor role, or the practising owner; CLQ-37), recent authentication (RECENT_AUTH_REQUIRED), the previewed SHA-256 '
    '(SIGNATURE_PENDING_CHANGED), and the write-once object at the pending image''s reserved path, owned by the caller, with its size and '
    'MD5 (SIGNATURE_OBJECT_INVALID). Retires the previous version (kept for the prescriptions signed with it), clears the pending slot, '
    'ends open phone codes, audits doctor_signature.activated.';
COMMENT ON FUNCTION public.remove_doctor_signature() IS
    'CLQ-32: retires the calling doctor''s active signature in the active, full clinic (a doctor of the clinic only: the doctor role, or '
    'the practising owner; CLQ-37), clears their pending slot and ends open phone codes; audits doctor_signature.removed. Signed '
    'prescriptions keep the version they were signed with.';
COMMENT ON FUNCTION public.set_doctor_signature_print(boolean) IS
    'CLQ-32 (D2): the calling doctor''s "Print my signature too" in the active, full clinic (live session, a doctor of the clinic only: '
    'the doctor role, or the practising owner; CLQ-37); audited (doctor_signature.print_set).';

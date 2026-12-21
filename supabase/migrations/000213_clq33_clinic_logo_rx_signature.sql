-- Migration: 000213_clq33_clinic_logo_rx_signature.sql
-- CLQ-33 (plan clinicOS-plans/CLQ-32-33-RX-SIGNATURE-PLAN.md "Rx render", "Rx redesign"; PO decisions D2, D7, D-logo 2026-12-20):
-- the clinic logo on the prescription, and the signature frozen on a prescription when it is signed.
--
-- 1. public.tenants gains logo_path and logo_sha256: the clinic's logo as an object in the private clinic-logos bucket
--    (`<tenant>/logo-<uuid>.png|jpg`) and the SHA-256 of its bytes. A storage path, never a URL: the prescription renderer downloads
--    the object with the reader's own session and compares the hash; nothing ever fetches an http(s) address (no SSRF). The old
--    tenants.logo_url (000007) is left as it is (unused by the renderer; the public share pages still echo it). Neither new column
--    is in the authenticated column grant (000204): only set_clinic_logo / clear_clinic_logo write them.
-- 2. Private bucket `clinic-logos`: PNG or JPEG, <= 256 KB. INSERT only by a member holding clinic:manage (owner, admin) of the
--    active, full clinic, with a live session, at `<their clinic>/logo-<uuid>.(png|jpg)`; no UPDATE and no DELETE policy (a new
--    logo is a new object; replaced and removed objects go through the storage-delete queue). SELECT: any member of the active,
--    full clinic (every role renders prescriptions).
-- 3. public.set_clinic_logo(p_path, p_sha256, p_md5) and public.clear_clinic_logo(): SECURITY DEFINER, live session, clinic:manage
--    in the active, full clinic (the tenant comes from the session, never from an argument). set checks the object: in the
--    caller's clinic folder, uploaded by the caller, 67..262144 bytes, its MD5 (the storage ETag) equal to the bytes the server
--    checked. Both queue every other object of the clinic's logo folder for deletion and audit (clinic.logo_set,
--    clinic.logo_removed).
-- 4. The purge and its storage queue learn the bucket; the tombstone clears logo_path and logo_sha256. The clinic export keeps
--    the logo (the clinic's own file; 000212's file list already admits every bucket but tenant-exports and doctor-signatures).
-- 5. The signature on a signed prescription (CLQ-32 columns, 000212): a BEFORE INSERT OR UPDATE trigger freezes signature_id and
--    signature_mode whenever a header becomes signed (signed_at set or changed, or a new version signed): the prescribing doctor's
--    active signature at that moment (image), else none (stamp). At any other update both stay as they were, so a later new or
--    removed signature never changes an Rx that is already signed; a header that is not signed carries neither.
-- Refusals: 42501 CLINIC_MANAGE_ONLY (not clinic:manage in the active, full clinic), P0001 LOGO_OBJECT_INVALID, INPUT_INVALID.

-- 1. Columns ----------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenants ADD COLUMN logo_path text;
ALTER TABLE public.tenants ADD COLUMN logo_sha256 text;
ALTER TABLE public.tenants ADD CONSTRAINT tenants_logo_path_shape
    CHECK (logo_path IS NULL
           OR logo_path ~ ('^' || id::text || '/logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$'));
ALTER TABLE public.tenants ADD CONSTRAINT tenants_logo_pair
    CHECK ((logo_path IS NULL) = (logo_sha256 IS NULL) AND (logo_sha256 IS NULL OR logo_sha256 ~ '^[0-9a-f]{64}$'));
COMMENT ON COLUMN public.tenants.logo_path IS
    'CLQ-33: the clinic logo, the object <tenant>/logo-<uuid>.(png|jpg) in the private clinic-logos bucket (a storage path, never a '
    'URL). Written only by set_clinic_logo / clear_clinic_logo; printed on blank-paper prescriptions inside a fixed box.';
COMMENT ON COLUMN public.tenants.logo_sha256 IS
    'CLQ-33: hex SHA-256 of the logo object''s bytes; the prescription renderer draws the logo only when the downloaded bytes match.';

-- 2. Storage ----------------------------------------------------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('clinic-logos', 'clinic-logos', false, 262144, ARRAY['image/png', 'image/jpeg'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 262144, allowed_mime_types = ARRAY['image/png', 'image/jpeg'];

CREATE POLICY clinic_logos_insert_manage ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'clinic-logos'
    AND (SELECT public.session_is_live())
    AND name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$'
    AND split_part(name, '/', 1) IN (SELECT t::text FROM authz.tenant_ids_with('clinic:manage') t)
    AND split_part(name, '/', 1) IN (SELECT t::text FROM authz.full_tenant_ids() t)
  );

CREATE POLICY clinic_logos_select_member ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'clinic-logos'
    AND split_part(name, '/', 1) IN (SELECT t::text FROM authz.full_tenant_ids() t)
  );

-- 3. Commands ---------------------------------------------------------------------------------------------------------------------------
-- The caller's active, full clinic where they hold clinic:manage, with their primary role (for the audit row). CLINIC_MANAGE_ONLY
-- otherwise. Invoker; called only from the definer commands below.
CREATE FUNCTION private.clinic_logo_context(OUT o_tenant uuid, OUT o_role text)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'CLINIC_MANAGE_ONLY' USING ERRCODE = '42501';
    END IF;
    SELECT m.tenant_id, m.role INTO o_tenant, o_role
      FROM public.memberships m
     WHERE m.user_id = v_uid
       AND m.status = 'active'
       AND m.tenant_id = authz.active_tenant_id()
       AND m.tenant_id IN (SELECT authz.full_tenant_ids())
       AND m.tenant_id IN (SELECT authz.tenant_ids_with('clinic:manage'));
    IF o_tenant IS NULL THEN
        RAISE EXCEPTION 'CLINIC_MANAGE_ONLY' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.clinic_logo_context() FROM PUBLIC, anon, authenticated, service_role;

-- Queues every object of the clinic's logo folder except p_keep for deletion (replaced, removed, or uploaded and never set).
CREATE FUNCTION private.clinic_logo_queue_others(p_tenant uuid, p_keep text, p_reason text)
RETURNS integer
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    WITH q AS (
        INSERT INTO ops.storage_deletions (bucket, path, tenant_id, reason)
        SELECT 'clinic-logos', o.name, p_tenant, p_reason
          FROM storage.objects o
         WHERE o.bucket_id = 'clinic-logos'
           AND o.name LIKE p_tenant::text || '/%'
           AND o.name IS DISTINCT FROM p_keep
        ON CONFLICT (bucket, path) DO NOTHING
        RETURNING 1
    )
    SELECT count(*)::integer FROM q
$$;
REVOKE ALL ON FUNCTION private.clinic_logo_queue_others(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.set_clinic_logo(p_path text, p_sha256 text, p_md5 text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
    v_prev text;
    v_queued integer;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.clinic_logo_context();
    IF p_path IS NULL OR p_sha256 IS NULL OR p_md5 IS NULL
       OR p_sha256 !~ '^[0-9a-f]{64}$' OR p_md5 !~ '^[0-9a-f]{32}$'
       OR p_path !~ ('^' || v_ctx.o_tenant::text || '/logo-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg)$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The clinic row first: concurrent sets queue each other's objects only after this check (no set of an object queued meanwhile).
    SELECT t.logo_path INTO v_prev FROM public.tenants t WHERE t.id = v_ctx.o_tenant FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM storage.objects o
                    WHERE o.bucket_id = 'clinic-logos' AND o.name = p_path
                      AND o.owner_id = v_uid::text
                      AND (o.metadata ->> 'size') ~ '^[0-9]{1,9}$'
                      AND (o.metadata ->> 'size')::integer BETWEEN 67 AND 262144
                      AND lower(btrim(o.metadata ->> 'eTag', '"')) = p_md5)
       OR EXISTS (SELECT 1 FROM ops.storage_deletions d WHERE d.bucket = 'clinic-logos' AND d.path = p_path) THEN
        RAISE EXCEPTION 'LOGO_OBJECT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.tenants t SET logo_path = p_path, logo_sha256 = p_sha256, updated_at = now() WHERE t.id = v_ctx.o_tenant;
    v_queued := private.clinic_logo_queue_others(v_ctx.o_tenant, p_path, 'clinic_logo_replaced');

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'clinic.logo_set', 'clinic', v_ctx.o_tenant,
            jsonb_build_object('sha256', p_sha256, 'replaced', v_prev IS NOT NULL));
    RETURN jsonb_build_object('path', p_path, 'replaced', v_prev IS NOT NULL, 'queued', v_queued);
END;
$$;
REVOKE ALL ON FUNCTION public.set_clinic_logo(text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.set_clinic_logo(text, text, text) TO authenticated;
COMMENT ON FUNCTION public.set_clinic_logo(text, text, text) IS
    'CLQ-33: the clinic''s logo becomes the object at p_path in clinic-logos: live session, clinic:manage in the active, full clinic '
    '(CLINIC_MANAGE_ONLY), the clinic''s own folder and shape (INPUT_INVALID), an object the caller uploaded, 67..262144 bytes, whose '
    'MD5 (ETag) is p_md5 and that is not queued for deletion (LOGO_OBJECT_INVALID). Queues the folder''s other objects for deletion; '
    'audits clinic.logo_set.';

CREATE FUNCTION public.clear_clinic_logo()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
    v_prev text;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.clinic_logo_context();
    SELECT t.logo_path INTO v_prev FROM public.tenants t WHERE t.id = v_ctx.o_tenant FOR UPDATE;
    UPDATE public.tenants t SET logo_path = NULL, logo_sha256 = NULL, updated_at = now()
     WHERE t.id = v_ctx.o_tenant AND t.logo_path IS NOT NULL;
    PERFORM private.clinic_logo_queue_others(v_ctx.o_tenant, NULL, 'clinic_logo_removed');
    IF v_prev IS NULL THEN
        RETURN jsonb_build_object('removed', false);
    END IF;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'clinic.logo_removed', 'clinic', v_ctx.o_tenant, '{}'::jsonb);
    RETURN jsonb_build_object('removed', true);
END;
$$;
REVOKE ALL ON FUNCTION public.clear_clinic_logo() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.clear_clinic_logo() TO authenticated;
COMMENT ON FUNCTION public.clear_clinic_logo() IS
    'CLQ-33: removes the clinic''s logo (live session, clinic:manage in the active, full clinic; CLINIC_MANAGE_ONLY), queues every '
    'object of the clinic''s logo folder for deletion; audits clinic.logo_removed when there was one. Signed prescriptions keep their '
    'archived PDFs.';

-- 4. Purge and storage queue ------------------------------------------------------------------------------------------------------------
ALTER TABLE ops.storage_deletions DROP CONSTRAINT IF EXISTS storage_deletions_bucket_check;
ALTER TABLE ops.storage_deletions ADD CONSTRAINT storage_deletions_bucket_check
    CHECK (bucket IN ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures', 'clinic-logos'));

CREATE OR REPLACE FUNCTION private.tenant_storage(p_tenant uuid)
RETURNS TABLE (objects integer, bytes bigint)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select count(*)::int, coalesce(sum((o.metadata ->> 'size')::bigint), 0)
    from storage.objects o
   where o.bucket_id in ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures', 'clinic-logos')
     and (o.name like p_tenant::text || '/%' or o.name like 'tenants/' || p_tenant::text || '/%')
$$;

-- 000212 text, with the clinic-logos bucket queued and the logo columns cleared on the tombstone.
CREATE OR REPLACE FUNCTION private.purge_finish_tenant(p_batch public.purge_batches, p_tenant uuid, p_now timestamptz)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_name text;
    v_store record;
    v_sub public.tenant_subscriptions;
BEGIN
    SELECT t.name INTO v_name FROM public.tenants t WHERE t.id = p_tenant FOR UPDATE;
    SELECT * INTO v_store FROM private.tenant_storage(p_tenant);
    INSERT INTO ops.storage_deletions (bucket, path, tenant_id, reason)
    SELECT o.bucket_id, o.name, p_tenant, 'tenant_purge'
      FROM storage.objects o
     WHERE o.bucket_id IN ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures', 'clinic-logos')
       AND (o.name LIKE p_tenant::text || '/%' OR o.name LIKE 'tenants/' || p_tenant::text || '/%')
    ON CONFLICT (bucket, path) DO NOTHING;

    -- The tombstone: id and name stay (survivors reference the row); every other optional column is cleared.
    UPDATE public.tenants t
       SET address = NULL, phone = NULL, email = NULL, logo_url = NULL, logo_path = NULL, logo_sha256 = NULL, registration_number = NULL,
           gstin = NULL, clinical_establishment_reg_no = NULL, state_medical_council_reg_no = NULL, drug_license_no = NULL,
           purged_at = p_now, updated_at = p_now
     WHERE t.id = p_tenant;

    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant FOR UPDATE;
    UPDATE public.tenant_subscriptions s
       SET status = 'purged', purged_at = p_now, comp_until = NULL, version = s.version + 1, updated_at = p_now
     WHERE s.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (p_tenant, 'base', 'subscription.purged', v_sub.status, 'purged', 'platform_admin', p_batch.approved_by, NULL,
            jsonb_build_object('batch_id', p_batch.id));

    UPDATE public.deletion_certificates c
       SET storage_objects = v_store.objects, storage_bytes = v_store.bytes, purged_at = p_now
     WHERE c.tenant_id = p_tenant;
    IF NOT FOUND THEN
        INSERT INTO public.deletion_certificates (tenant_id, batch_id, clinic_name, counts, storage_objects, storage_bytes,
                                                  backup_retention_note, purged_at, notify_email)
        VALUES (p_tenant, p_batch.id, coalesce(v_name, 'Clinic'), coalesce(p_batch.dry_run -> 'tenants' -> p_tenant::text -> 'counts', '{}'::jsonb),
                v_store.objects, v_store.bytes, 'Copies may persist in encrypted backups for up to 30 days.', p_now,
                p_batch.dry_run -> 'tenants' -> p_tenant::text ->> 'owner_email');
    END IF;
    -- 13C-06a (iso M-1, adv M2): the owner's address stays only on the certificate until the notice is sent.
    UPDATE public.purge_batches b SET dry_run = jsonb_set(b.dry_run, ARRAY['tenants', p_tenant::text],
                                                          (b.dry_run -> 'tenants' -> p_tenant::text) - 'owner_email')
     WHERE b.id = p_batch.id AND b.dry_run -> 'tenants' ? p_tenant::text;
END;
$$;

-- 5. The signature frozen at signing ----------------------------------------------------------------------------------------------------
-- SECURITY DEFINER: the signing command runs as the signer (or the owner); the doctor's active signature row is read here whoever signs,
-- and only its id goes onto the prescription.
CREATE FUNCTION private.prescriptions_signature_freeze()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sig uuid;
BEGIN
    IF NEW.signed_at IS NULL THEN
        NEW.signature_id := NULL;
        NEW.signature_mode := NULL;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.signed_at IS NOT DISTINCT FROM OLD.signed_at AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
        -- Not a signing: what was frozen stays frozen.
        NEW.signature_id := OLD.signature_id;
        NEW.signature_mode := OLD.signature_mode;
        RETURN NEW;
    END IF;
    -- Only the prescribing doctor signing themself signs with their image; anyone else (the owner signing for them, a system path with
    -- no session) signs with the stamp.
    IF auth.uid() IS NOT DISTINCT FROM NEW.doctor_id THEN
        SELECT s.id INTO v_sig
          FROM public.doctor_signatures s
         WHERE s.tenant_id = NEW.tenant_id AND s.user_id = NEW.doctor_id AND s.retired_at IS NULL;
    END IF;
    NEW.signature_id := v_sig;
    NEW.signature_mode := CASE WHEN v_sig IS NULL THEN 'stamp' ELSE 'image' END;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.prescriptions_signature_freeze() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.prescriptions_signature_freeze() IS
    'CLQ-33: BEFORE INSERT OR UPDATE on prescriptions, every writer. When a header is signed (signed_at set or changed, or a new version '
    'signed) signature_id / signature_mode become the prescribing doctor''s active signature (image) or none (stamp); at any other update '
    'both keep their values; an unsigned header carries neither.';
-- Named after prescriptions_seal_guard: BEFORE triggers run in name order, so the seal guard compares the rows first and this
-- trigger never changes a sealed header (it only re-asserts the frozen values there).
CREATE TRIGGER prescriptions_signature_freeze
    BEFORE INSERT OR UPDATE ON public.prescriptions
    FOR EACH ROW EXECUTE FUNCTION private.prescriptions_signature_freeze();

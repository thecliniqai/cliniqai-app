-- Migration: 000212_clq32_doctor_signatures.sql
-- CLQ-32 PR 1 (plan clinicOS-plans/CLQ-32-33-RX-SIGNATURE-PLAN.md "Signature storage", "Sign on my phone", PO decisions D2, D3, D4, D6):
-- the doctor's own signature image, captured by upload, by drawing, or on a phone through a one-time QR link, and activated only by the
-- doctor after a recent password (or authenticator) proof. Nothing here renders a signature: the Rx PDF reads it in PR 2.
--
-- 1. public.doctor_signatures: one row per ACTIVATED signature version (tenant, doctor, version, storage path, SHA-256, size, source);
--    at most one active row (retired_at IS NULL) per doctor and clinic. A row never changes except retired_at NULL -> a time (guard
--    trigger). RLS: the doctor reads only their own rows in the active, full clinic; no API role writes (definer commands only).
--    Clinic members (owner, admin, other doctors) have no direct read: the PDF renderer reads it as the signer (PR 2).
-- 2. public.doctor_signature_pending: the pending slot, one per doctor and clinic (the PNG bytes, at most 150 KB). Written by
--    stage_doctor_signature (the doctor's upload or drawing) or submit_signature_capture (the phone page, token only). A pending image
--    is never active: only activate_doctor_signature moves it into doctor_signatures. The doctor reads (preview) and discards
--    (DELETE) their own row; nothing else.
-- 3. public.doctor_signature_captures: the "Sign on my phone" tokens. Random 256 bits, only the SHA-256 is stored
--    (public.share_token_hash, the 000022 pattern), bound to tenant + doctor, 10-minute expiry, single use (the first accepted upload
--    consumes it), at most 3 upload attempts per token, at most 5 tokens per doctor per hour; a new token revokes the doctor's older
--    open ones. No API role reads or writes the table.
-- 4. public.doctor_signature_settings: the per-doctor "Print my signature too" (D2, default off).
-- 5. Private bucket `doctor-signatures`: PNG only, <= 150 KB, `<tenant>/<doctor>/sig_v<n>.png`. Write-once: INSERT only by the doctor
--    themself (live session, doctor role), only at the version the database reserved for their pending image; no UPDATE, no DELETE
--    policy. SELECT: the doctor's own objects only. Activation checks the object's size and MD5 against the pending bytes. The
--    clinic export leaves the bucket, the pending images and the tokens out.
-- 6. public.prescriptions gains signature_id and signature_mode (nullable; frozen at signing by PR 2). The FK names the prescribing
--    doctor's own signature (tenant, doctor, id).
-- 7. Commands (SECURITY DEFINER, search_path ''): stage_doctor_signature, start_signature_capture, signature_capture_info (anon),
--    submit_signature_capture (anon), activate_doctor_signature (live session + recent auth, D3; audited), remove_doctor_signature
--    (audited), set_doctor_signature_print. Every signed-in command acts only for auth.uid() in the active, full clinic and only
--    when the caller holds the doctor role there (D6): no command takes a user or tenant argument.
-- 8. Retention: ret_doctor_signature_captures_1d (dry_run until approved, like every rule) deletes tokens a day after they expired,
--    were used or revoked, and pending images older than a day. The purge and its storage queue learn the new bucket; the clinic
--    export drops the token hash.
-- Refusals: 42501 SIGNATURE_DOCTOR_ONLY (not a doctor of the active, full clinic), P0001 RECENT_AUTH_REQUIRED (000175),
-- P0001 SIGNATURE_RATE_LIMITED, SIGNATURE_PNG_INVALID, SIGNATURE_NOT_PENDING, SIGNATURE_PENDING_CHANGED, SIGNATURE_OBJECT_INVALID,
-- INPUT_INVALID. Fixed names, no row data. The anon functions answer a status, never an id.

-- 1. Signatures -----------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.doctor_signatures (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users (id),
    version integer NOT NULL CHECK (version BETWEEN 1 AND 999999999),
    storage_path text NOT NULL,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    width integer NOT NULL CHECK (width BETWEEN 1 AND 600),
    height integer NOT NULL CHECK (height BETWEEN 1 AND 200),
    byte_size integer NOT NULL CHECK (byte_size BETWEEN 67 AND 153600),
    source text NOT NULL CHECK (source IN ('upload', 'draw', 'phone')),
    created_at timestamptz NOT NULL DEFAULT now(),
    retired_at timestamptz,
    CONSTRAINT doctor_signatures_version_key UNIQUE (tenant_id, user_id, version),
    CONSTRAINT doctor_signatures_owner_key UNIQUE (tenant_id, user_id, id),
    CONSTRAINT doctor_signatures_path_shape
        CHECK (storage_path = tenant_id::text || '/' || user_id::text || '/sig_v' || version::text || '.png'),
    CONSTRAINT doctor_signatures_retired_after_created CHECK (retired_at IS NULL OR retired_at >= created_at)
);
CREATE UNIQUE INDEX doctor_signatures_one_active ON public.doctor_signatures (tenant_id, user_id) WHERE retired_at IS NULL;
CREATE INDEX doctor_signatures_user_id ON public.doctor_signatures (user_id);
COMMENT ON TABLE public.doctor_signatures IS
    'CLQ-32: the doctor''s activated signature images (one row per version; at most one active, retired_at IS NULL). Written only by '
    'activate_doctor_signature / remove_doctor_signature; a row never changes except retired_at NULL -> a time. SELECT: the doctor''s own rows '
    'in the active, full clinic. The image is the write-once object at storage_path in the private doctor-signatures bucket.';

ALTER TABLE public.doctor_signatures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doctor_signatures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doctor_signatures TO authenticated, service_role;
CREATE POLICY doctor_signatures_select_own ON public.doctor_signatures
    FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()) AND tenant_id IN (SELECT authz.full_tenant_ids()));

-- A signature row is immutable: only retired_at may be set, once (old prescriptions keep the version they were signed with).
CREATE FUNCTION private.doctor_signatures_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF OLD.retired_at IS NOT NULL
       OR NEW.retired_at IS NULL
       OR (to_jsonb(NEW) - 'retired_at') IS DISTINCT FROM (to_jsonb(OLD) - 'retired_at') THEN
        RAISE EXCEPTION 'SIGNATURE_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.doctor_signatures_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER doctor_signatures_guard BEFORE UPDATE ON public.doctor_signatures
    FOR EACH ROW EXECUTE FUNCTION private.doctor_signatures_guard();

-- 2. Pending slot ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.doctor_signature_pending (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    png bytea NOT NULL CHECK (octet_length(png) BETWEEN 67 AND 153600),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    width integer NOT NULL CHECK (width BETWEEN 1 AND 600),
    height integer NOT NULL CHECK (height BETWEEN 1 AND 200),
    source text NOT NULL CHECK (source IN ('upload', 'draw', 'phone')),
    capture_id uuid,
    -- The object version this image may be uploaded at (private.signature_reserve_version); the storage INSERT policy admits only it.
    version integer NOT NULL CHECK (version BETWEEN 1 AND 999999999),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, user_id),
    CONSTRAINT doctor_signature_pending_capture_source CHECK ((source = 'phone') = (capture_id IS NOT NULL))
);
CREATE INDEX doctor_signature_pending_user_id ON public.doctor_signature_pending (user_id);
COMMENT ON TABLE public.doctor_signature_pending IS
    'CLQ-32: the doctor''s pending signature (one per doctor and clinic): staged by stage_doctor_signature or by the phone page '
    '(submit_signature_capture), never active until activate_doctor_signature (D3, D4). The doctor reads and discards their own row.';

ALTER TABLE public.doctor_signature_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doctor_signature_pending FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, DELETE ON public.doctor_signature_pending TO authenticated;
GRANT SELECT ON public.doctor_signature_pending TO service_role;
CREATE POLICY doctor_signature_pending_select_own ON public.doctor_signature_pending
    FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()) AND tenant_id IN (SELECT authz.full_tenant_ids()));
CREATE POLICY doctor_signature_pending_delete_own ON public.doctor_signature_pending
    FOR DELETE TO authenticated
    USING (user_id = (SELECT auth.uid()) AND tenant_id IN (SELECT authz.full_tenant_ids()));

-- 3. Capture tokens -------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.doctor_signature_captures (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    revoked_at timestamptz,
    upload_attempts integer NOT NULL DEFAULT 0 CHECK (upload_attempts BETWEEN 0 AND 3),
    CONSTRAINT doctor_signature_captures_ttl CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '10 minutes')
);
CREATE INDEX doctor_signature_captures_user_created ON public.doctor_signature_captures (user_id, created_at);
CREATE INDEX doctor_signature_captures_tenant_user ON public.doctor_signature_captures (tenant_id, user_id);
COMMENT ON TABLE public.doctor_signature_captures IS
    'CLQ-32: "Sign on my phone" tokens: SHA-256 only (share_token_hash), bound to tenant + doctor, 10 minutes, single use, 3 upload '
    'attempts, 5 per doctor per hour. Written and read only by the signature commands; no API role holds a privilege.';

ALTER TABLE public.doctor_signature_captures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doctor_signature_captures FROM PUBLIC, anon, authenticated, service_role;

-- 4. Settings -------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.doctor_signature_settings (
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    print_signature boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX doctor_signature_settings_user_id ON public.doctor_signature_settings (user_id);
COMMENT ON TABLE public.doctor_signature_settings IS
    'CLQ-32 (D2): the doctor''s "Print my signature too" (default off: a printed Rx keeps a blank space for a pen signature). '
    'Written only by set_doctor_signature_print; the doctor reads their own row.';

ALTER TABLE public.doctor_signature_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doctor_signature_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doctor_signature_settings TO authenticated, service_role;
CREATE POLICY doctor_signature_settings_select_own ON public.doctor_signature_settings
    FOR SELECT TO authenticated
    USING (user_id = (SELECT auth.uid()) AND tenant_id IN (SELECT authz.full_tenant_ids()));

-- 5. Storage --------------------------------------------------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('doctor-signatures', 'doctor-signatures', false, 153600, ARRAY['image/png'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 153600, allowed_mime_types = ARRAY['image/png'];

-- Write-once: INSERT only (uploads use `upsert: false`), no UPDATE and no DELETE policy. The only name a doctor may write is the version
-- the database reserved for their pending image (doctor_signature_pending.version): one object per staged image, never an activated
-- version again, never another folder. A live session and the doctor role in the active, full clinic are required. Activation then
-- checks the object's size and MD5 (the storage ETag) against the pending bytes.
CREATE POLICY doctor_signatures_insert_own ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'doctor-signatures'
    AND (SELECT public.session_is_live())
    AND EXISTS (
        SELECT 1
          FROM public.doctor_signature_pending p
          JOIN public.memberships m
            ON m.tenant_id = p.tenant_id AND m.user_id = p.user_id AND m.status = 'active' AND 'doctor' = ANY (m.roles)
         WHERE p.user_id = (SELECT auth.uid())
           AND p.tenant_id IN (SELECT authz.full_tenant_ids())
           AND name = p.tenant_id::text || '/' || p.user_id::text || '/sig_v' || p.version::text || '.png')
  );

CREATE POLICY doctor_signatures_select_own ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'doctor-signatures'
    AND split_part(name, '/', 2) = (SELECT auth.uid())::text
    AND split_part(name, '/', 1) IN (SELECT t::text FROM authz.full_tenant_ids() t)
  );

-- 6. Prescriptions: the signature frozen at signing (written by PR 2) -----------------------------------------------------------------
ALTER TABLE public.prescriptions ADD COLUMN signature_id uuid;
ALTER TABLE public.prescriptions ADD COLUMN signature_mode text;
ALTER TABLE public.prescriptions ADD CONSTRAINT prescriptions_signature_mode_check
    CHECK (signature_mode IS NULL OR signature_mode IN ('image', 'stamp'));
ALTER TABLE public.prescriptions ADD CONSTRAINT prescriptions_signature_image_needs_id
    CHECK (signature_mode IS DISTINCT FROM 'image' OR signature_id IS NOT NULL);
ALTER TABLE public.prescriptions ADD CONSTRAINT prescriptions_signature_fkey
    FOREIGN KEY (tenant_id, doctor_id, signature_id) REFERENCES public.doctor_signatures (tenant_id, user_id, id);
CREATE INDEX prescriptions_signature ON public.prescriptions (tenant_id, doctor_id, signature_id);
COMMENT ON COLUMN public.prescriptions.signature_id IS
    'CLQ-32: the prescribing doctor''s signature version frozen when the Rx is signed (PR 2); NULL before signing or in stamp mode.';
COMMENT ON COLUMN public.prescriptions.signature_mode IS
    'CLQ-32: image | stamp, frozen when the Rx is signed (PR 2); NULL before signing.';

-- 7. Commands -------------------------------------------------------------------------------------------------------------------------
-- The caller's active, full clinic where they hold the doctor role, with their primary role (for the audit row). Raises
-- SIGNATURE_DOCTOR_ONLY otherwise. Invoker; called only from the definer commands below.
CREATE FUNCTION private.signature_doctor_context(OUT o_tenant uuid, OUT o_role text)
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
     WHERE m.user_id = v_uid
       AND m.tenant_id = authz.active_tenant_id()
       AND m.tenant_id IN (SELECT authz.full_tenant_ids())
       AND m.status = 'active'
       AND 'doctor' = ANY (m.roles);
    IF o_tenant IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_DOCTOR_ONLY' USING ERRCODE = '42501';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.signature_doctor_context() FROM PUBLIC, anon, authenticated, service_role;

-- The PNG facts the server trusts, from a walk over every chunk (no CRC here; the app checks CRCs and the inflated size too):
-- the PNG signature, IHDR first (13 bytes, 1..600 x 1..200, a valid bit depth and colour type, compression and filter 0, not
-- interlaced), then only PLTE / tRNS (before the image data), one contiguous run of IDAT, and IEND last, ending exactly at the end of
-- the bytes; 67..153600 bytes. Any other chunk (animation frames, colour profiles, text, private chunks) is refused, so what a browser
-- previews is what a PDF renderer prints. NULL when invalid.
CREATE FUNCTION private.signature_png_info(p_png bytea, OUT o_width integer, OUT o_height integer)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_len integer := octet_length(p_png);
    v_pos integer := 8;
    v_clen bigint;
    v_type bytea;
    v_w integer;
    v_h integer;
    v_depth integer;
    v_ctype integer;
    v_idat boolean := false;
    v_idat_done boolean := false;
    v_plte boolean := false;
    v_trns boolean := false;
BEGIN
    IF p_png IS NULL OR v_len < 67 OR v_len > 153600 OR substring(p_png FROM 1 FOR 8) <> '\x89504e470d0a1a0a'::bytea THEN
        RETURN;
    END IF;
    LOOP
        IF v_pos + 12 > v_len THEN
            RETURN;
        END IF;
        v_clen := get_byte(p_png, v_pos)::bigint * 16777216 + get_byte(p_png, v_pos + 1) * 65536
                  + get_byte(p_png, v_pos + 2) * 256 + get_byte(p_png, v_pos + 3);
        IF v_pos + 12 + v_clen > v_len THEN
            RETURN;
        END IF;
        v_type := substring(p_png FROM v_pos + 5 FOR 4);
        IF v_pos = 8 THEN
            -- IHDR, first and only once.
            IF v_type <> '\x49484452'::bytea OR v_clen <> 13
               OR get_byte(p_png, 16) <> 0 OR get_byte(p_png, 17) <> 0 OR get_byte(p_png, 20) <> 0 OR get_byte(p_png, 21) <> 0 THEN
                RETURN;
            END IF;
            v_w := get_byte(p_png, 18) * 256 + get_byte(p_png, 19);
            v_h := get_byte(p_png, 22) * 256 + get_byte(p_png, 23);
            v_depth := get_byte(p_png, 24);
            v_ctype := get_byte(p_png, 25);
            IF v_w NOT BETWEEN 1 AND 600 OR v_h NOT BETWEEN 1 AND 200
               OR get_byte(p_png, 26) <> 0 OR get_byte(p_png, 27) <> 0 OR get_byte(p_png, 28) <> 0
               OR NOT ((v_ctype = 0 AND v_depth IN (1, 2, 4, 8, 16)) OR (v_ctype = 3 AND v_depth IN (1, 2, 4, 8))
                       OR (v_ctype IN (2, 4, 6) AND v_depth IN (8, 16))) THEN
                RETURN;
            END IF;
        ELSIF v_type = '\x49444154'::bytea THEN
            IF v_idat_done OR (v_ctype = 3 AND NOT v_plte) THEN
                RETURN;
            END IF;
            v_idat := true;
        ELSE
            IF v_idat THEN
                v_idat_done := true;
            END IF;
            IF v_type = '\x504c5445'::bytea THEN
                IF v_plte OR v_idat OR v_trns OR v_ctype IN (0, 4) OR v_clen NOT BETWEEN 3 AND 768 OR v_clen % 3 <> 0 THEN
                    RETURN;
                END IF;
                v_plte := true;
            ELSIF v_type = '\x74524e53'::bytea THEN
                IF v_trns OR v_idat OR v_ctype IN (4, 6) THEN
                    RETURN;
                END IF;
                v_trns := true;
            ELSIF v_type = '\x49454e44'::bytea THEN
                IF v_clen <> 0 OR NOT v_idat OR v_pos + 12 <> v_len THEN
                    RETURN;
                END IF;
                o_width := v_w;
                o_height := v_h;
                RETURN;
            ELSE
                RETURN;
            END IF;
        END IF;
        v_pos := v_pos + 12 + v_clen::integer;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION private.signature_png_info(bytea) FROM PUBLIC, anon, authenticated, service_role;

-- base64 text to bytes; NULL for anything that is not base64 or is larger than the bucket allows.
CREATE FUNCTION private.signature_decode(p_text text)
RETURNS bytea
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
    IF p_text IS NULL OR length(p_text) > 204800 OR p_text !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
        RETURN NULL;
    END IF;
    RETURN decode(p_text, 'base64');
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.signature_decode(text) FROM PUBLIC, anon, authenticated, service_role;

-- The object version a new pending image may be uploaded at: one above both the doctor's last activated version and every object
-- already in their folder (an upload whose activation failed is skipped, never re-written). Internal.
CREATE FUNCTION private.signature_reserve_version(p_tenant uuid, p_user uuid)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT (1 + greatest(
        coalesce((SELECT max(s.version) FROM public.doctor_signatures s WHERE s.tenant_id = p_tenant AND s.user_id = p_user), 0),
        coalesce((SELECT max(substring(o.name FROM '/sig_v([0-9]{1,9})\.png$')::bigint) FROM storage.objects o
                   WHERE o.bucket_id = 'doctor-signatures' AND o.name LIKE p_tenant::text || '/' || p_user::text || '/%'), 0)))::integer;
$$;
REVOKE ALL ON FUNCTION private.signature_reserve_version(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Objects in the doctor's folder that never became a signature (an upload whose activation failed). At most 5 at a time: a new image
-- is refused until the retention sweep removes them (a day later). Internal.
CREATE FUNCTION private.signature_orphans(p_tenant uuid, p_user uuid)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT count(*)::integer FROM storage.objects o
     WHERE o.bucket_id = 'doctor-signatures' AND o.name LIKE p_tenant::text || '/' || p_user::text || '/%'
       AND NOT EXISTS (SELECT 1 FROM public.doctor_signatures s WHERE s.storage_path = o.name);
$$;
REVOKE ALL ON FUNCTION private.signature_orphans(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Ends the doctor's open "Sign on my phone" codes (a new image from the computer, an activation or a removal makes them stale). Internal.
CREATE FUNCTION private.signature_revoke_captures(p_tenant uuid, p_user uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = ''
AS $$
    UPDATE public.doctor_signature_captures c SET revoked_at = now()
     WHERE c.tenant_id = p_tenant AND c.user_id = p_user AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > now();
$$;
REVOKE ALL ON FUNCTION private.signature_revoke_captures(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 7a. The doctor's upload or drawing goes into the pending slot (replacing any earlier pending image).
CREATE FUNCTION public.stage_doctor_signature(p_png text, p_source text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
    v_png bytea;
    v_info record;
    v_sha text;
    v_version integer;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.signature_doctor_context();
    IF p_source IS NULL OR p_source NOT IN ('upload', 'draw') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_png := private.signature_decode(p_png);
    SELECT * INTO v_info FROM private.signature_png_info(v_png);
    IF v_info.o_width IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_PNG_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- One doctor at a time (the reserved version and the orphan count are one decision).
    PERFORM pg_advisory_xact_lock(hashtextextended('doctor_signature:' || v_ctx.o_tenant::text || ':' || v_uid::text, 0));
    IF private.signature_orphans(v_ctx.o_tenant, v_uid) >= 5 THEN
        RAISE EXCEPTION 'SIGNATURE_TOO_MANY_UPLOADS' USING ERRCODE = 'P0001';
    END IF;
    PERFORM private.signature_revoke_captures(v_ctx.o_tenant, v_uid);
    v_sha := encode(pg_catalog.sha256(v_png), 'hex');
    v_version := private.signature_reserve_version(v_ctx.o_tenant, v_uid);
    INSERT INTO public.doctor_signature_pending AS p (tenant_id, user_id, png, sha256, width, height, source, capture_id, version, created_at)
    VALUES (v_ctx.o_tenant, v_uid, v_png, v_sha, v_info.o_width, v_info.o_height, p_source, NULL, v_version, now())
    ON CONFLICT (tenant_id, user_id) DO UPDATE
       SET png = EXCLUDED.png, sha256 = EXCLUDED.sha256, width = EXCLUDED.width, height = EXCLUDED.height,
           source = EXCLUDED.source, capture_id = NULL, version = EXCLUDED.version, created_at = EXCLUDED.created_at;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'doctor_signature.pending_staged', 'doctor_signature', NULL,
            jsonb_build_object('source', p_source, 'sha256', v_sha, 'version', v_version));
    RETURN jsonb_build_object('sha256', v_sha, 'width', v_info.o_width, 'height', v_info.o_height, 'version', v_version);
END;
$$;
REVOKE ALL ON FUNCTION public.stage_doctor_signature(text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.stage_doctor_signature(text, text) TO authenticated;
COMMENT ON FUNCTION public.stage_doctor_signature(text, text) IS
    'CLQ-32: the doctor''s own upload or drawing (base64 PNG, re-validated chunk by chunk: IHDR <= 600x200, PLTE/tRNS/IDAT/IEND only, '
    '<= 150 KB) into their pending slot in the active, full clinic, with the object version it may be uploaded at. Live session, doctor '
    'role only (SIGNATURE_DOCTOR_ONLY); at most 5 unconfirmed uploads (SIGNATURE_TOO_MANY_UPLOADS); ends open phone codes; audited '
    '(doctor_signature.pending_staged). Never activates. Result: sha256, width, height, version.';

-- 7b. "Sign on my phone": a one-time token (raw token returned once, only its hash stored).
CREATE FUNCTION public.start_signature_capture()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
    v_token text := encode(extensions.gen_random_bytes(32), 'hex');
    v_row public.doctor_signature_captures;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.signature_doctor_context();
    -- One doctor at a time: the hourly count and the insert are one decision.
    PERFORM pg_advisory_xact_lock(hashtextextended('doctor_signature_capture:' || v_uid::text, 0));
    IF (SELECT count(*) FROM public.doctor_signature_captures c
         WHERE c.user_id = v_uid AND c.created_at > now() - INTERVAL '1 hour') >= 5 THEN
        RAISE EXCEPTION 'SIGNATURE_RATE_LIMITED' USING ERRCODE = 'P0001';
    END IF;
    -- A new code replaces the doctor's earlier open ones.
    PERFORM private.signature_revoke_captures(v_ctx.o_tenant, v_uid);
    INSERT INTO public.doctor_signature_captures (tenant_id, user_id, token_hash, created_at, expires_at)
    VALUES (v_ctx.o_tenant, v_uid, public.share_token_hash(v_token), now(), now() + INTERVAL '10 minutes')
    RETURNING * INTO v_row;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'doctor_signature.capture_started', 'doctor_signature_capture', v_row.id, '{}'::jsonb);
    RETURN jsonb_build_object('capture_id', v_row.id, 'token', v_token, 'expires_at', v_row.expires_at);
END;
$$;
REVOKE ALL ON FUNCTION public.start_signature_capture() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.start_signature_capture() TO authenticated;
COMMENT ON FUNCTION public.start_signature_capture() IS
    'CLQ-32: a "Sign on my phone" token for the calling doctor in the active, full clinic: 256 random bits returned once, SHA-256 stored, '
    '10 minutes, single use; at most 5 per doctor per hour (SIGNATURE_RATE_LIMITED); revokes the doctor''s earlier open tokens. Live '
    'session, doctor role only; audited (doctor_signature.capture_started).';

-- The token's row, or NULL. Internal.
CREATE FUNCTION private.signature_capture_by_token(p_token text)
RETURNS public.doctor_signature_captures
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT c.* FROM public.doctor_signature_captures c
     WHERE p_token ~ '^[0-9a-f]{64}$' AND c.token_hash = public.share_token_hash(p_token);
$$;
REVOKE ALL ON FUNCTION private.signature_capture_by_token(text) FROM PUBLIC, anon, authenticated, service_role;

-- A capture's state for the phone page: ok | used | exhausted | expired | not_found. A doctor who no longer holds the doctor role in an
-- active membership, or a clinic that is not `full`, answers not_found (nothing to offer).
CREATE FUNCTION private.signature_capture_state(p_row public.doctor_signature_captures)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT CASE
        WHEN p_row.id IS NULL THEN 'not_found'
        WHEN NOT EXISTS (SELECT 1 FROM public.memberships m
                          WHERE m.tenant_id = p_row.tenant_id AND m.user_id = p_row.user_id
                            AND m.status = 'active' AND 'doctor' = ANY (m.roles))
             OR billing_internal.tenant_access_level(p_row.tenant_id, now()) IS DISTINCT FROM 'full' THEN 'not_found'
        WHEN p_row.used_at IS NOT NULL THEN 'used'
        WHEN p_row.revoked_at IS NOT NULL OR p_row.expires_at <= now() THEN 'expired'
        WHEN p_row.upload_attempts >= 3 THEN 'exhausted'
        ELSE 'ok'
    END;
$$;
REVOKE ALL ON FUNCTION private.signature_capture_state(public.doctor_signature_captures) FROM PUBLIC, anon, authenticated, service_role;

-- 7c. The phone page (no login): the state and the doctor's first name only. No ids, no clinic, no patient data.
CREATE FUNCTION public.signature_capture_info(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_row public.doctor_signature_captures;
    v_state text;
    v_name text;
BEGIN
    v_row := private.signature_capture_by_token(p_token);
    v_state := private.signature_capture_state(v_row);
    IF v_state <> 'ok' THEN
        RETURN jsonb_build_object('status', v_state);
    END IF;
    SELECT btrim(regexp_replace(coalesce(m.full_name, ''), '^\s*dr\.?\s+', '', 'i')) INTO v_name
      FROM public.memberships m WHERE m.tenant_id = v_row.tenant_id AND m.user_id = v_row.user_id;
    v_name := nullif(left(split_part(coalesce(v_name, ''), ' ', 1), 40), '');
    RETURN jsonb_build_object('status', 'ok', 'first_name', v_name, 'expires_at', v_row.expires_at);
END;
$$;
REVOKE ALL ON FUNCTION public.signature_capture_info(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.signature_capture_info(text) TO anon, authenticated, service_role;
COMMENT ON FUNCTION public.signature_capture_info(text) IS
    'CLQ-32: the phone page''s view of a capture token: {status: ok|used|exhausted|expired|not_found}, and for ok the doctor''s first '
    'name and the expiry. No ids. Token-scoped (anon).';

-- 7d. The phone page's upload (no login): into the doctor's pending slot, never active. p_png NULL = the route already found the
-- bytes invalid (the attempt still counts). Answers {status: ok|invalid|busy|used|exhausted|expired|not_found}.
CREATE FUNCTION public.submit_signature_capture(p_token text, p_png text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_row public.doctor_signature_captures;
    v_state text;
    v_png bytea;
    v_info record;
    v_sha text;
    v_version integer;
    v_role text;
BEGIN
    IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;
    SELECT c.* INTO v_row FROM public.doctor_signature_captures c
     WHERE c.token_hash = public.share_token_hash(p_token)
       FOR UPDATE;
    v_state := private.signature_capture_state(v_row);
    IF v_state <> 'ok' THEN
        RETURN jsonb_build_object('status', v_state);
    END IF;

    UPDATE public.doctor_signature_captures c SET upload_attempts = c.upload_attempts + 1 WHERE c.id = v_row.id;
    v_png := private.signature_decode(p_png);
    SELECT * INTO v_info FROM private.signature_png_info(v_png);
    IF v_info.o_width IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid', 'attempts_left', 3 - (v_row.upload_attempts + 1));
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('doctor_signature:' || v_row.tenant_id::text || ':' || v_row.user_id::text, 0));
    IF private.signature_orphans(v_row.tenant_id, v_row.user_id) >= 5 THEN
        RETURN jsonb_build_object('status', 'busy');
    END IF;

    v_sha := encode(pg_catalog.sha256(v_png), 'hex');
    v_version := private.signature_reserve_version(v_row.tenant_id, v_row.user_id);
    INSERT INTO public.doctor_signature_pending AS p (tenant_id, user_id, png, sha256, width, height, source, capture_id, version, created_at)
    VALUES (v_row.tenant_id, v_row.user_id, v_png, v_sha, v_info.o_width, v_info.o_height, 'phone', v_row.id, v_version, now())
    ON CONFLICT (tenant_id, user_id) DO UPDATE
       SET png = EXCLUDED.png, sha256 = EXCLUDED.sha256, width = EXCLUDED.width, height = EXCLUDED.height,
           source = EXCLUDED.source, capture_id = EXCLUDED.capture_id, version = EXCLUDED.version, created_at = EXCLUDED.created_at;
    UPDATE public.doctor_signature_captures c SET used_at = now() WHERE c.id = v_row.id;
    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = v_row.tenant_id AND m.user_id = v_row.user_id;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_row.tenant_id, v_row.user_id, coalesce(v_role, 'doctor'), 'doctor_signature.pending_staged', 'doctor_signature_capture', v_row.id,
            jsonb_build_object('source', 'phone', 'sha256', v_sha, 'version', v_version));
    RETURN jsonb_build_object('status', 'ok');
END;
$$;
REVOKE ALL ON FUNCTION public.submit_signature_capture(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_signature_capture(text, text) TO anon, authenticated, service_role;
COMMENT ON FUNCTION public.submit_signature_capture(text, text) IS
    'CLQ-32: the phone page''s upload for a capture token (anon, token-scoped): at most 3 attempts per token; a valid PNG (chunk walk: IHDR '
    '<= 600x200, PLTE/tRNS/IDAT/IEND only, <= 150 KB) goes into the token doctor''s pending slot (source phone), consumes the token and is '
    'audited (doctor_signature.pending_staged, via the capture). Never activates: the doctor confirms on the desktop with a recent password '
    '(D3, D4). {status: ok|invalid|busy|used|exhausted|expired|not_found}, no ids.';

-- 7e. Activation: the pending image (exactly the one the doctor previewed, by SHA-256) becomes the active signature. The object was
-- uploaded by the doctor's own session at the pending image's reserved path (write-once policy above); it must exist, be the caller's,
-- and have the pending image's size and MD5 (the storage ETag), so the stored object is the validated image.
CREATE FUNCTION public.activate_doctor_signature(p_storage_path text, p_sha256 text)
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
    v_pending public.doctor_signature_pending;
    v_path text;
    v_last integer;
    v_prev uuid;
    v_id uuid;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.signature_doctor_context();
    -- D3: a recent password (or authenticator code) proof, the same rule as the app gate (000175, 000201).
    PERFORM private.assert_recent_auth('sensitive');

    SELECT p.* INTO v_pending FROM public.doctor_signature_pending p
     WHERE p.tenant_id = v_ctx.o_tenant AND p.user_id = v_uid
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SIGNATURE_NOT_PENDING' USING ERRCODE = 'P0001';
    END IF;
    IF p_sha256 IS DISTINCT FROM v_pending.sha256 THEN
        RAISE EXCEPTION 'SIGNATURE_PENDING_CHANGED' USING ERRCODE = 'P0001';
    END IF;

    v_path := v_ctx.o_tenant::text || '/' || v_uid::text || '/sig_v' || v_pending.version::text || '.png';
    SELECT max(s.version) INTO v_last FROM public.doctor_signatures s WHERE s.tenant_id = v_ctx.o_tenant AND s.user_id = v_uid;
    IF p_storage_path IS DISTINCT FROM v_path OR v_pending.version <= coalesce(v_last, 0)
       OR NOT EXISTS (SELECT 1 FROM storage.objects o
                       WHERE o.bucket_id = 'doctor-signatures' AND o.name = v_path
                         AND o.owner_id = v_uid::text
                         AND (o.metadata ->> 'size') ~ '^[0-9]{1,9}$'
                         AND (o.metadata ->> 'size')::integer = octet_length(v_pending.png)
                         AND lower(btrim(o.metadata ->> 'eTag', '"')) = md5(v_pending.png)) THEN
        RAISE EXCEPTION 'SIGNATURE_OBJECT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.doctor_signatures s SET retired_at = now()
     WHERE s.tenant_id = v_ctx.o_tenant AND s.user_id = v_uid AND s.retired_at IS NULL
    RETURNING s.id INTO v_prev;
    INSERT INTO public.doctor_signatures (tenant_id, user_id, version, storage_path, sha256, width, height, byte_size, source)
    VALUES (v_ctx.o_tenant, v_uid, v_pending.version, v_path, v_pending.sha256, v_pending.width, v_pending.height,
            octet_length(v_pending.png), v_pending.source)
    RETURNING id INTO v_id;
    DELETE FROM public.doctor_signature_pending p WHERE p.tenant_id = v_ctx.o_tenant AND p.user_id = v_uid;
    PERFORM private.signature_revoke_captures(v_ctx.o_tenant, v_uid);

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'doctor_signature.activated', 'doctor_signature', v_id,
            jsonb_build_object('version', v_pending.version, 'source', v_pending.source, 'sha256', v_pending.sha256,
                               'replaced', v_prev IS NOT NULL));
    RETURN jsonb_build_object('id', v_id, 'version', v_pending.version);
END;
$$;
REVOKE ALL ON FUNCTION public.activate_doctor_signature(text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.activate_doctor_signature(text, text) TO authenticated;
COMMENT ON FUNCTION public.activate_doctor_signature(text, text) IS
    'CLQ-32 (D3, D4, D6): the calling doctor''s pending image becomes their active signature: live session, doctor role in the active, '
    'full clinic, recent authentication (RECENT_AUTH_REQUIRED), the previewed SHA-256 (SIGNATURE_PENDING_CHANGED), and the write-once '
    'object at the pending image''s reserved path, owned by the caller, with its size and MD5 (SIGNATURE_OBJECT_INVALID). Retires the '
    'previous version (kept for the prescriptions signed with it), clears the pending slot, ends open phone codes, audits '
    'doctor_signature.activated.';

-- 7f. Remove: no active signature from now on (prescriptions already signed keep theirs); the pending slot is cleared too.
CREATE FUNCTION public.remove_doctor_signature()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
    v_row record;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.signature_doctor_context();
    DELETE FROM public.doctor_signature_pending p WHERE p.tenant_id = v_ctx.o_tenant AND p.user_id = v_uid;
    PERFORM private.signature_revoke_captures(v_ctx.o_tenant, v_uid);
    UPDATE public.doctor_signatures s SET retired_at = now()
     WHERE s.tenant_id = v_ctx.o_tenant AND s.user_id = v_uid AND s.retired_at IS NULL
    RETURNING s.id, s.version INTO v_row;
    IF v_row.id IS NULL THEN
        RETURN jsonb_build_object('removed', false);
    END IF;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'doctor_signature.removed', 'doctor_signature', v_row.id,
            jsonb_build_object('version', v_row.version));
    RETURN jsonb_build_object('removed', true, 'version', v_row.version);
END;
$$;
REVOKE ALL ON FUNCTION public.remove_doctor_signature() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.remove_doctor_signature() TO authenticated;
COMMENT ON FUNCTION public.remove_doctor_signature() IS
    'CLQ-32: retires the calling doctor''s active signature in the active, full clinic (doctor role only), clears their pending slot and '
    'ends open phone codes; audits doctor_signature.removed. Signed prescriptions keep the version they were signed with.';

-- 7g. "Print my signature too" (D2).
CREATE FUNCTION public.set_doctor_signature_print(p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_ctx record;
BEGIN
    PERFORM private.assert_session_live();
    SELECT * INTO v_ctx FROM private.signature_doctor_context();
    IF p_enabled IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.doctor_signature_settings (tenant_id, user_id, print_signature, updated_at)
    VALUES (v_ctx.o_tenant, v_uid, p_enabled, now())
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET print_signature = EXCLUDED.print_signature, updated_at = EXCLUDED.updated_at;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_ctx.o_tenant, v_uid, v_ctx.o_role, 'doctor_signature.print_set', 'doctor_signature_settings', NULL,
            jsonb_build_object('print_signature', p_enabled));
    RETURN p_enabled;
END;
$$;
REVOKE ALL ON FUNCTION public.set_doctor_signature_print(boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.set_doctor_signature_print(boolean) TO authenticated;
COMMENT ON FUNCTION public.set_doctor_signature_print(boolean) IS
    'CLQ-32 (D2): the calling doctor''s "Print my signature too" in the active, full clinic (live session, doctor role only); audited '
    '(doctor_signature.print_set).';

-- 8. Retention, purge, export ---------------------------------------------------------------------------------------------------------
-- Finished capture tokens a day after they ended; unconfirmed pending images a day after upload; uploaded objects that never became a
-- signature (their activation failed) a day after upload, through the storage-delete queue.
CREATE FUNCTION private.ret_doctor_signature_captures_1d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_tokens bigint;
    v_pending bigint;
    v_objects bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT (SELECT count(*) FROM public.doctor_signature_captures c
                 WHERE least(c.expires_at, coalesce(c.used_at, 'infinity'::timestamptz), coalesce(c.revoked_at, 'infinity'::timestamptz))
                       < p_now - INTERVAL '1 day')
             + (SELECT count(*) FROM public.doctor_signature_pending p WHERE p.created_at < p_now - INTERVAL '1 day')
          INTO v_tokens;
        SELECT count(*) INTO v_objects FROM storage.objects o
         WHERE o.bucket_id = 'doctor-signatures' AND o.created_at < p_now - INTERVAL '1 day'
           AND NOT EXISTS (SELECT 1 FROM public.doctor_signatures s WHERE s.storage_path = o.name)
           AND NOT EXISTS (SELECT 1 FROM ops.storage_deletions d WHERE d.bucket = 'doctor-signatures' AND d.path = o.name);
        RETURN private.retention_result(v_tokens, 0, v_objects, false);
    END IF;
    WITH c AS (
        SELECT c.id FROM public.doctor_signature_captures c
         WHERE least(c.expires_at, coalesce(c.used_at, 'infinity'::timestamptz), coalesce(c.revoked_at, 'infinity'::timestamptz))
               < p_now - INTERVAL '1 day'
         ORDER BY c.id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.doctor_signature_captures x USING c WHERE x.id = c.id RETURNING x.tenant_id
    )
    SELECT count(*), count(DISTINCT d.tenant_id) INTO v_tokens, v_tenants FROM d;
    WITH c AS (
        SELECT p.tenant_id, p.user_id FROM public.doctor_signature_pending p
         WHERE p.created_at < p_now - INTERVAL '1 day'
         ORDER BY p.tenant_id, p.user_id LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM public.doctor_signature_pending x USING c WHERE x.tenant_id = c.tenant_id AND x.user_id = c.user_id RETURNING 1
    )
    SELECT count(*) INTO v_pending FROM d;
    WITH o AS (
        SELECT o.name, split_part(o.name, '/', 1) AS tenant FROM storage.objects o
         WHERE o.bucket_id = 'doctor-signatures' AND o.created_at < p_now - INTERVAL '1 day'
           AND split_part(o.name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND NOT EXISTS (SELECT 1 FROM public.doctor_signatures s WHERE s.storage_path = o.name)
           AND NOT EXISTS (SELECT 1 FROM ops.storage_deletions d WHERE d.bucket = 'doctor-signatures' AND d.path = o.name)
         ORDER BY o.name LIMIT p_batch
    ), q AS (
        INSERT INTO ops.storage_deletions (bucket, path, tenant_id, reason)
        SELECT 'doctor-signatures', o.name, o.tenant::uuid, 'retention:signature_orphan' FROM o
        ON CONFLICT (bucket, path) DO NOTHING
        RETURNING 1
    )
    SELECT count(*) INTO v_objects FROM q;
    RETURN private.retention_result(v_tokens + v_pending, v_tenants, v_objects,
                                    v_tokens = p_batch OR v_pending = p_batch OR v_objects = p_batch);
END;
$$;
REVOKE ALL ON FUNCTION private.ret_doctor_signature_captures_1d(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO private.retention_rules (key, sort, category, description, horizon, horizon_note, basis, action, executor, proposed_by, housekeeping) VALUES
    ('doctor_signature_captures_1d', 311, 'share_tokens',
     'Signature capture tokens (hashes) are deleted a day after they expired, were used or replaced; unconfirmed pending signature images, and uploaded signature objects that were never activated, a day after upload.',
     INTERVAL '1 day', '1 day after expiry, use or replacement; pending images 1 day after upload', 'DPDP Act s.8(7); operational', 'delete',
     'private.ret_doctor_signature_captures_1d(text, timestamptz, integer)', 'migration:000212_clq32_doctor_signatures', true);

-- The purge (000191 text) also queues the clinic's signature objects; the storage-delete job accepts the bucket.
ALTER TABLE ops.storage_deletions DROP CONSTRAINT IF EXISTS storage_deletions_bucket_check;
ALTER TABLE ops.storage_deletions ADD CONSTRAINT storage_deletions_bucket_check
    CHECK (bucket IN ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures'));

CREATE OR REPLACE FUNCTION private.tenant_storage(p_tenant uuid)
RETURNS TABLE (objects integer, bytes bigint)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select count(*)::int, coalesce(sum((o.metadata ->> 'size')::bigint), 0)
    from storage.objects o
   where o.bucket_id in ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures')
     and (o.name like p_tenant::text || '/%' or o.name like 'tenants/' || p_tenant::text || '/%')
$$;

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
     WHERE o.bucket_id IN ('prescriptions', 'clinic-records', 'tenant-exports', 'doctor-signatures')
       AND (o.name LIKE p_tenant::text || '/%' OR o.name LIKE 'tenants/' || p_tenant::text || '/%')
    ON CONFLICT (bucket, path) DO NOTHING;

    -- The tombstone: id and name stay (survivors reference the row); every other optional column is cleared.
    UPDATE public.tenants t
       SET address = NULL, phone = NULL, email = NULL, logo_url = NULL, registration_number = NULL, gstin = NULL,
           clinical_establishment_reg_no = NULL, state_medical_council_reg_no = NULL, drug_license_no = NULL,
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

-- The clinic export never carries a capture token hash.
CREATE OR REPLACE FUNCTION billing_internal.export_secret_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  -- Secrets and hashes that never leave the platform; tests/export/tenant-export-db.spec.ts fails on any column whose name looks
  -- like a secret that is neither listed here nor reviewed as data in export_reviewed_columns().
  select array['api_keys.key_hash', 'document_share_tokens.token_hash', 'invitations.token_hash', 'webhook_subscriptions.signing_secret',
               'webhook_subscriptions.previous_signing_secret', 'audit_logs.row_hash', 'tenants.purged_at',
               'doctor_signature_captures.token_hash']::text[]
$$;

-- The clinic export (owner) never carries a doctor's signature images (D6: no other member reads them; an activated signature is
-- already on the prescriptions the export holds as PDFs): the doctor-signatures bucket leaves the file list (000191 text otherwise
-- unchanged), and the pending images and capture tokens leave the table list. doctor_signatures rows (version, hash, dates; no image)
-- and the print setting stay, as clinic records.
CREATE OR REPLACE FUNCTION billing_internal.export_excluded_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  select array['tenant_exports', 'tenant_subscriptions', 'tenant_entitlement_overrides', 'subscription_events',
               'clinic_versions', 'queue_token_counters', 'api_key_usage_daily', 'ai_usage_monthly', 'ai_quota_reservations',
               'tenant_messaging_config', 'tenant_api_settings', 'webhook_delivery_queue',
               'doctor_signature_pending', 'doctor_signature_captures']::text[]
$$;

CREATE OR REPLACE FUNCTION public.tenant_export_system(p_action text, p_export uuid, p_args jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_caller text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
    v_row public.tenant_exports;
    v_table text;
    v_cols text[];
    v_pk text;
    v_offset integer;
    v_limit integer;
    v_rows jsonb;
    v_step integer;
BEGIN
    IF v_caller NOT IN ('service_role', 'postgres') THEN
        RAISE 'SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_row FROM public.tenant_exports e WHERE e.id = p_export FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'EXPORT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    IF p_action = 'start' THEN
        IF v_row.status NOT IN ('queued', 'running') THEN
            RETURN jsonb_build_object('proceed', false, 'status', v_row.status);
        END IF;
        UPDATE public.tenant_exports e SET status = 'running', started_at = coalesce(e.started_at, now()) WHERE e.id = p_export;
        RETURN jsonb_build_object('proceed', true, 'tenant_id', v_row.tenant_id, 'progress', v_row.progress, 'parts', v_row.parts,
                                  'tables', (SELECT jsonb_build_array('tenants') || coalesce(jsonb_agg(t), '[]'::jsonb) FROM billing_internal.export_tables() t));

    ELSIF p_action = 'page' THEN
        v_table := p_args ->> 'table';
        v_offset := coalesce((p_args ->> 'offset')::int, 0);
        v_limit := least(greatest(coalesce((p_args ->> 'limit')::int, 1000), 1), 5000);
        IF v_row.status <> 'running' OR v_table IS NULL
           OR (v_table <> 'tenants' AND NOT EXISTS (SELECT 1 FROM billing_internal.export_tables() t WHERE t = v_table)) THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_cols := billing_internal.export_columns(v_table);
        -- A stable order: the primary key columns (every export table has one), else every exported column.
        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY array_position(i.indkey::int2[], a.attnum)) INTO v_pk
          FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = ('public.' || quote_ident(v_table))::regclass AND i.indisprimary;
        EXECUTE format('select coalesce(jsonb_agg(r), ''[]''::jsonb) from (select %s from public.%I t where t.%s = $1 order by %s offset $2 limit $3) r',
                       (SELECT string_agg('t.' || quote_ident(c), ', ') FROM unnest(v_cols) c), v_table,
                       CASE WHEN v_table = 'tenants' THEN 'id' ELSE 'tenant_id' END,
                       coalesce(v_pk, (SELECT string_agg(quote_ident(c), ', ') FROM unnest(v_cols) c)))
           INTO v_rows USING v_row.tenant_id, v_offset, v_limit;
        RETURN jsonb_build_object('columns', to_jsonb(v_cols), 'rows', v_rows);

    ELSIF p_action = 'files' THEN
        v_offset := coalesce((p_args ->> 'offset')::int, 0);
        v_limit := least(greatest(coalesce((p_args ->> 'limit')::int, 200), 1), 1000);
        IF v_row.status <> 'running' THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        RETURN (SELECT jsonb_build_object('files', coalesce(jsonb_agg(jsonb_build_object('bucket', f.bucket_id, 'name', f.name, 'size', f.size)
                                                                     ORDER BY f.bucket_id, f.name), '[]'::jsonb))
                  FROM (SELECT o.bucket_id, o.name, (o.metadata ->> 'size')::bigint AS size FROM storage.objects o
                         WHERE o.bucket_id NOT IN ('tenant-exports', 'doctor-signatures')
                           AND (o.name LIKE v_row.tenant_id::text || '/%' OR o.name LIKE 'tenants/' || v_row.tenant_id::text || '/%')
                         ORDER BY o.bucket_id, o.name OFFSET v_offset LIMIT v_limit) f);

    ELSIF p_action = 'step' THEN
        IF v_row.status <> 'running' THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_step := coalesce((v_row.progress ->> 'step')::int, 0) + 1;
        UPDATE public.tenant_exports e
           SET progress = coalesce(p_args -> 'progress', '{}'::jsonb) || jsonb_build_object('step', v_step),
               parts = coalesce(p_args -> 'parts', e.parts),
               bytes = coalesce((p_args ->> 'bytes')::bigint, e.bytes)
         WHERE e.id = p_export;
        PERFORM ops.enqueue_job('tenant.export', NULL, jsonb_build_object('export_id', p_export),
                                'tenant.export:' || p_export || ':' || v_step, now(), 5);
        RETURN jsonb_build_object('step', v_step);

    ELSIF p_action = 'complete' THEN
        IF v_row.status <> 'running' THEN
            RETURN jsonb_build_object('status', v_row.status);
        END IF;
        UPDATE public.tenant_exports e
           SET status = 'ready', completed_at = now(), expires_at = now() + interval '30 days',
               parts = coalesce(p_args -> 'parts', e.parts), bytes = coalesce((p_args ->> 'bytes')::bigint, e.bytes),
               progress = e.progress || jsonb_build_object('done', true)
         WHERE e.id = p_export;
        RETURN jsonb_build_object('status', 'ready');

    ELSIF p_action = 'fail' THEN
        UPDATE public.tenant_exports e
           SET status = 'failed', completed_at = now(), error_code = left(coalesce(p_args ->> 'code', 'failed'), 64)
         WHERE e.id = p_export AND e.status IN ('queued', 'running');
        RETURN jsonb_build_object('status', 'failed');
    END IF;
    RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$function$;

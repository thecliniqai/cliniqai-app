-- Migration: 000302_tenant_export.sql (provisional number; renumbered above feature/v2's highest at merge)
-- V2-13c plan 13C-03 (SUB-06 tenant data export; SUB §6.5; decisions D-6, D-7, D-8; threat T-13C-03).
--
-- 1. `public.tenant_exports`: one row per whole-clinic export (queued → running → ready | failed; expired after 30 days or at
--    purge). Owner/admin of the clinic SELECT through `authz.billing_tenant_ids()` (a locked clinic's owner still sees it);
--    no API-role write: the owner's request and the job's steps go through the functions below. One live export per clinic.
-- 2. Bucket `tenant-exports` (private): NO storage policy for anon or authenticated (D-7); the export job (service role) writes
--    `<tenant>/<export>/<part>.zip`; the download route mints a 15-minute signed URL with the service role after the owner's
--    re-authentication (app/api/billing/export/[id]/route.ts), never stored or logged.
-- 3. `public.request_tenant_export()`: the caller must be the active OWNER of the session's clinic, in trialing / active /
--    past_due / expired / archived (SUB §6.5); one live export at a time (EXPORT_IN_PROGRESS); a size guard (D-8: the projected
--    bundle would push Storage above 70 % of the quota in `platform_settings.storage_quota_bytes` → EXPORT_TOO_LARGE). Writes
--    the row, the clinic audit row `tenant.export_requested`, and a tenant-less `tenant.export` job (a locked clinic's
--    jobs are cancelled at claim, R-27; the export must still run).
-- 4. Job entry `public.tenant_export_system(p_action, p_export, p_args)` (service role only): `start` (claims the row:
--    queued/running → running; answers the clinic, the step cursor and the export tables), `page` (one page of a table's rows
--    as jsonb, columns minus the secret ones), `files` (one page of the clinic's storage objects), `step` (stores the cursor
--    and parts, enqueues the next step job), `complete` (ready, expires_at = +30 days, bytes), `fail` (failed + code).
--    The export tables come from information_schema: every `public` table with a `tenant_id` column except the list in
--    `billing_internal.export_excluded_tables()`; tests/export/tenant-export-db.spec.ts fails when a new table is neither.
-- 5. `public.tenant_export_download(p_export, p_part)`: the owner of the export's clinic (session's clinic), status ready, not
--    expired, a known part: writes `tenant.export_downloaded` and answers the storage path; the route signs it.
-- 6. `billing_internal.export_expire(p_now)`: ready exports past expires_at → expired, answering the paths to delete (the
--    billing housekeeping job deletes the objects).

ALTER TABLE public.platform_settings
    ADD COLUMN IF NOT EXISTS storage_quota_bytes bigint NOT NULL DEFAULT 1073741824
        CHECK (storage_quota_bytes > 0);
COMMENT ON COLUMN public.platform_settings.storage_quota_bytes IS
    'V2-13c D-8: the project''s Storage quota (Supabase Free: 1 GB); an export that would push usage above 70 % is refused.';

-- 1. ---------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.tenant_exports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    requested_by uuid,
    trigger text NOT NULL DEFAULT 'owner' CHECK (trigger IN ('owner', 'archive')),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed', 'expired')),
    progress jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(progress) = 'object'),
    parts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(parts) = 'array'),
    bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
    error_code text CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_:.-]{1,64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    completed_at timestamptz,
    expires_at timestamptz,
    CONSTRAINT tenant_exports_ready_has_expiry CHECK (status <> 'ready' OR expires_at IS NOT NULL)
);
CREATE INDEX idx_tenant_exports_tenant ON public.tenant_exports (tenant_id, created_at DESC);
CREATE UNIQUE INDEX uq_tenant_exports_live ON public.tenant_exports (tenant_id) WHERE status IN ('queued', 'running');
COMMENT ON TABLE public.tenant_exports IS
    'V2-13c SUB-06: whole-clinic data exports. Parts live in the private tenant-exports bucket; no URL is ever stored. Written only by request_tenant_export / tenant_export_system.';

ALTER TABLE public.tenant_exports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_exports FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.tenant_exports TO authenticated, service_role;
CREATE POLICY tenant_exports_select ON public.tenant_exports
    FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.billing_tenant_ids()));

-- 2. ---------------------------------------------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('tenant-exports', 'tenant-exports', false, NULL, ARRAY['application/zip'])
ON CONFLICT (id) DO NOTHING;
-- No policy on storage.objects mentions this bucket: anon and authenticated can neither list, read nor write it.

-- 3. ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.export_excluded_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  -- Tables with a tenant_id that are NOT clinic data to hand over: the export bookkeeping itself, platform/billing
  -- operations of CliniQ about the clinic (subscription state, overrides), counters and caches, and secrets.
  select array['tenant_exports', 'tenant_subscriptions', 'tenant_entitlement_overrides', 'subscription_events',
               'clinic_versions', 'queue_token_counters', 'api_key_usage_daily', 'ai_usage_monthly', 'ai_quota_reservations',
               'tenant_messaging_config', 'tenant_api_settings', 'webhook_delivery_queue']::text[]
$$;

CREATE FUNCTION billing_internal.export_tables()
RETURNS SETOF text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select c.table_name::text
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
   where c.table_schema = 'public' and c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
     and c.table_name::text <> all (billing_internal.export_excluded_tables())
   order by 1
$$;

-- Columns never exported (secrets and hashes): any column whose name ends in secret, hash, token or key_prefix... is dropped.
CREATE FUNCTION billing_internal.export_columns(p_table text)
RETURNS text[]
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select coalesce(array_agg(c.column_name::text order by c.ordinal_position), '{}')
    from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = p_table
     and c.column_name !~* '(secret|hash|token|password|signing_key)'
$$;

CREATE FUNCTION public.request_tenant_export()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_status text;
    v_id uuid;
    v_projected bigint;
    v_used bigint;
    v_quota bigint;
BEGIN
    v_tenant := authz.active_tenant_id();
    IF v_uid IS NULL OR v_tenant IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = v_tenant;
    IF v_status IS NULL OR v_status NOT IN ('trialing', 'active', 'past_due', 'expired', 'archived') THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM 1 FROM public.tenants t WHERE t.id = v_tenant FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.tenant_exports e WHERE e.tenant_id = v_tenant AND e.status IN ('queued', 'running')) THEN
        RAISE 'EXPORT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    -- D-8: the clinic's files (compressed little further) plus a row estimate, against 70 % of the quota.
    SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) INTO v_projected FROM storage.objects o
     WHERE o.bucket_id <> 'tenant-exports' AND o.name LIKE v_tenant::text || '/%';
    v_projected := v_projected + 50 * 1024 * 1024;
    SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) INTO v_used FROM storage.objects o;
    SELECT s.storage_quota_bytes INTO v_quota FROM public.platform_settings s WHERE s.id;
    IF v_used + v_projected > (coalesce(v_quota, 1073741824) * 7) / 10 THEN
        RAISE 'EXPORT_TOO_LARGE' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO public.tenant_exports (tenant_id, requested_by, trigger) VALUES (v_tenant, v_uid, 'owner') RETURNING id INTO v_id;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.export_requested', 'tenant_export', v_id, '{}'::jsonb);
    PERFORM ops.enqueue_job('tenant.export', NULL, jsonb_build_object('export_id', v_id), 'tenant.export:' || v_id || ':0', now(), 5);
    RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.request_tenant_export() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_tenant_export() TO authenticated;

-- Archive (13C-04, T9 - 7 days) uses this system entry to queue an export with no owner session.
CREATE FUNCTION billing_internal.queue_tenant_export(p_tenant uuid, p_trigger text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    IF EXISTS (SELECT 1 FROM public.tenant_exports e WHERE e.tenant_id = p_tenant AND e.status IN ('queued', 'running')) THEN
        RETURN NULL;
    END IF;
    INSERT INTO public.tenant_exports (tenant_id, requested_by, trigger) VALUES (p_tenant, NULL, p_trigger) RETURNING id INTO v_id;
    PERFORM ops.enqueue_job('tenant.export', NULL, jsonb_build_object('export_id', v_id), 'tenant.export:' || v_id || ':0', now(), 5);
    RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.queue_tenant_export(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- 4. ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.tenant_export_system(p_action text, p_export uuid, p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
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
                                  'tables', (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM billing_internal.export_tables() t));

    ELSIF p_action = 'page' THEN
        v_table := p_args ->> 'table';
        v_offset := coalesce((p_args ->> 'offset')::int, 0);
        v_limit := least(greatest(coalesce((p_args ->> 'limit')::int, 1000), 1), 5000);
        IF v_row.status <> 'running' OR v_table IS NULL OR NOT EXISTS (SELECT 1 FROM billing_internal.export_tables() t WHERE t = v_table) THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_cols := billing_internal.export_columns(v_table);
        -- A stable order: the primary key columns (every export table has one), else every exported column.
        SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY array_position(i.indkey::int2[], a.attnum)) INTO v_pk
          FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = ('public.' || quote_ident(v_table))::regclass AND i.indisprimary;
        EXECUTE format('select coalesce(jsonb_agg(r), ''[]''::jsonb) from (select %s from public.%I t where t.tenant_id = $1 order by %s offset $2 limit $3) r',
                       (SELECT string_agg('t.' || quote_ident(c), ', ') FROM unnest(v_cols) c), v_table,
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
                         WHERE o.bucket_id <> 'tenant-exports' AND o.name LIKE v_row.tenant_id::text || '/%'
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
$$;
REVOKE EXECUTE ON FUNCTION public.tenant_export_system(text, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_system(text, uuid, jsonb) TO service_role;

-- 5. ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.tenant_export_download(p_export uuid, p_part text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_row public.tenant_exports;
BEGIN
    SELECT * INTO v_row FROM public.tenant_exports e WHERE e.id = p_export;
    -- Only the active owner of the export's clinic, acting in that clinic; anyone else learns nothing (not found).
    IF NOT FOUND OR v_uid IS NULL OR v_row.tenant_id IS DISTINCT FROM authz.active_tenant_id() OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_row.tenant_id AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'EXPORT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_row.status <> 'ready' OR v_row.expires_at <= now() THEN
        RAISE 'EXPORT_NOT_READY' USING ERRCODE = 'P0001';
    END IF;
    IF p_part IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_row.parts) p WHERE p ->> 'name' = p_part) THEN
        RAISE 'EXPORT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_row.tenant_id, v_uid, 'owner', 'tenant.export_downloaded', 'tenant_export', v_row.id,
            jsonb_build_object('part', p_part));
    RETURN v_row.tenant_id::text || '/' || v_row.id::text || '/' || p_part;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.tenant_export_download(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_download(uuid, text) TO authenticated;

-- 6. ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.export_expire(p_now timestamptz)
RETURNS SETOF text
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
    RETURN QUERY
    WITH x AS (
        UPDATE public.tenant_exports e SET status = 'expired'
         WHERE e.status = 'ready' AND e.expires_at <= p_now
        RETURNING e.tenant_id, e.id, e.parts)
    SELECT x.tenant_id::text || '/' || x.id::text || '/' || (p ->> 'name') FROM x, jsonb_array_elements(x.parts) p;
END;
$$;
REVOKE EXECUTE ON FUNCTION billing_internal.export_expire(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION billing_internal.export_expire(timestamptz) TO service_role;

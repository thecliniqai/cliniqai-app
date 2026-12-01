-- Migration: 000303_tenant_archive_purge.sql (provisional number; renumbered above feature/v2's highest at merge)
-- V2-13c plan 13C-04 (SUB-07 archive and purge; SUB §6.3 T9-T12, §6.4, §6.5, §6.6, §10.2; roadmap R10; SUB-D3, SUB-D7; decisions
-- D-4, D-5, D-9, D-10, D-11; FF-3 of V2-13; threats T-13C-04, T-13C-05).
--
-- 1. Tables: ops.backup_requests (D-5: an on-demand FT-02 dump asked for before an irreversible step; the AWS backup task, or the
--    local fake reporter, reports it), public.purge_batches (dry run counts, approval, progress), public.deletion_certificates
--    (counts per table, objects and bytes, the backup note; kept with the tombstone), public.tenant_deletion_requests (T12),
--    tenants.purged_at (the tombstone marker, D-4). ops.storage_deletions learns the tenant-exports bucket.
-- 2. Two retention rules run through V2-13's single entry point (private.retention_execute, FF-3), so every irreversible delete holds
--    the retention token that opens the audit, seal and sealed-clinical triggers, and only after the rule itself was approved
--    (platform.approve_retention_rule, PO action):
--      tenant_archive  (T9) an expired clinic at archive_at, not comped, with a backup reported ok in the last 2 days: status
--                      archived, derived data deleted (message queue history, AI call logs, outbound webhook deliveries, the
--                      clinic's pending jobs), API keys revoked, webhook subscriptions disabled; event subscription.archived.
--      tenant_purge    (T11/T12) the tenants of an APPROVED purge batch whose backup was reported ok after the batch's dry run: the
--                      clinic's rows table by table (every base table with tenant_id in public/ops/private/billing_internal except
--                      the survivors), retried in FK order, at most p_batch rows per table per call (resumable, idempotent); then
--                      the clinic's storage objects queued for deletion, the tombstone (name kept, contact columns cleared,
--                      purged_at), status purged, the deletion certificate, event subscription.purged. Survivors (SUB §6.6):
--                      tenant_subscriptions, subscription_events, saas_payments, saas_invoices, platform_audit_log (no FK),
--                      deletion_certificates, the owner trial ledger, the provider-cancel queue, the storage-deletion queue and the
--                      clinic's version counters (no data).
-- 3. platform.* (actor rule, audit): lifecycle_queue(), purge_dry_run(tenants), approve_purge(batch, confirm, reason, override),
--    cancel_purge_batch(batch, reason), deletion_certificate(id). D-9: approval needs the typed confirmation `PURGE <n> CLINICS`, a
--    dry run younger than 7 days, every tenant still eligible, and per tenant the pre-purge notices sent (or failed with retries)
--    and an export that exists or was offered; otherwise an override reason is required and recorded.
-- 4. public.request_clinic_deletion(confirm) (T12, D-11): the owner, typing the clinic's name: access ends now (expired), the
--    provider subscription is queued for cancellation, archive at once, purge eligible after a 7-day cooling-off (an admin still
--    approves the batch).
-- 5. Service entries: public.tenant_lifecycle_system(action, now, limit) for the tenant.lifecycle job (archive and purge steps
--    through retention_execute, backups to request, T9 − 7 days exports, certificates to notify); public.backup_request_report_system.

-- 1. Tables ----------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS purged_at timestamptz;
COMMENT ON COLUMN public.tenants.purged_at IS
    'V2-13c D-4: set when the clinic was purged; the row is the tombstone (name kept, contact columns cleared) that the statutory survivors reference. Never deleted.';

CREATE TABLE ops.backup_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reason text NOT NULL CHECK (reason IN ('archive', 'purge')),
    tenant_id uuid,
    batch_id uuid,
    requested_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'failed')),
    reported_at timestamptz,
    note text CHECK (note IS NULL OR char_length(note) <= 200),
    CHECK ((reason = 'archive') = (tenant_id IS NOT NULL)),
    CHECK ((reason = 'purge') = (batch_id IS NOT NULL))
);
CREATE INDEX backup_requests_pending ON ops.backup_requests (requested_at) WHERE status = 'pending';
CREATE INDEX backup_requests_tenant ON ops.backup_requests (tenant_id, requested_at DESC) WHERE tenant_id IS NOT NULL;
CREATE INDEX backup_requests_batch ON ops.backup_requests (batch_id, requested_at DESC) WHERE batch_id IS NOT NULL;
REVOKE ALL ON ops.backup_requests FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE ops.backup_requests IS
    'V2-13c D-5 (roadmap R10): an on-demand FT-02 dump requested before an archive or a purge batch; the AWS backup task (or the local fake reporter) reports ok/failed through public.backup_request_report_system. No clinic data.';

CREATE TABLE public.purge_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    status text NOT NULL DEFAULT 'dry_run' CHECK (status IN ('dry_run', 'approved', 'running', 'done', 'cancelled')),
    tenants uuid[] NOT NULL CHECK (cardinality(tenants) BETWEEN 1 AND 50),
    dry_run jsonb NOT NULL CHECK (jsonb_typeof(dry_run) = 'object'),
    dry_run_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid NOT NULL,
    approved_by uuid,
    approved_at timestamptz,
    approval_reason text,
    override_reason text,
    cancelled_reason text,
    completed_at timestamptz,
    CHECK ((status IN ('approved', 'running', 'done')) = (approved_by IS NOT NULL))
);
ALTER TABLE public.purge_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purge_batches FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.purge_batches IS
    'V2-13c SUB-07 / D-9: a purge batch: dry-run counts per clinic and table, bytes per prefix, notice and export status; approved by a platform admin with typed confirmation. No API-role access (platform.* only).';

CREATE TABLE public.deletion_certificates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL UNIQUE REFERENCES public.tenants (id) ON DELETE RESTRICT,
    batch_id uuid REFERENCES public.purge_batches (id) ON DELETE RESTRICT,
    clinic_name text NOT NULL,
    counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object'),
    storage_objects integer NOT NULL DEFAULT 0,
    storage_bytes bigint NOT NULL DEFAULT 0,
    backup_retention_note text NOT NULL,
    purged_at timestamptz NOT NULL DEFAULT now(),
    notify_email text,
    notified_at timestamptz
);
CREATE INDEX deletion_certificates_batch ON public.deletion_certificates (batch_id);
ALTER TABLE public.deletion_certificates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.deletion_certificates FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.deletion_certificates IS
    'V2-13c SUB §6.3 T11: the deletion certificate of a purged clinic (row counts per table, objects and bytes, the backup note). Kept with the tombstone (SUB §6.6, 72 months). notify_email holds the owner address only until the "Data permanently deleted" notice is sent.';

CREATE TABLE public.tenant_deletion_requests (
    tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
    requested_by uuid NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    purge_after timestamptz NOT NULL
);
ALTER TABLE public.tenant_deletion_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_deletion_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.tenant_deletion_requests TO authenticated;
CREATE POLICY tenant_deletion_requests_select ON public.tenant_deletion_requests
    FOR SELECT TO authenticated USING (tenant_id IN (SELECT authz.billing_tenant_ids()));
COMMENT ON TABLE public.tenant_deletion_requests IS
    'V2-13c T12 (D-11): the owner''s request to delete the clinic; purge eligible after the 7-day cooling-off, still approved per batch.';

ALTER TABLE ops.storage_deletions DROP CONSTRAINT IF EXISTS storage_deletions_bucket_check;
ALTER TABLE ops.storage_deletions ADD CONSTRAINT storage_deletions_bucket_check
    CHECK (bucket IN ('prescriptions', 'clinic-records', 'tenant-exports'));

-- 2. The purge machinery -------------------------------------------------------------------------------------------------------
-- Tables holding the clinic's rows that a purge deletes: every base table with tenant_id in the four schemas, minus the survivors.
CREATE FUNCTION private.purge_survivor_tables()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  select array['public.tenant_subscriptions', 'public.subscription_events', 'public.saas_payments', 'public.saas_invoices',
               'public.deletion_certificates', 'public.tenant_deletion_requests', 'ops.storage_deletions', 'ops.backup_requests',
               'billing_internal.billing_owner_ledger', 'billing_internal.subscriptions_to_cancel',
               -- version counters only (re-created by the statement triggers of the tombstone's own updates)
               'public.clinic_versions']::text[]
$$;

CREATE FUNCTION private.purge_tables()
RETURNS TABLE (schema_name text, table_name text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select c.table_schema::text, c.table_name::text
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
   where c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
     and c.table_schema in ('public', 'ops', 'private', 'billing_internal')
     and (c.table_schema || '.' || c.table_name) <> all (private.purge_survivor_tables())
   order by 1, 2
$$;
REVOKE ALL ON FUNCTION private.purge_survivor_tables() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.purge_tables() FROM PUBLIC, anon, authenticated, service_role;

-- Counts of the clinic's rows per table (the dry run and the certificate).
CREATE FUNCTION private.purge_counts(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_out jsonb := '{}'::jsonb;
    v_t record;
    v_n bigint;
BEGIN
    FOR v_t IN SELECT * FROM private.purge_tables() LOOP
        EXECUTE format('select count(*) from %I.%I where tenant_id = $1', v_t.schema_name, v_t.table_name) INTO v_n USING p_tenant;
        IF v_n > 0 THEN
            v_out := v_out || jsonb_build_object(v_t.schema_name || '.' || v_t.table_name, v_n);
        END IF;
    END LOOP;
    RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION private.purge_counts(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- One pass over the clinic's tables, at most p_limit rows each; a table whose rows are still referenced (FK) is retried on a later
-- pass once its children are gone. Answers the rows deleted and the rows left.
CREATE FUNCTION private.purge_tenant_rows(p_tenant uuid, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_t record;
    v_n bigint;
    v_deleted bigint := 0;
    v_left bigint := 0;
    v_pass integer;
BEGIN
    IF NOT private.retention_active() THEN
        RAISE EXCEPTION 'RETENTION_LIVE_REFUSED' USING ERRCODE = '42501';
    END IF;
    FOR v_pass IN 1..4 LOOP
        FOR v_t IN SELECT * FROM private.purge_tables() LOOP
            BEGIN
                EXECUTE format(
                    'with d as (delete from %1$I.%2$I x where x.ctid in (select y.ctid from %1$I.%2$I y where y.tenant_id = $1 limit $2) returning 1) select count(*) from d',
                    v_t.schema_name, v_t.table_name) INTO v_n USING p_tenant, p_limit;
                v_deleted := v_deleted + v_n;
            EXCEPTION WHEN foreign_key_violation THEN
                NULL;  -- still referenced by a child: a later pass
            END;
        END LOOP;
        EXIT WHEN v_deleted >= p_limit;
    END LOOP;
    FOR v_t IN SELECT * FROM private.purge_tables() LOOP
        EXECUTE format('select count(*) from %I.%I where tenant_id = $1', v_t.schema_name, v_t.table_name) INTO v_n USING p_tenant;
        v_left := v_left + v_n;
    END LOOP;
    RETURN jsonb_build_object('deleted', v_deleted, 'left', v_left);
END;
$$;
REVOKE ALL ON FUNCTION private.purge_tenant_rows(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;

-- The clinic's stored objects (all three buckets) and their bytes.
CREATE FUNCTION private.tenant_storage(p_tenant uuid)
RETURNS TABLE (objects integer, bytes bigint)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select count(*)::int, coalesce(sum((o.metadata ->> 'size')::bigint), 0)
    from storage.objects o
   where o.bucket_id in ('prescriptions', 'clinic-records', 'tenant-exports') and o.name like p_tenant::text || '/%'
$$;
REVOKE ALL ON FUNCTION private.tenant_storage(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A batch's backup is fresh when a request for it was reported ok after the batch's dry run (D-5).
CREATE FUNCTION private.purge_backup_ok(p_batch public.purge_batches)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select exists (select 1 from ops.backup_requests b
                  where b.batch_id = p_batch.id and b.status = 'ok' and b.requested_at >= p_batch.dry_run_at)
$$;
REVOKE ALL ON FUNCTION private.purge_backup_ok(public.purge_batches) FROM PUBLIC, anon, authenticated, service_role;

-- Finishes one clinic whose rows are gone: storage queued, tombstone, status purged, certificate, event.
CREATE FUNCTION private.purge_finish_tenant(p_batch public.purge_batches, p_tenant uuid, p_now timestamptz)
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
     WHERE o.bucket_id IN ('prescriptions', 'clinic-records', 'tenant-exports') AND o.name LIKE p_tenant::text || '/%'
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
END;
$$;
REVOKE ALL ON FUNCTION private.purge_finish_tenant(public.purge_batches, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Executor tenant_purge: dry_run counts the rows of approved batches; live advances one batch by one bounded step.
CREATE FUNCTION private.ret_tenant_purge(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_b public.purge_batches;
    v_tenant uuid;
    v_res jsonb;
    v_rows bigint := 0;
    v_tenants bigint := 0;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_tenants FROM public.purge_batches b, unnest(b.tenants) t
          JOIN public.tenants x ON x.id = t
         WHERE b.status IN ('approved', 'running') AND x.purged_at IS NULL;
        RETURN private.retention_result(0, v_tenants, 0, false);
    END IF;

    SELECT * INTO v_b FROM public.purge_batches b
     WHERE b.status IN ('approved', 'running') AND private.purge_backup_ok(b)
     ORDER BY b.approved_at, b.id LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
        RETURN private.retention_result(0, 0, 0, false);
    END IF;
    IF v_b.status = 'approved' THEN
        UPDATE public.purge_batches b SET status = 'running' WHERE b.id = v_b.id;
    END IF;

    SELECT t INTO v_tenant FROM unnest(v_b.tenants) WITH ORDINALITY AS u(t, n)
      JOIN public.tenants x ON x.id = u.t
     WHERE x.purged_at IS NULL ORDER BY u.n LIMIT 1;
    IF v_tenant IS NULL THEN
        UPDATE public.purge_batches b SET status = 'done', completed_at = p_now WHERE b.id = v_b.id;
        RETURN private.retention_result(0, 0, 0, true);
    END IF;

    v_res := private.purge_tenant_rows(v_tenant, p_batch);
    v_rows := (v_res ->> 'deleted')::bigint;
    IF (v_res ->> 'left')::bigint = 0 THEN
        PERFORM private.purge_finish_tenant(v_b, v_tenant, p_now);
        v_tenants := 1;
    END IF;
    RETURN private.retention_result(v_rows, v_tenants, 0, true);
END;
$$;
REVOKE ALL ON FUNCTION private.ret_tenant_purge(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

-- Executor tenant_archive (T9): due expired clinics with a fresh archive backup.
CREATE FUNCTION private.archive_due(p_now timestamptz)
RETURNS TABLE (tenant_id uuid)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select s.tenant_id from public.tenant_subscriptions s
   where s.status = 'expired' and s.archive_at is not null and s.archive_at <= p_now
     and (s.comp_until is null or s.comp_until <= p_now)
$$;
REVOKE ALL ON FUNCTION private.archive_due(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.ret_tenant_archive(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid;
    v_rows bigint := 0;
    v_n bigint;
    v_tenants bigint := 0;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_tenants FROM private.archive_due(p_now);
        RETURN private.retention_result(0, v_tenants, 0, false);
    END IF;
    FOR v_tenant IN
        SELECT d.tenant_id FROM private.archive_due(p_now) d
         WHERE EXISTS (SELECT 1 FROM ops.backup_requests b
                        WHERE b.tenant_id = d.tenant_id AND b.reason = 'archive' AND b.status = 'ok'
                          AND b.reported_at >= p_now - interval '2 days')
         ORDER BY d.tenant_id LIMIT least(p_batch, 20)
    LOOP
        PERFORM 1 FROM public.tenant_subscriptions s WHERE s.tenant_id = v_tenant AND s.status = 'expired' FOR UPDATE SKIP LOCKED;
        CONTINUE WHEN NOT FOUND;
        -- Derived data (SUB §6.4): message history, AI call logs, outbound webhook deliveries, the clinic's pending jobs.
        DELETE FROM public.communication_queue q WHERE q.tenant_id = v_tenant;
        GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
        DELETE FROM public.ai_calls c WHERE c.tenant_id = v_tenant;
        GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
        DELETE FROM public.webhook_delivery_queue w WHERE w.tenant_id = v_tenant;
        GET DIAGNOSTICS v_n = ROW_COUNT; v_rows := v_rows + v_n;
        UPDATE ops.jobs j SET status = 'cancelled', finished_at = p_now, last_error = 'tenant_archived', updated_at = p_now
         WHERE j.tenant_id = v_tenant AND j.status IN ('pending', 'running');
        UPDATE public.api_keys k SET revoked_at = p_now WHERE k.tenant_id = v_tenant AND k.revoked_at IS NULL;
        UPDATE public.webhook_subscriptions w SET is_active = false WHERE w.tenant_id = v_tenant AND w.is_active;
        UPDATE public.tenant_subscriptions s
           SET status = 'archived', archived_at = p_now, version = s.version + 1, updated_at = p_now
         WHERE s.tenant_id = v_tenant;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, reason, payload)
        VALUES (v_tenant, 'base', 'subscription.archived', 'expired', 'archived', 'system', NULL, jsonb_build_object('derived_rows', v_rows));
        v_tenants := v_tenants + 1;
        -- A final export when none was made in the last 7 days (SUB §6.4 item 3).
        IF NOT EXISTS (SELECT 1 FROM public.tenant_exports e WHERE e.tenant_id = v_tenant AND e.created_at > p_now - interval '7 days'
                                                              AND e.status IN ('queued', 'running', 'ready')) THEN
            PERFORM billing_internal.queue_tenant_export(v_tenant, 'archive');
        END IF;
    END LOOP;
    RETURN private.retention_result(v_rows, v_tenants, 0, false);
END;
$$;
REVOKE ALL ON FUNCTION private.ret_tenant_archive(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO private.retention_rules (key, sort, category, description, horizon, horizon_note, basis, action, executor, proposed_by, housekeeping)
VALUES
    ('tenant_archive', 300, 'clinical',
     'T9: an expired clinic at expiry + lock window, after an on-demand backup: archived (derived data deleted, API keys revoked, webhooks disabled, final export).',
     INTERVAL '30 days', 'lock window after expiry (platform_settings.lock_window_days)', 'SUB §6.3 T9, §6.4 (SUB-D3)', 'delete',
     'private.ret_tenant_archive(text, timestamptz, integer)'::regprocedure, 'migration:13c', false),
    ('tenant_purge', 310, 'clinical',
     'T11/T12: the clinics of an approved purge batch, after its backup: every row and object deleted except the statutory survivors; tombstone and deletion certificate.',
     INTERVAL '180 days', 'purge horizon after expiry (platform_settings.purge_after_days) or 7 days after an owner deletion request; admin approval per batch',
     'SUB §6.3 T11/T12, §6.6 (SUB-D7)', 'delete', 'private.ret_tenant_purge(text, timestamptz, integer)'::regprocedure, 'migration:13c', false);

-- 3. Eligibility, dry run, approval ----------------------------------------------------------------------------------------------
CREATE FUNCTION private.purge_eligible(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, source text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select s.tenant_id, case when d.tenant_id is not null then 'deletion_request' else 'horizon' end
    from public.tenant_subscriptions s
    join public.tenants t on t.id = s.tenant_id and t.purged_at is null
    left join public.tenant_deletion_requests d on d.tenant_id = s.tenant_id
   where s.status = 'archived'
     and ((d.tenant_id is not null and d.purge_after <= p_now) or (s.purge_at is not null and s.purge_at <= p_now))
     and not exists (select 1 from public.purge_batches b where s.tenant_id = any (b.tenants) and b.status in ('dry_run', 'approved', 'running'))
$$;
REVOKE ALL ON FUNCTION private.purge_eligible(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Pre-purge notices (T11: 30, 7 and 1 days) sent or attempted; a deletion request (T12) needs none (the owner asked).
CREATE FUNCTION private.purge_notices_ok(p_tenant uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select exists (select 1 from public.tenant_deletion_requests d where d.tenant_id = p_tenant)
      or (select count(distinct n.notice) from billing_internal.billing_notices n
           where n.tenant_id = p_tenant and n.notice in ('purge_30d', 'purge_7d', 'purge_1d')) = 3
$$;
REVOKE ALL ON FUNCTION private.purge_notices_ok(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.purge_export_ok(p_tenant uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select exists (select 1 from public.tenant_exports e where e.tenant_id = p_tenant and e.status in ('ready', 'expired'))
$$;
REVOKE ALL ON FUNCTION private.purge_export_ok(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION platform.purge_dry_run(p_tenants uuid[] DEFAULT NULL, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_now timestamptz := now();
    v_ids uuid[];
    v_tenants jsonb := '{}'::jsonb;
    v_id uuid;
    v_store record;
    v_batch uuid;
    v_total bigint := 0;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    SELECT array_agg(e.tenant_id ORDER BY e.tenant_id) INTO v_ids FROM private.purge_eligible(v_now) e
     WHERE p_tenants IS NULL OR e.tenant_id = ANY (p_tenants);
    IF v_ids IS NULL THEN
        RAISE 'NOTHING_TO_PURGE' USING ERRCODE = 'P0001';
    END IF;
    IF cardinality(v_ids) > 50 THEN
        v_ids := v_ids[1:50];
    END IF;
    FOREACH v_id IN ARRAY v_ids LOOP
        SELECT * INTO v_store FROM private.tenant_storage(v_id);
        v_tenants := v_tenants || jsonb_build_object(v_id::text, jsonb_build_object(
            'clinic_name', (SELECT t.name FROM public.tenants t WHERE t.id = v_id),
            'source', (SELECT e.source FROM private.purge_eligible(v_now) e WHERE e.tenant_id = v_id),
            'counts', private.purge_counts(v_id),
            'storage_objects', v_store.objects, 'storage_bytes', v_store.bytes,
            'notices_ok', private.purge_notices_ok(v_id), 'export_ok', private.purge_export_ok(v_id),
            'owner_email', (SELECT u.email::text FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                             WHERE m.tenant_id = v_id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)));
        v_total := v_total + (SELECT coalesce(sum(value::bigint), 0) FROM jsonb_each_text(v_tenants -> v_id::text -> 'counts'));
    END LOOP;
    INSERT INTO public.purge_batches (tenants, dry_run, dry_run_at, created_by)
    VALUES (v_ids, jsonb_build_object('tenants', v_tenants, 'rows', v_total), v_now, v_actor)
    RETURNING id INTO v_batch;
    INSERT INTO ops.backup_requests (reason, batch_id) VALUES ('purge', v_batch);
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'lifecycle.purge_dry_run', NULL,
            jsonb_build_object('batch_id', v_batch, 'tenants', cardinality(v_ids), 'rows', v_total));
    RETURN jsonb_build_object('batch_id', v_batch, 'tenants', cardinality(v_ids), 'rows', v_total);
END;
$$;

CREATE FUNCTION platform.approve_purge(p_batch uuid, p_confirm text, p_reason text, p_override_reason text DEFAULT NULL,
                                       p_actor uuid DEFAULT NULL)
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
    v_override text := nullif(btrim(p_override_reason), '');
    v_b public.purge_batches;
    v_n integer;
    v_blocked integer;
    v_eligible integer;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF v_override IS NOT NULL AND char_length(v_override) > 500 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_b FROM public.purge_batches b WHERE b.id = p_batch FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'PURGE_BATCH_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_b.status <> 'dry_run' THEN
        RAISE 'PURGE_BATCH_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF v_b.dry_run_at < now() - interval '7 days' THEN
        RAISE 'PURGE_DRY_RUN_STALE' USING ERRCODE = 'P0001';
    END IF;
    v_n := cardinality(v_b.tenants);
    IF p_confirm IS DISTINCT FROM format('PURGE %s CLINICS', v_n) THEN
        RAISE 'PURGE_CONFIRMATION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    -- Every clinic must still be eligible (a re-purchase in between restores it, D-10).
    SELECT count(*) INTO v_eligible FROM unnest(v_b.tenants) t
     WHERE EXISTS (SELECT 1 FROM public.tenant_subscriptions s JOIN public.tenants x ON x.id = s.tenant_id
                    LEFT JOIN public.tenant_deletion_requests d ON d.tenant_id = s.tenant_id
                   WHERE s.tenant_id = t AND s.status = 'archived' AND x.purged_at IS NULL
                     AND ((d.tenant_id IS NOT NULL AND d.purge_after <= now()) OR s.purge_at <= now()));
    IF v_eligible <> v_n THEN
        RAISE 'PURGE_TENANT_NOT_ELIGIBLE' USING ERRCODE = 'P0001';
    END IF;
    -- D-9: notices sent and an export offered for every clinic, or a recorded override.
    SELECT count(*) INTO v_blocked FROM unnest(v_b.tenants) t
     WHERE NOT private.purge_notices_ok(t) OR NOT private.purge_export_ok(t);
    IF v_blocked > 0 AND v_override IS NULL THEN
        RAISE 'PURGE_PRECONDITIONS' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.purge_batches b
       SET status = 'approved', approved_by = v_actor, approved_at = now(), approval_reason = v_reason,
           override_reason = CASE WHEN v_blocked > 0 THEN v_override END
     WHERE b.id = p_batch;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'lifecycle.purge_approved', NULL,
            jsonb_build_object('batch_id', p_batch, 'tenants', v_n, 'rows', v_b.dry_run -> 'rows', 'reason', v_reason,
                               'override_reason', CASE WHEN v_blocked > 0 THEN v_override END, 'blocked_tenants', v_blocked));
    RETURN jsonb_build_object('batch_id', p_batch, 'status', 'approved', 'backup_ok', private.purge_backup_ok(
        (SELECT b FROM public.purge_batches b WHERE b.id = p_batch)));
END;
$$;

CREATE FUNCTION platform.cancel_purge_batch(p_batch uuid, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_b public.purge_batches;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO v_b FROM public.purge_batches b WHERE b.id = p_batch FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'PURGE_BATCH_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- A running batch is never stopped halfway from the portal (resumability over reversibility); dry_run/approved only.
    IF v_b.status NOT IN ('dry_run', 'approved') THEN
        RAISE 'PURGE_BATCH_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.purge_batches b SET status = 'cancelled', cancelled_reason = v_reason WHERE b.id = p_batch;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'lifecycle.purge_cancelled', NULL, jsonb_build_object('batch_id', p_batch, 'reason', v_reason));
END;
$$;

CREATE FUNCTION platform.lifecycle_queue(p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM private.platform_actor(p_actor);
    RETURN jsonb_build_object(
        'archives', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'tenant_id', s.tenant_id, 'clinic_name', t.name, 'expired_at', s.expired_at, 'archive_at', s.archive_at,
            'notices', (SELECT coalesce(jsonb_agg(n.notice ORDER BY n.notice), '[]'::jsonb) FROM billing_internal.billing_notices n
                         WHERE n.tenant_id = s.tenant_id AND n.notice LIKE 'archive_%'),
            'export', (SELECT e.status FROM public.tenant_exports e WHERE e.tenant_id = s.tenant_id ORDER BY e.created_at DESC LIMIT 1),
            'backup', (SELECT b.status FROM ops.backup_requests b WHERE b.tenant_id = s.tenant_id ORDER BY b.requested_at DESC LIMIT 1))
            ORDER BY s.archive_at)
            FROM public.tenant_subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
           WHERE s.status = 'expired' AND s.archive_at IS NOT NULL), '[]'::jsonb),
        'purges', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'tenant_id', s.tenant_id, 'clinic_name', t.name, 'archived_at', s.archived_at, 'purge_at', s.purge_at,
            'deletion_requested_at', d.requested_at, 'purge_after', d.purge_after,
            'eligible', EXISTS (SELECT 1 FROM private.purge_eligible(now()) e WHERE e.tenant_id = s.tenant_id),
            'notices_ok', private.purge_notices_ok(s.tenant_id), 'export_ok', private.purge_export_ok(s.tenant_id))
            ORDER BY coalesce(d.purge_after, s.purge_at))
            FROM public.tenant_subscriptions s JOIN public.tenants t ON t.id = s.tenant_id AND t.purged_at IS NULL
            LEFT JOIN public.tenant_deletion_requests d ON d.tenant_id = s.tenant_id
           WHERE s.status = 'archived'), '[]'::jsonb),
        'batches', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id', b.id, 'status', b.status, 'tenants', cardinality(b.tenants), 'rows', b.dry_run -> 'rows',
            'dry_run_at', b.dry_run_at, 'approved_at', b.approved_at, 'completed_at', b.completed_at,
            'override', b.override_reason IS NOT NULL, 'backup_ok', private.purge_backup_ok(b),
            'clinics', (SELECT jsonb_agg(jsonb_build_object('tenant_id', k.key, 'clinic_name', k.value ->> 'clinic_name',
                                                            'rows', (SELECT coalesce(sum(c.value::bigint), 0) FROM jsonb_each_text(k.value -> 'counts') c),
                                                            'storage_objects', k.value -> 'storage_objects', 'storage_bytes', k.value -> 'storage_bytes',
                                                            'notices_ok', k.value -> 'notices_ok', 'export_ok', k.value -> 'export_ok'))
                          FROM jsonb_each(b.dry_run -> 'tenants') k)) ORDER BY b.dry_run_at DESC)
            FROM public.purge_batches b WHERE b.dry_run_at > now() - interval '90 days'), '[]'::jsonb),
        'certificates', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id', c.id, 'tenant_id', c.tenant_id, 'clinic_name', c.clinic_name, 'purged_at', c.purged_at, 'counts', c.counts,
            'storage_objects', c.storage_objects, 'storage_bytes', c.storage_bytes, 'backup_retention_note', c.backup_retention_note)
            ORDER BY c.purged_at DESC) FROM public.deletion_certificates c), '[]'::jsonb));
END;
$$;

DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY['platform.purge_dry_run(uuid[], uuid)', 'platform.approve_purge(uuid, text, text, text, uuid)',
                                 'platform.cancel_purge_batch(uuid, text, uuid)', 'platform.lifecycle_queue(uuid)']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_sig);
    END LOOP;
END;
$$;

CREATE FUNCTION public.platform_purge_dry_run(p_tenants uuid[] DEFAULT NULL) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.purge_dry_run(p_tenants) $$;
CREATE FUNCTION public.platform_approve_purge(p_batch uuid, p_confirm text, p_reason text, p_override_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.approve_purge(p_batch, p_confirm, p_reason, p_override_reason) $$;
CREATE FUNCTION public.platform_cancel_purge_batch(p_batch uuid, p_reason text) RETURNS void
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.cancel_purge_batch(p_batch, p_reason) $$;
CREATE FUNCTION public.platform_lifecycle_queue() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ select platform.lifecycle_queue() $$;
DO $$
DECLARE
    v_sig text;
BEGIN
    FOREACH v_sig IN ARRAY ARRAY['public.platform_purge_dry_run(uuid[])', 'public.platform_approve_purge(uuid, text, text, text)',
                                 'public.platform_cancel_purge_batch(uuid, text)', 'public.platform_lifecycle_queue()']
    LOOP
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', v_sig);
    END LOOP;
END;
$$;

-- 4. Owner deletion request (T12, D-11) -----------------------------------------------------------------------------------------
CREATE FUNCTION public.request_clinic_deletion(p_confirm text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid := authz.active_tenant_id();
    v_name text;
    v_sub public.tenant_subscriptions;
    v_now timestamptz := now();
BEGIN
    IF v_uid IS NULL OR v_tenant IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- D-11 recent authentication, repeated in the database (V2-11 000175: password or code within 10 minutes).
    PERFORM private.assert_recent_auth('most-sensitive');
    SELECT t.name INTO v_name FROM public.tenants t WHERE t.id = v_tenant FOR UPDATE;
    IF p_confirm IS DISTINCT FROM v_name THEN
        RAISE 'DELETION_CONFIRMATION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = v_tenant FOR UPDATE;
    IF v_sub.status IN ('purged') OR EXISTS (SELECT 1 FROM public.tenant_deletion_requests d WHERE d.tenant_id = v_tenant) THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.tenant_deletion_requests (tenant_id, requested_by, requested_at, purge_after)
    VALUES (v_tenant, v_uid, v_now, v_now + interval '7 days');
    -- Access ends now; archive at once (the lifecycle job, after its backup); purge eligible after the cooling-off.
    UPDATE public.tenant_subscriptions s
       SET status = CASE WHEN s.status IN ('archived') THEN s.status ELSE 'expired' END,
           expired_at = coalesce(s.expired_at, v_now), access_ends_at = least(coalesce(s.access_ends_at, v_now), v_now),
           cancel_at_period_end = true, canceled_at = coalesce(s.canceled_at, v_now), cancel_source = 'owner',
           comp_until = NULL, archive_at = least(coalesce(s.archive_at, v_now), v_now), purge_at = v_now + interval '7 days',
           version = s.version + 1, updated_at = v_now
     WHERE s.tenant_id = v_tenant;
    IF v_sub.provider_subscription_id IS NOT NULL THEN
        INSERT INTO billing_internal.subscriptions_to_cancel (tenant_id, provider_subscription_id, reason)
        VALUES (v_tenant, v_sub.provider_subscription_id, 'deletion_request')
        ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (v_tenant, 'base', 'tenant.deletion_requested', v_sub.status, 'expired', 'owner', v_uid, NULL,
            jsonb_build_object('purge_after', v_now + interval '7 days'));
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.deletion_requested', 'tenant', v_tenant, jsonb_build_object('purge_after', v_now + interval '7 days'));
    RETURN jsonb_build_object('purge_after', v_now + interval '7 days');
END;
$$;
REVOKE EXECUTE ON FUNCTION public.request_clinic_deletion(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_clinic_deletion(text) TO authenticated;

-- 5. Service entries -------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.backup_request_report_system(p_id uuid, p_ok boolean, p_note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
BEGIN
    IF v_caller NOT IN ('service_role', 'postgres') THEN
        RAISE 'SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
    UPDATE ops.backup_requests b SET status = CASE WHEN p_ok THEN 'ok' ELSE 'failed' END, reported_at = now(), note = left(p_note, 200)
     WHERE b.id = p_id AND b.status = 'pending';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.backup_request_report_system(uuid, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.backup_request_report_system(uuid, boolean, text) TO service_role;

CREATE FUNCTION public.tenant_lifecycle_system(p_action text, p_now timestamptz, p_limit integer DEFAULT 500, p_ids uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
    v_now timestamptz := least(coalesce(p_now, now()), now() + interval '400 days');
    v_n integer;
BEGIN
    IF v_caller NOT IN ('service_role', 'postgres') THEN
        RAISE 'SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
    IF p_action = 'prepare' THEN
        -- Backups for archives due within a day (one pending or fresh request per clinic), T9 - 7 days exports.
        INSERT INTO ops.backup_requests (reason, tenant_id)
        SELECT 'archive', s.tenant_id FROM public.tenant_subscriptions s
         WHERE s.status = 'expired' AND s.archive_at <= v_now + interval '1 day'
           AND (s.comp_until IS NULL OR s.comp_until <= v_now)
           AND NOT EXISTS (SELECT 1 FROM ops.backup_requests b WHERE b.tenant_id = s.tenant_id AND b.reason = 'archive'
                            AND (b.status = 'pending' OR b.reported_at >= v_now - interval '2 days'));
        GET DIAGNOSTICS v_n = ROW_COUNT;
        PERFORM billing_internal.queue_tenant_export(s.tenant_id, 'archive')
           FROM public.tenant_subscriptions s
          WHERE s.status = 'expired' AND s.archive_at IS NOT NULL AND s.archive_at - interval '7 days' <= v_now
            AND NOT EXISTS (SELECT 1 FROM public.tenant_exports e WHERE e.tenant_id = s.tenant_id
                             AND e.created_at > v_now - interval '14 days' AND e.status IN ('queued', 'running', 'ready'));
        RETURN jsonb_build_object('backups_requested', v_n,
                                  'pending_backups', (SELECT coalesce(jsonb_agg(b.id), '[]'::jsonb) FROM ops.backup_requests b WHERE b.status = 'pending'));
    ELSIF p_action = 'archive' THEN
        RETURN private.retention_execute('tenant_archive', 'live', v_now, least(greatest(coalesce(p_limit, 20), 1), 50));
    ELSIF p_action = 'purge' THEN
        RETURN private.retention_execute('tenant_purge', 'live', v_now, least(greatest(coalesce(p_limit, 500), 1), 5000));
    ELSIF p_action = 'notices' THEN
        RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'id', c.id, 'email', c.notify_email, 'clinic_name', c.clinic_name, 'purged_at', c.purged_at,
                    'rows', (SELECT coalesce(sum(x.value::bigint), 0) FROM jsonb_each_text(c.counts) x),
                    'objects', c.storage_objects)), '[]'::jsonb)
                  FROM public.deletion_certificates c WHERE c.notify_email IS NOT NULL AND c.notified_at IS NULL);
    ELSIF p_action = 'noticed' THEN
        UPDATE public.deletion_certificates c SET notify_email = NULL, notified_at = now()
         WHERE c.id = ANY (coalesce(p_ids, '{}')) AND c.notified_at IS NULL;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        RETURN jsonb_build_object('noticed', v_n);
    END IF;
    RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.tenant_lifecycle_system(text, timestamptz, integer, uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_lifecycle_system(text, timestamptz, integer, uuid[]) TO service_role;

-- 6. "Run lifecycle now" (portal) and the daily schedule -------------------------------------------------------------------------
CREATE FUNCTION platform.run_lifecycle_now(p_actor uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_job uuid;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    v_job := ops.enqueue_job('tenant.lifecycle', NULL, '{}'::jsonb,
                             'tenant.lifecycle:manual:' || replace(gen_random_uuid()::text, '-', ''), now(), 3);
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'lifecycle.run_now', NULL, jsonb_build_object('job_id', v_job));
    RETURN v_job;
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.run_lifecycle_now(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.run_lifecycle_now(uuid) TO authenticated, service_role;
CREATE FUNCTION public.platform_run_lifecycle_now() RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.run_lifecycle_now() $$;
REVOKE EXECUTE ON FUNCTION public.platform_run_lifecycle_now() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_run_lifecycle_now() TO authenticated;

-- 7. The clinical delete guards learn the retention token (FF-3, D-4) ----------------------------------------------------------
-- Each guard below refuses a DELETE of a sealed or append-only clinical row unless the clinic's own row is gone (the cascade of a
-- whole-clinic delete, R-4a). The tombstone (D-4) keeps the clinic's row, so the purge runs inside private.retention_execute instead:
-- a DELETE is allowed when private.retention_active() is true (the token of an approved retention rule's executor, V2-13 D-14; no
-- API role can set it). Each body is the latest definition (feature/v2 + 13b) with only the first statement added.

CREATE OR REPLACE FUNCTION public.clinical_notes_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.visit_id IS DISTINCT FROM OLD.visit_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id) THEN
    RAISE EXCEPTION 'CLINICAL_NOTES_KEY_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF (SELECT auth.uid()) IS NOT NULL THEN
    -- 05-11a (M-SIGNED): the parent visit must be unsigned, or reopened for amendment. A visit the caller cannot see
    -- counts as locked (fail closed).
    IF NOT EXISTS (SELECT 1 FROM public.visits v
                    WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id
                      AND (v.signed_at IS NULL OR v.status = 'in_consultation')) THEN
      RAISE EXCEPTION 'CLINICAL_NOTES_VISIT_SIGNED' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND NOT public.has_permission(NEW.tenant_id, 'consultations:edit')
       AND (to_jsonb(NEW) - 'vitals' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'vitals' - 'updated_at') THEN
      RAISE EXCEPTION 'CLINICAL_NOTES_VITALS_ONLY' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- 000107 (R-3): the same seal for a writer with no session (the service role, a definer called without one). R-4a: a
    -- DELETE passes when the row's clinic no longer exists (tenant purge cascade).
    IF EXISTS (SELECT 1 FROM public.visits v
                WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id
                  AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation')
       AND NOT (TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id)) THEN
      RAISE EXCEPTION 'CLINICAL_NOTES_VISIT_SIGNED' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.prescription_items_integrity_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_rx uuid;
    v_tenant uuid;
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.prescription_id IS DISTINCT FROM OLD.prescription_id
            OR (OLD.tenant_id IS NOT NULL AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) THEN
        RAISE EXCEPTION 'PRESCRIPTION_ITEM_KEY_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    v_rx := CASE WHEN TG_OP = 'DELETE' THEN OLD.prescription_id ELSE NEW.prescription_id END;
    v_tenant := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
    IF v_uid IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1
                         FROM public.prescriptions p
                         JOIN public.visits v ON v.tenant_id = p.tenant_id AND v.id = p.visit_id
                        WHERE p.id = v_rx
                          AND (v.signed_at IS NULL OR v.status = 'in_consultation')) THEN
            RAISE EXCEPTION 'PRESCRIPTION_ITEM_VISIT_SIGNED' USING ERRCODE = '42501';
        END IF;
    ELSE
        -- 000107 (R-3): a writer with no session meets the same seal. R-4a: a DELETE passes when the clinic is gone.
        IF EXISTS (SELECT 1
                     FROM public.prescriptions p
                     JOIN public.visits v ON v.tenant_id = p.tenant_id AND v.id = p.visit_id
                    WHERE p.id = v_rx
                      AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation')
           AND NOT (TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant)) THEN
            RAISE EXCEPTION 'PRESCRIPTION_ITEM_VISIT_SIGNED' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.consultation_diagnoses_integrity_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_visit uuid;
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
            OR NEW.visit_id IS DISTINCT FROM OLD.visit_id OR NEW.patient_id IS DISTINCT FROM OLD.patient_id) THEN
        RAISE EXCEPTION 'DIAGNOSIS_KEY_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'DELETE' THEN
        v_tenant := OLD.tenant_id;
        v_visit := OLD.visit_id;
    ELSE
        v_tenant := NEW.tenant_id;
        v_visit := NEW.visit_id;
    END IF;
    IF v_uid IS NOT NULL THEN
        IF TG_OP = 'INSERT'
           AND NOT EXISTS (SELECT 1 FROM public.visits v
                            WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.visit_id AND v.patient_id = NEW.patient_id) THEN
            RAISE EXCEPTION 'DIAGNOSIS_PATIENT_MISMATCH' USING ERRCODE = '42501';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.visits v
                        WHERE v.tenant_id = v_tenant AND v.id = v_visit
                          AND (v.signed_at IS NULL OR v.status = 'in_consultation')) THEN
            RAISE EXCEPTION 'DIAGNOSIS_VISIT_SIGNED' USING ERRCODE = '42501';
        END IF;
    ELSE
        -- 000107 (R-3, R-4a), as above.
        IF EXISTS (SELECT 1 FROM public.visits v
                    WHERE v.tenant_id = v_tenant AND v.id = v_visit
                      AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation')
           AND NOT (TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant)) THEN
            RAISE EXCEPTION 'DIAGNOSIS_VISIT_SIGNED' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.invoice_items_integrity_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_invoice uuid;
    v_inv record;
    v_paid numeric;
    v_others numeric;
    v_new_total numeric;
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
            OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id) THEN
        RAISE EXCEPTION 'INVOICE_ITEM_KEY_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF TG_OP <> 'DELETE' THEN
        NEW.total_price := round(NEW.unit_price * NEW.quantity, 2);
    END IF;

    IF v_uid IS NULL THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        v_tenant := OLD.tenant_id;
        v_invoice := OLD.invoice_id;
    ELSE
        v_tenant := NEW.tenant_id;
        v_invoice := NEW.invoice_id;
    END IF;

    -- Only callers the item policies admit get here; anyone else is refused by RLS as before (no status oracle).
    IF NOT (public.has_permission(v_tenant, 'billing:collect')
            OR (public.has_permission(v_tenant, 'consultations:edit')
                AND EXISTS (SELECT 1 FROM public.invoices i
                              JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
                             WHERE i.tenant_id = v_tenant AND i.id = v_invoice AND v.doctor_id = v_uid))) THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;

    -- The invoice row lock serialises this check with record_payment (which locks the same row first).
    SELECT inv.status, inv.discount, inv.tax INTO v_inv
      FROM public.invoices inv
     WHERE inv.tenant_id = v_tenant AND inv.id = v_invoice
       FOR UPDATE;
    IF NOT FOUND THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW; -- the composite FK refuses the row
    END IF;

    IF v_inv.status IN ('paid', 'cancelled', 'void') THEN
        RAISE EXCEPTION 'INVOICE_ITEMS_LOCKED' USING ERRCODE = '42501';
    END IF;

    IF (TG_OP = 'DELETE' AND OLD.total_price > 0) OR (TG_OP = 'UPDATE' AND NEW.total_price < OLD.total_price) THEN
        SELECT b.net_paid INTO v_paid FROM private.invoice_balance(v_invoice) b;
        IF v_paid > 0 THEN
            SELECT coalesce(sum(it.total_price), 0) INTO v_others
              FROM public.invoice_items it
             WHERE it.tenant_id = v_tenant AND it.invoice_id = v_invoice AND it.id <> OLD.id;
            v_new_total := greatest(v_others + (CASE WHEN TG_OP = 'UPDATE' THEN NEW.total_price ELSE 0 END)
                                    - v_inv.discount + v_inv.tax, 0);
            IF v_new_total <= v_paid THEN
                RAISE EXCEPTION 'INVOICE_BELOW_COLLECTED' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.follow_ups_integrity_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_visit uuid;
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
            OR NEW.patient_id IS DISTINCT FROM OLD.patient_id
            OR (NEW.visit_id IS DISTINCT FROM OLD.visit_id
                -- the FK's ON DELETE SET NULL (visit_id): the system path clears the link once the visit is gone
                AND NOT (v_uid IS NULL AND NEW.visit_id IS NULL
                         AND NOT EXISTS (SELECT 1 FROM public.visits v
                                          WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id)))) THEN
        RAISE EXCEPTION 'FOLLOW_UP_KEY_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'DELETE' THEN
        v_tenant := OLD.tenant_id;
        v_visit := OLD.visit_id;
    ELSE
        v_tenant := NEW.tenant_id;
        v_visit := NEW.visit_id;
    END IF;
    IF v_visit IS NOT NULL THEN
        IF v_uid IS NOT NULL THEN
            IF TG_OP = 'INSERT'
               AND NOT EXISTS (SELECT 1 FROM public.visits v
                                WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.visit_id AND v.patient_id = NEW.patient_id) THEN
                RAISE EXCEPTION 'FOLLOW_UP_PATIENT_MISMATCH' USING ERRCODE = '42501';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM public.visits v
                            WHERE v.tenant_id = v_tenant AND v.id = v_visit
                              AND (v.signed_at IS NULL OR v.status = 'in_consultation')) THEN
                RAISE EXCEPTION 'FOLLOW_UP_VISIT_SIGNED' USING ERRCODE = '42501';
            END IF;
        ELSE
            -- 000107 (R-3, R-4a), as above.
            IF EXISTS (SELECT 1 FROM public.visits v
                        WHERE v.tenant_id = v_tenant AND v.id = v_visit
                          AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation')
               AND NOT (TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant)) THEN
                RAISE EXCEPTION 'FOLLOW_UP_VISIT_SIGNED' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.visits_sealed_delete_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF OLD.signed_at IS NOT NULL
       AND NOT ((SELECT auth.uid()) IS NULL AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id)) THEN
        RAISE EXCEPTION 'VISIT_SIGNED_DELETE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
END;
$function$;

CREATE OR REPLACE FUNCTION private.visit_revisions_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'REVISION_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    -- DELETE: only a writer with no session, and only by the cascade of a tenant purge (R-4a). The visit FK is RESTRICT, so a visit
    -- with an amendment row cannot be deleted at all.
    IF (SELECT auth.uid()) IS NOT NULL
       OR EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
        RAISE EXCEPTION 'REVISION_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
END;
$function$;

CREATE OR REPLACE FUNCTION private.prescriptions_seal_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_sealed boolean;
    v_signer uuid;
    v_proven boolean;
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    IF v_uid IS NOT NULL THEN
        -- A visit the caller cannot see counts as sealed (fail closed) for the seal rule; the pair rule below needs a positive proof.
        v_sealed := NOT EXISTS (SELECT 1 FROM public.visits v
                                 WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id
                                   AND (v.signed_at IS NULL OR v.status = 'in_consultation'));
    ELSE
        v_sealed := EXISTS (SELECT 1 FROM public.visits v
                             WHERE v.tenant_id = OLD.tenant_id AND v.id = OLD.visit_id
                               AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation');
    END IF;

    IF TG_OP = 'DELETE' THEN
        IF NOT v_sealed THEN
            RETURN OLD;
        END IF;
        -- R-4a: the cascade of a tenant purge.
        IF v_uid IS NULL AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'RX_SEALED' USING ERRCODE = '42501';
    END IF;

    -- UPDATE. R-8, narrowed by R-12: while the visit is sealed only updated_at and the PDF pair may change; letterhead_mode is frozen.
    IF v_sealed
       AND (to_jsonb(NEW) - 'updated_at' - 'pdf_storage_path' - 'pdf_sha256')
           IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'pdf_storage_path' - 'pdf_sha256') THEN
        RAISE EXCEPTION 'RX_SEALED' USING ERRCODE = '42501';
    END IF;

    -- R-12: a version change never carries a pair (finalize clears it): the pair is always the canonical key of the row's own version.
    IF NEW.version IS DISTINCT FROM OLD.version AND (NEW.pdf_storage_path IS NOT NULL OR NEW.pdf_sha256 IS NOT NULL) THEN
        RAISE EXCEPTION 'RX_PDF_PATH_INVALID' USING ERRCODE = '42501';
    END IF;
    IF NEW.pdf_storage_path IS NOT DISTINCT FROM OLD.pdf_storage_path AND NEW.pdf_sha256 IS NOT DISTINCT FROM OLD.pdf_sha256 THEN
        RETURN NEW;
    END IF;

    -- The visit's signer, only when the visit is proven sealed (signed, not reopened) and visible to this writer (S-10).
    SELECT v.signed_by INTO v_signer
      FROM public.visits v
     WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.visit_id
       AND v.signed_at IS NOT NULL AND v.status <> 'in_consultation';
    v_proven := FOUND;

    IF OLD.pdf_storage_path IS NOT NULL OR OLD.pdf_sha256 IS NOT NULL THEN
        -- An existing pair never changes. It is cleared (both columns) only
        --  (a) by the statement that raises the version (the amendment's finalize), or
        --  (b) 000111 (S-3): by the signer of the sealed visit, at the same version, when the recorded object no longer exists, so the signer's
        --      own archive retry is never blocked by a broken pair.
        IF NEW.pdf_storage_path IS NULL AND NEW.pdf_sha256 IS NULL THEN
            IF NEW.version > OLD.version THEN
                RETURN NEW;
            END IF;
            IF v_uid IS NOT NULL AND v_proven AND v_signer = v_uid AND OLD.pdf_storage_path IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM storage.objects o
                                WHERE o.bucket_id = 'prescriptions' AND o.name = OLD.pdf_storage_path) THEN
                RETURN NEW;
            END IF;
        END IF;
        RAISE EXCEPTION 'RX_PDF_WRITE_ONCE' USING ERRCODE = '42501';
    END IF;

    -- NULL to a value: once, both columns together, for a signed header of a visit proven sealed, at its own canonical key, by the signer, for an
    -- object the signer stored there (ruling R-A).
    IF NOT v_proven OR NEW.signed_at IS NULL THEN
        RAISE EXCEPTION 'RX_PDF_NOT_SEALED' USING ERRCODE = '42501';
    END IF;
    IF NEW.pdf_storage_path IS NULL OR NEW.pdf_sha256 IS NULL
       OR NEW.pdf_storage_path IS DISTINCT FROM (NEW.tenant_id::text || '/' || NEW.visit_id::text || '/rx_v' || NEW.version::text || '.pdf') THEN
        RAISE EXCEPTION 'RX_PDF_PATH_INVALID' USING ERRCODE = '42501';
    END IF;
    IF v_uid IS NULL OR v_signer IS DISTINCT FROM v_uid THEN
        RAISE EXCEPTION 'RX_PDF_SIGNER_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM storage.objects o
                    WHERE o.bucket_id = 'prescriptions' AND o.name = NEW.pdf_storage_path
                      AND coalesce(o.owner_id, o.owner::text) = v_uid::text) THEN
        RAISE EXCEPTION 'RX_PDF_OBJECT_INVALID' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.patient_documents_no_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
    -- V2-13c 13C-04: a tenant purge inside private.retention_execute (approved rule, retention token) deletes sealed rows too.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN OLD;
    END IF;
    -- R-4a: the purge of a whole clinic (no session, and the clinic's own row is already gone).
    IF (SELECT auth.uid()) IS NULL AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'LAB_DOCUMENT_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$function$;

-- 8. Schedule ------------------------------------------------------------------------------------------------------------------
-- ops.ensure_schedules from its latest body (13b 000182 rebuilt on V2-13's) plus `tenant-lifecycle`; applied at once.
CREATE OR REPLACE FUNCTION ops.ensure_schedules(p_activate_kick boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    r RECORD;
    v_job RECORD;
    v_id BIGINT;
    v_expected TEXT[] := '{}';
    v_created TEXT[] := '{}';
    v_updated TEXT[] := '{}';
    v_inactive TEXT[] := '{}';
    v_activated TEXT[] := '{}';
BEGIN
    IF pg_catalog.to_regclass('cron.job') IS NULL THEN
        RAISE EXCEPTION 'pg_cron_missing' USING ERRCODE = '55000';
    END IF;

    -- The schedules of migrations 000033, 000035, 000039, 000040, 000162, 000176, 000177 and 000179, verbatim (name-keyed:
    -- cron.schedule with an existing name updates that row instead of adding one).
    FOR r IN
        SELECT s.name, s.schedule, s.command
          FROM (VALUES
              ('jobs-kick', '* * * * *', 'select ops.kick_job_runner()'),
              ('jobs-reap', '* * * * *', 'select ops.reap_jobs()'),
              ('cron-history-cleanup', '15 0 * * *',
               $c$delete from cron.job_run_details where end_time < now() - interval '7 days'$c$),
              ('delivery-reap', '* * * * *', 'select ops.reap_delivery_rows()'),
              ('ops-evaluate-alerts', '*/5 * * * *', 'select ops.evaluate_alerts()'),
              ('ops-heartbeat', '0 */6 * * *', 'select ops.heartbeat()'),
              ('ops-quota-snapshot', '30 21 * * *', 'select ops.quota_snapshot()'),
              ('ops-quota-weekly-summary', '30 3 * * 1', 'select ops.enqueue_quota_weekly_summary()'),
              ('ops-cleanup', '45 21 * * *', 'select ops.cleanup()'),
              ('reminder-scan', '*/5 * * * *', 'select ops.enqueue_reminder_scan()'),
              ('audit-seal', '0 19 * * *', 'select ops.enqueue_audit_seal()'),
              ('retention-sweep', '30 20 * * *', 'select ops.enqueue_retention_sweep()'),
              ('storage-delete', '*/10 * * * *', 'select ops.enqueue_storage_delete()'),
              -- V2-13b 13B-02/13B-03 (000181, 000182): the billing jobs.
              ('billing-housekeeping', '7 * * * *', 'select ops.enqueue_billing_housekeeping()'),
              ('billing-tick', '*/15 * * * *', $c$select ops.enqueue_billing_job('billing.tick', interval '15 minutes')$c$),
              ('billing-reconcile', '30 21 * * *', $c$select ops.enqueue_billing_job('billing.reconcile', interval '1 day')$c$),
              ('billing-notify', '30 3 * * *', $c$select ops.enqueue_billing_job('billing.notify', interval '1 day')$c$),
              -- V2-13c 13C-04 (000303): the daily data lifecycle (archive, purge of approved batches, certificates) at 02:30 IST.
              ('tenant-lifecycle', '0 21 * * *', $c$select ops.enqueue_billing_job('tenant.lifecycle', interval '1 day')$c$)
          ) AS s(name, schedule, command)
    LOOP
        v_expected := v_expected || r.name;
        SELECT j.jobid, j.schedule, j.command, j.active
          INTO v_job
          FROM cron.job j
         WHERE j.jobname = r.name AND j.username = current_user;

        IF NOT FOUND THEN
            v_id := cron.schedule(r.name, r.schedule, r.command);
            v_created := v_created || r.name;
            -- Never start sending on a restored project before its pending jobs were reviewed (runbook §8).
            IF r.name = 'jobs-kick' AND NOT p_activate_kick THEN
                PERFORM cron.alter_job(v_id, active => false);
                v_inactive := v_inactive || r.name;
            END IF;
        ELSE
            IF v_job.schedule IS DISTINCT FROM r.schedule OR v_job.command IS DISTINCT FROM r.command THEN
                PERFORM cron.schedule(r.name, r.schedule, r.command);
                v_updated := v_updated || r.name;
            END IF;
            IF r.name = 'jobs-kick' AND p_activate_kick AND NOT v_job.active THEN
                PERFORM cron.alter_job(v_job.jobid, active => true);
                v_activated := v_activated || r.name;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'expected', to_jsonb(v_expected),
        'created', to_jsonb(v_created),
        'updated', to_jsonb(v_updated),
        'inactive', to_jsonb(v_inactive),
        'activated', to_jsonb(v_activated)
    );
END;
$function$;
SELECT ops.ensure_schedules();

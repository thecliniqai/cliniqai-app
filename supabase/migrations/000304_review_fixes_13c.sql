-- Migration: 000304_review_fixes_13c.sql (provisional number; renumbered above feature/v2's highest at merge)
-- V2-13c 13C-06a: the review fix round (isolated + adversarial reviews of 2026-12-01). Every function below is re-created from its
-- latest definition (000301-000303, or the lane catalogue for invoice_items_sync_invoice) with only the listed change.
--
--  1. (adv H1) Storage prefixes: clinic-records stores `tenants/<tenant>/...` as well as `<tenant>/...`; the export, its size guard,
--     the purge's storage queue, the certificate and tenant_detail now match both.
--  2. (adv H2) The invoice-item re-total trigger is skipped for a DELETE under the retention token (a purge removed a discounted
--     invoice's items and the re-total broke the discount CHECK, aborting the step).
--  3. (adv H3, iso H-2) The purge re-checks each clinic before every step: a clinic that is no longer archived and due (re-purchased
--     after the approval) is dropped from the batch (recorded, audited) and never touched. A running batch may be cancelled.
--  4. (iso H-3, adv Info) A deletion request is cleared when the clinic becomes active or trialing again; the owner may withdraw it
--     during the cooling-off (public.cancel_clinic_deletion).
--  5. (iso H-1, adv M1, M5) Export expiry: billing_internal.export_expire also fails over stale failed/running exports, and the
--     lifecycle job queues the parts for deletion; a new request expires the clinic's earlier ready exports.
--  6. (iso M-1, adv M2) The owner's address leaves purge_batches.dry_run when the clinic is finished or the batch cancelled.
--  7. (iso M-2, L-1, adv L3) The export includes the clinic profile (`tenants` row, purged_at excluded) and drops exactly the listed
--     secret columns (not every column whose name contains "token").
--  8. (iso M-4) A purge batch whose backup failed gets a new request in `prepare`; the queue shows the backup status.
--  9. (adv L1) tenant_lifecycle_system bounds p_now to now() +/- 1 day.
-- 10. Portal idle (adv M3): platform.touch_session records the admin session's last activity; the portal signs out a session idle
--     for 30 minutes server-side (the browser timer is no longer the only control).

-- 1. ----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.tenant_storage(p_tenant uuid)
RETURNS TABLE (objects integer, bytes bigint)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select count(*)::int, coalesce(sum((o.metadata ->> 'size')::bigint), 0)
    from storage.objects o
   where o.bucket_id in ('prescriptions', 'clinic-records', 'tenant-exports') and (o.name like p_tenant::text || '/%' or o.name like 'tenants/' || p_tenant::text || '/%')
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
     WHERE o.bucket_id IN ('prescriptions', 'clinic-records', 'tenant-exports')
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

-- 5. ----------------------------------------------------------------------------------------------------------------
-- 5. Export retirement: status expired and every part queued for deletion (the storage.delete job removes the objects).
CREATE FUNCTION private.export_retire(p_export uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_row public.tenant_exports;
    v_n integer;
BEGIN
    UPDATE public.tenant_exports e SET status = 'expired', completed_at = coalesce(e.completed_at, now())
     WHERE e.id = p_export AND e.status <> 'expired'
    RETURNING e.* INTO v_row;
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    INSERT INTO ops.storage_deletions (bucket, path, tenant_id, reason)
    SELECT 'tenant-exports', o.name, v_row.tenant_id, 'export_expired'
      FROM storage.objects o
     WHERE o.bucket_id = 'tenant-exports' AND o.name LIKE v_row.tenant_id::text || '/' || v_row.id::text || '/%'
    ON CONFLICT (bucket, path) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION private.export_retire(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Ready exports past their 30 days, and failed or abandoned ones older than a day, are retired; answers the parts queued.
CREATE OR REPLACE FUNCTION billing_internal.export_expire(p_now timestamptz)
RETURNS SETOF text
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    FOR v_id IN
        SELECT e.id FROM public.tenant_exports e
         WHERE (e.status = 'ready' AND e.expires_at <= p_now)
            OR (e.status = 'failed' AND e.completed_at <= p_now - interval '1 day')
            OR (e.status IN ('queued', 'running') AND e.created_at <= p_now - interval '3 days')
    LOOP
        PERFORM private.export_retire(v_id);
        RETURN NEXT v_id::text;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.request_tenant_export()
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
     WHERE o.bucket_id <> 'tenant-exports'
       AND (o.name LIKE v_tenant::text || '/%' OR o.name LIKE 'tenants/' || v_tenant::text || '/%');
    v_projected := v_projected + 50 * 1024 * 1024;
    SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) INTO v_used FROM storage.objects o;
    SELECT s.storage_quota_bytes INTO v_quota FROM public.platform_settings s WHERE s.id;
    IF v_used + v_projected > (coalesce(v_quota, 1073741824) * 7) / 10 THEN
        RAISE 'EXPORT_TOO_LARGE' USING ERRCODE = 'P0001';
    END IF;

    -- 13C-06a (adv M5): one bundle per clinic at a time in the shared bucket: earlier ready exports expire now.
    PERFORM private.export_retire(e.id) FROM public.tenant_exports e WHERE e.tenant_id = v_tenant AND e.status = 'ready';
    INSERT INTO public.tenant_exports (tenant_id, requested_by, trigger) VALUES (v_tenant, v_uid, 'owner') RETURNING id INTO v_id;
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.export_requested', 'tenant_export', v_id, '{}'::jsonb);
    PERFORM ops.enqueue_job('tenant.export', NULL, jsonb_build_object('export_id', v_id), 'tenant.export:' || v_id || ':0', now(), 5);
    RETURN v_id;
END;
$$;

-- 7. ----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.export_secret_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  -- Secrets and hashes that never leave the platform; tests/export/tenant-export-db.spec.ts fails on any column whose name looks
  -- like a secret that is neither listed here nor reviewed as data in export_reviewed_columns().
  select array['api_keys.key_hash', 'document_share_tokens.token_hash', 'invitations.token_hash', 'webhook_subscriptions.signing_secret',
               'webhook_subscriptions.previous_signing_secret', 'audit_logs.row_hash', 'tenants.purged_at']::text[]
$$;
REVOKE ALL ON FUNCTION billing_internal.export_secret_columns() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION billing_internal.export_reviewed_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  select array['ai_calls.input_tokens', 'ai_calls.output_tokens', 'invitations.token_version', 'queue_tokens.token_number',
               'webhook_subscriptions.previous_secret_expires_at', 'webhook_subscriptions.secret_last4']::text[]
$$;
REVOKE ALL ON FUNCTION billing_internal.export_reviewed_columns() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION billing_internal.export_columns(p_table text)
RETURNS text[]
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  select coalesce(array_agg(c.column_name::text order by c.ordinal_position), '{}')
    from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = p_table
     and (p_table || '.' || c.column_name) <> all (billing_internal.export_secret_columns())
$$;

CREATE OR REPLACE FUNCTION public.tenant_export_system(p_action text, p_export uuid, p_args jsonb DEFAULT '{}'::jsonb)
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
                         WHERE o.bucket_id <> 'tenant-exports'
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
$$;

CREATE OR REPLACE FUNCTION platform.tenant_detail(p_tenant uuid, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_out jsonb;
    v_sub public.tenant_subscriptions;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    IF p_tenant IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
        RAISE 'TENANT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    SELECT * INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;

    SELECT jsonb_build_object(
        'tenant', (SELECT jsonb_build_object('id', t.id, 'name', t.name, 'created_at', t.created_at)
                     FROM public.tenants t WHERE t.id = p_tenant),
        'subscription', CASE WHEN v_sub.tenant_id IS NULL THEN NULL ELSE jsonb_build_object(
            'status', v_sub.status, 'version', v_sub.version,
            'plan_code', (SELECT p.code FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id WHERE pp.id = v_sub.plan_price_id),
            'charge_amount_paise', (SELECT pp.charge_amount_paise FROM public.plan_prices pp WHERE pp.id = v_sub.plan_price_id),
            'trial_start', v_sub.trial_start, 'trial_end', v_sub.trial_end,
            'current_period_start', v_sub.current_period_start, 'current_period_end', v_sub.current_period_end,
            'access_ends_at', v_sub.access_ends_at, 'cancel_at_period_end', v_sub.cancel_at_period_end,
            'canceled_at', v_sub.canceled_at, 'cancel_source', v_sub.cancel_source,
            'past_due_since', v_sub.past_due_since, 'grace_until', v_sub.grace_until, 'halted_at', v_sub.halted_at,
            'expired_at', v_sub.expired_at, 'archive_at', v_sub.archive_at, 'archived_at', v_sub.archived_at,
            'purge_at', v_sub.purge_at, 'purged_at', v_sub.purged_at, 'comp_until', v_sub.comp_until,
            'provider', v_sub.provider, 'provider_status', v_sub.provider_status,
            'provider_synced_at', v_sub.provider_synced_at,
            'has_provider_subscription', v_sub.provider_subscription_id IS NOT NULL,
            'mandate_method', v_sub.mandate_method, 'mandate_display', v_sub.mandate_display,
            'mandate_authenticated_at', v_sub.mandate_authenticated_at, 'mandate_revoked_at', v_sub.mandate_revoked_at,
            'access_level', billing_internal.tenant_access_level(p_tenant, now())) END,
        'owner', (SELECT jsonb_build_object('name', m.full_name, 'email', u.email::text)
                    FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                   WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active'
                   ORDER BY m.created_at LIMIT 1),
        'members', coalesce((SELECT jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', m.full_name, 'role', m.role,
                                                                 'status', m.status) ORDER BY m.created_at)
                               FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.status <> 'removed'), '[]'::jsonb),
        'counts', jsonb_build_object(
            'members', (SELECT count(*) FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.status = 'active'),
            'patients', (SELECT count(*) FROM public.patients x WHERE x.tenant_id = p_tenant),
            'visits', (SELECT count(*) FROM public.visits x WHERE x.tenant_id = p_tenant),
            'storage_objects', (SELECT count(*) FROM storage.objects o WHERE (o.name LIKE p_tenant::text || '/%' OR o.name LIKE 'tenants/' || p_tenant::text || '/%')),
            'storage_bytes', (SELECT coalesce(sum((o.metadata ->> 'size')::bigint), 0) FROM storage.objects o
                               WHERE (o.name LIKE p_tenant::text || '/%' OR o.name LIKE 'tenants/' || p_tenant::text || '/%'))),
        'events', coalesce((SELECT jsonb_agg(e ORDER BY e.occurred_at DESC) FROM (
            SELECT se.type, se.from_status, se.to_status, se.actor_type, se.reason, se.occurred_at
              FROM public.subscription_events se WHERE se.tenant_id = p_tenant
             ORDER BY se.occurred_at DESC LIMIT 50) e), '[]'::jsonb),
        'payments', coalesce((SELECT jsonb_agg(x ORDER BY x.created_at DESC) FROM (
            SELECT sp.id, sp.amount_paise, sp.status, sp.method, sp.captured_at, sp.refunded_paise, sp.created_at
              FROM public.saas_payments sp WHERE sp.tenant_id = p_tenant ORDER BY sp.created_at DESC LIMIT 50) x), '[]'::jsonb),
        'invoices', coalesce((SELECT jsonb_agg(x ORDER BY x.issued_at DESC) FROM (
            SELECT si.id, si.number, si.doc_type, si.issued_at, si.total_paise
              FROM public.saas_invoices si WHERE si.tenant_id = p_tenant ORDER BY si.issued_at DESC LIMIT 50) x), '[]'::jsonb),
        'overrides', coalesce((SELECT jsonb_agg(jsonb_build_object('key', o.key, 'enabled', o.enabled, 'limit_value', o.limit_value,
                                                                   'expires_at', o.expires_at, 'reason', o.reason) ORDER BY o.key)
                                 FROM public.tenant_entitlement_overrides o WHERE o.tenant_id = p_tenant), '[]'::jsonb),
        'webhook_events', coalesce((SELECT jsonb_agg(x ORDER BY x.received_at DESC) FROM (
            SELECT w.event_type, w.received_at, w.processed_at, w.last_error
              FROM billing_internal.provider_webhook_events w
             WHERE v_sub.provider_subscription_id IS NOT NULL AND w.provider_subscription_id = v_sub.provider_subscription_id
             ORDER BY w.received_at DESC LIMIT 50) x), '[]'::jsonb)
    ) INTO v_out;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'tenant.detail', p_tenant, '{}'::jsonb);
    RETURN v_out;
END;
$$;

-- 2. ----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.invoice_items_sync_invoice()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_keys UUID[][];
    v_tenant UUID;
    v_invoice UUID;
    v_inv RECORD;
    v_subtotal NUMERIC;
    v_total NUMERIC;
    v_paid NUMERIC;
    i INT;
BEGIN
    -- V2-13c 13C-06a (adv H2): a tenant purge (retention token) deletes the items with their invoice; no re-total.
    IF TG_OP = 'DELETE' AND private.retention_active() THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'DELETE' THEN
        v_keys := ARRAY[ARRAY[OLD.tenant_id, OLD.invoice_id]];
    ELSIF TG_OP = 'UPDATE' AND (OLD.tenant_id, OLD.invoice_id) IS DISTINCT FROM (NEW.tenant_id, NEW.invoice_id) THEN
        v_keys := ARRAY[ARRAY[OLD.tenant_id, OLD.invoice_id], ARRAY[NEW.tenant_id, NEW.invoice_id]];
    ELSE
        v_keys := ARRAY[ARRAY[NEW.tenant_id, NEW.invoice_id]];
    END IF;

    FOR i IN 1 .. array_length(v_keys, 1) LOOP
        v_tenant := v_keys[i][1];
        v_invoice := v_keys[i][2];

        SELECT inv.discount, inv.tax, inv.status
          INTO v_inv
          FROM public.invoices inv
         WHERE inv.tenant_id = v_tenant AND inv.id = v_invoice
           FOR UPDATE;
        CONTINUE WHEN NOT FOUND; -- the invoice itself is being deleted (cascade)

        SELECT COALESCE(sum(it.total_price), 0) INTO v_subtotal
          FROM public.invoice_items it
         WHERE it.tenant_id = v_tenant AND it.invoice_id = v_invoice;
        v_total := GREATEST(v_subtotal - v_inv.discount + v_inv.tax, 0);

        SELECT b.net_paid INTO v_paid FROM private.invoice_balance(v_invoice) b;

        -- 05-11d (N-3): a paid invoice whose payments no longer cover its total goes back to `issued`. 10-06 (item 7): a live (issued or paid) bill
        -- whose total is 0 is `paid` (nothing is owed: the receipt's PAID stamp, the sheet and the register badge agree); otherwise `paid` still comes
        -- only from record_payment. Not while private.step_create_invoice inserts the bill's lines (clinicos.invoice_creating): a running total can pass
        -- through 0 (a discount above the first line), and a paid bill refuses its next line; the step applies the rule once, after the last line.
        UPDATE public.invoices inv
           SET subtotal = v_subtotal,
               total_amount = v_total,
               status = CASE
                            WHEN inv.status IN ('issued', 'paid') AND v_total = 0
                                 AND coalesce(current_setting('clinicos.invoice_creating', true), '') <> v_invoice::text THEN 'paid'
                            WHEN inv.status = 'paid' AND NOT (v_paid >= v_total) THEN 'issued'
                            ELSE inv.status
                        END,
               updated_at = now()
         WHERE inv.tenant_id = v_tenant AND inv.id = v_invoice;
    END LOOP;

    RETURN NULL;
END;
$function$;

-- 3. ----------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.ret_tenant_purge(p_mode text, p_now timestamptz, p_batch integer)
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
    -- 13C-06a (adv H3, iso H-2): the clinic must still be archived and due, under its subscription lock; a clinic that came back
    -- (re-purchase, comp) since the approval is dropped from the batch and never touched.
    IF v_tenant IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.tenant_subscriptions s
          LEFT JOIN public.tenant_deletion_requests d ON d.tenant_id = s.tenant_id
         WHERE s.tenant_id = v_tenant AND s.status = 'archived' AND (s.comp_until IS NULL OR s.comp_until <= p_now)
           AND ((d.tenant_id IS NOT NULL AND d.purge_after <= p_now) OR s.purge_at <= p_now)
        FOR UPDATE OF s) THEN
        -- The batch keeps at least one clinic id (CHECK); dropping its last one cancels it instead.
        UPDATE public.purge_batches b
           SET tenants = CASE WHEN cardinality(b.tenants) > 1 THEN array_remove(b.tenants, v_tenant) ELSE b.tenants END,
               status = CASE WHEN cardinality(b.tenants) > 1 THEN b.status ELSE 'cancelled' END,
               cancelled_reason = CASE WHEN cardinality(b.tenants) > 1 THEN b.cancelled_reason ELSE 'every clinic came back' END,
               dry_run = jsonb_set(b.dry_run, '{dropped}', coalesce(b.dry_run -> 'dropped', '[]'::jsonb) || to_jsonb(v_tenant::text))
                         #- ARRAY['tenants', v_tenant::text, 'owner_email']
         WHERE b.id = v_b.id;
        INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
        VALUES (v_b.approved_by, 'sql', 'lifecycle.purge_tenant_dropped', v_tenant, jsonb_build_object('batch_id', v_b.id, 'reason', 'no_longer_due'));
        RETURN private.retention_result(0, 0, 0, true);
    END IF;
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

CREATE OR REPLACE FUNCTION platform.cancel_purge_batch(p_batch uuid, p_reason text, p_actor uuid DEFAULT NULL)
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
    -- 13C-06a (adv H2): a running batch may be stopped too (clinics already purged stay purged; the rest are untouched).
    IF v_b.status NOT IN ('dry_run', 'approved', 'running') THEN
        RAISE 'PURGE_BATCH_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.purge_batches b
       SET status = 'cancelled', cancelled_reason = v_reason,
           dry_run = jsonb_set(b.dry_run, '{tenants}', coalesce((SELECT jsonb_object_agg(k.key, k.value - 'owner_email')
                                                                   FROM jsonb_each(b.dry_run -> 'tenants') k), '{}'::jsonb))
     WHERE b.id = p_batch;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'lifecycle.purge_cancelled', NULL, jsonb_build_object('batch_id', p_batch, 'reason', v_reason));
END;
$$;

-- 4. ----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.clear_deletion_request_on_restore()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.status IN ('trialing', 'active') AND OLD.status IN ('expired', 'archived') THEN
        DELETE FROM public.tenant_deletion_requests d WHERE d.tenant_id = NEW.tenant_id;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.clear_deletion_request_on_restore() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER tenant_subscriptions_clear_deletion_request
    AFTER UPDATE OF status ON public.tenant_subscriptions
    FOR EACH ROW EXECUTE FUNCTION private.clear_deletion_request_on_restore();

CREATE FUNCTION public.cancel_clinic_deletion()
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid := authz.active_tenant_id();
BEGIN
    IF v_uid IS NULL OR v_tenant IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.memberships m
         WHERE m.tenant_id = v_tenant AND m.user_id = v_uid AND m.role = 'owner' AND m.status = 'active') THEN
        RAISE 'OWNER_REQUIRED' USING ERRCODE = '42501';
    END IF;
    -- Only during the cooling-off, and never once the clinic is in a purge batch.
    IF NOT EXISTS (SELECT 1 FROM public.tenant_deletion_requests d WHERE d.tenant_id = v_tenant AND d.purge_after > now())
       OR EXISTS (SELECT 1 FROM public.purge_batches b WHERE v_tenant = ANY (b.tenants) AND b.status IN ('dry_run', 'approved', 'running')) THEN
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    DELETE FROM public.tenant_deletion_requests d WHERE d.tenant_id = v_tenant;
    -- The clinic stays locked (renew to continue); the purge horizon returns to the normal one from the expiry.
    UPDATE public.tenant_subscriptions s
       SET purge_at = coalesce(s.expired_at, now()) + make_interval(days => (SELECT ps.purge_after_days FROM public.platform_settings ps WHERE ps.id)),
           archive_at = coalesce(s.expired_at, now()) + make_interval(days => (SELECT ps.lock_window_days FROM public.platform_settings ps WHERE ps.id)),
           version = s.version + 1, updated_at = now()
     WHERE s.tenant_id = v_tenant AND s.status = 'expired';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (v_tenant, v_uid, 'owner', 'tenant.deletion_withdrawn', 'tenant', v_tenant, '{}'::jsonb);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cancel_clinic_deletion() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_clinic_deletion() TO authenticated;

-- 8, 9. ----------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_lifecycle_system(p_action text, p_now timestamptz, p_limit integer DEFAULT 500, p_ids uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_caller text := coalesce(nullif(current_setting('role', true), 'none'), session_user);
    -- 13C-06a (adv L1): the runner's clock within a day of the database's.
    v_now timestamptz := greatest(least(coalesce(p_now, now()), now() + interval '1 day'), now() - interval '1 day');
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
        -- 13C-06a (iso M-4): an approved or running batch whose latest backup failed asks again.
        INSERT INTO ops.backup_requests (reason, batch_id)
        SELECT 'purge', b.id FROM public.purge_batches b
         WHERE b.status IN ('approved', 'running') AND NOT private.purge_backup_ok(b)
           AND NOT EXISTS (SELECT 1 FROM ops.backup_requests r WHERE r.batch_id = b.id AND r.status = 'pending');
        -- 13C-06a (iso H-1, adv M1): expired, failed and abandoned exports are retired and their parts queued for deletion.
        PERFORM billing_internal.export_expire(v_now);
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

CREATE OR REPLACE FUNCTION platform.lifecycle_queue(p_actor uuid DEFAULT NULL)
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
            'backup_status', (SELECT r.status FROM ops.backup_requests r WHERE r.batch_id = b.id ORDER BY r.requested_at DESC LIMIT 1),
            'dropped', coalesce(b.dry_run -> 'dropped', '[]'::jsonb),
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

-- 10. ---------------------------------------------------------------------------------------------------------------
CREATE TABLE private.platform_session_activity (
    session_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    last_seen timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON private.platform_session_activity FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE private.platform_session_activity IS
    'V2-13c 13C-06a (adv M3): last portal activity per platform-admin session (JWT session_id); written only by platform.touch_session. postgres only.';

-- 'ok' (activity recorded) or 'idle' (the session was last seen more than 30 minutes ago: the portal signs it out). Admins only (any aal:
-- the MFA page touches too); a session id is required.
CREATE FUNCTION platform.touch_session()
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_session uuid := nullif((SELECT auth.jwt()) ->> 'session_id', '')::uuid;
    v_last timestamptz;
BEGIN
    IF v_uid IS NULL OR v_session IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.platform_admins a WHERE a.user_id = v_uid AND a.revoked_at IS NULL) THEN
        RAISE 'PLATFORM_ADMIN_REQUIRED' USING ERRCODE = '42501';
    END IF;
    SELECT x.last_seen INTO v_last FROM private.platform_session_activity x WHERE x.session_id = v_session;
    IF v_last IS NOT NULL AND v_last < now() - interval '30 minutes' THEN
        RETURN 'idle';
    END IF;
    INSERT INTO private.platform_session_activity (session_id, user_id, last_seen) VALUES (v_session, v_uid, now())
    ON CONFLICT (session_id) DO UPDATE SET last_seen = now();
    DELETE FROM private.platform_session_activity x WHERE x.user_id = v_uid AND x.last_seen < now() - interval '1 day';
    RETURN 'ok';
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.touch_session() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.touch_session() TO authenticated;
CREATE FUNCTION public.platform_touch_session() RETURNS text
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$ select platform.touch_session() $$;
REVOKE EXECUTE ON FUNCTION public.platform_touch_session() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_touch_session() TO authenticated;

-- 3b. A batch cancelled after its approval keeps its approver (the CHECK was an equivalence; an implication now).
ALTER TABLE public.purge_batches DROP CONSTRAINT purge_batches_check;
ALTER TABLE public.purge_batches ADD CONSTRAINT purge_batches_approved_has_approver
    CHECK (status NOT IN ('approved', 'running', 'done') OR approved_by IS NOT NULL);

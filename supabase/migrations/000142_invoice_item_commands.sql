-- Migration: 000142_invoice_item_commands.sql
-- V2-10 10-03 (D-4; the 09E hand-off "invoice-item table writes become commands with invoices.row_version", 000126:16; forward-fix F-2).
-- An invoice's lines change only through four commands, each refusing a stale screen and refusing once money was taken:
--
--   public.add_invoice_item(p_tenant_id, p_invoice_id, p_item jsonb, p_client_request_id, p_expected_version DEFAULT NULL)
--   public.update_invoice_item(p_tenant_id, p_invoice_id, p_item_id, p_item jsonb, p_client_request_id, p_expected_version DEFAULT NULL)
--        p_item holds any of description, unit_price, quantity (the line's id, invoice and item_type never change, as the integrity guard has it)
--   public.remove_invoice_item(p_tenant_id, p_invoice_id, p_item_id, p_client_request_id, p_expected_version DEFAULT NULL)
--   public.set_invoice_discount(p_tenant_id, p_invoice_id, p_discount numeric, p_client_request_id, p_expected_version DEFAULT NULL)
--
-- Order inside every command (07-PLAN command pattern, 09E R-19): actor; p_tenant_id the session's active full clinic (else INVOICE_NOT_FOUND, P0002, no
-- oracle); billing:collect there (else FORBIDDEN 42501: doctors and nurses never edit a bill, PO-3); input (the item through private.invoice_items_normalize,
-- the same bounds and reasons as create_invoice); the request-id claim (a replay answers the STORED result whatever the version); then
-- private.invoice_lines_open: the invoice row FOR UPDATE (the lock record_payment takes first, so a payment and a line change run one after the other),
-- ROW_CHANGED (P0001) when p_expected_version is given and differs, INVOICE_LOCKED (P0001) when the invoice is not `issued` or ANY payment exists (D-4:
-- refund or void, then bill again); then the invariants: at most 50 lines and never none (ITEM_COUNT_INVALID), the subtotal below 1e8
-- (INVOICE_TOTAL_INVALID), and F-2: a change that would leave the discount above the subtotal is DISCOUNT_EXCEEDS_SUBTOTAL (P0001) before the 23514
-- CHECK invoices_discount_within_subtotal (000140) could fire; one write; the audit row (invoice.item_add / invoice.item_update / invoice.item_remove /
-- invoice.discount_set, command-only: log_audit no longer accepts the first two, nobody can forge them); private.command_complete (result + versions).
-- Results are scalars only (ids, numbers, amounts, statuses: the 000099 F-5 rule; no description): invoice_id, invoice_number, invoice_status, subtotal,
-- discount, tax, total_amount, paid_total, balance_due, items_count, row_version (the invoice's new version, what the screen sends next), the line's
-- item_id, item_type, unit_price, quantity, total_price (add, update; remove: item_id), replayed, versions (000134).
--
-- Row version: private.invoices_row_version (000123) moves the version only when status, totals, discount or tax change, so a ₹0 line or a description-only
-- edit would not move it and a stale screen could not be told. The commands mark their invoice for this transaction (private.invoice_lines_open sets the
-- transaction-local setting clinicos.invoice_lines_changed to the invoice id) and the trigger, replaced here, also moves the version of that invoice. A
-- client cannot set it (no API path runs set_config) and setting it could only move a version (a refusal), never skip one.
--
-- Direct writes end: REVOKE INSERT, UPDATE, DELETE ON public.invoice_items FROM authenticated (and anon, which never held them); the write policies
-- invoice_items_insert, invoice_items_update (000056) and invoice_items_delete (000052) are dropped. invoice_items_select stays. The definer commands
-- (these four and step_create_invoice) write as the owner; the BEFORE trigger invoice_items_integrity_guard (total_price, keys, the paid/cancelled lock)
-- and the AFTER triggers invoice_items_sync_invoice (totals) and the 000123 statement triggers (one billing signal per transaction) still run on that path.
--
-- Live: every write moves `billing` through the existing statement triggers (invoice_items i/u/d; invoices update of total/status), once per transaction
-- (private.clinic_bump).
-- Per-migration checklist: four public DEFINER commands (search_path '', lock_timeout 2s, EXECUTE authenticated only), two private DEFINER helpers and one
-- trigger function replaced (no API grant), the command-only audit list (+4) and the client audit list (-2) and the metadata keys (+3: item_id, line_total,
-- discount) replaced; three policies dropped; INSERT/UPDATE/DELETE revoked on one table. No column or data change. Not expand-safe for the previous app
-- build's line edits (its direct writes are refused, 42501, until the new build serves): deploy the app with the migration.

-- 1. Row version: a line command moves its invoice's version ------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.invoices_row_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.row_version := 0;
    ELSIF (OLD.status, OLD.total_amount, OLD.subtotal, OLD.discount, OLD.tax) IS DISTINCT FROM (NEW.status, NEW.total_amount, NEW.subtotal, NEW.discount, NEW.tax)
          -- 10-03: a line command of this transaction changed this invoice's lines (a ₹0 line, a description) or set its discount.
          OR current_setting('clinicos.invoice_lines_changed', true) = OLD.id::text THEN
        NEW.row_version := OLD.row_version + 1;
    ELSE
        NEW.row_version := OLD.row_version;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.invoices_row_version() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoices_row_version() IS
    'V2-09e 09E-04 (R-19): BEFORE trigger: invoices.row_version +1 on a listed column only. V2-10 10-03 (000142): also +1 on an update of the invoice a line command of this transaction marked (clinicos.invoice_lines_changed, set by private.invoice_lines_open).';

-- 2. Audit: the line actions are command-only ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.audit_client_actions()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'api_key.create', 'api_key.revoke', 'appointment.create',
        'clinic.profile.update', 'clinic.settings.update', 'consultation.amend', 'consultation.complete_sign',
        'consultation.share_consolidated_whatsapp', 'diagnosis.add', 'diagnosis.remove',
        'diagnosis.update_note', 'invoice.generate_receipt_pdf',
        'invoice.payment_recorded', 'invoice.share_whatsapp',
        'lab_order.create', 'patient.consent.granted', 'patient.consent.withdrawn', 'patient.create',
        'patient.update', 'patient.view', 'patient_document.delete', 'patient_document.generate_share_token',
        'patient_document.share_whatsapp', 'patient_document.upload', 'prescription.create',
        'prescription.generate_pdf',
        'prescription.pdf_integrity_failed',
        'prescription.share_whatsapp', 'prescription.template_save',
        'referral.acknowledge', 'referral.close_loop', 'referral.create', 'referral.share_whatsapp',
        'schedule_block.create', 'schedule_block.delete', 'staff.member.update', 'user.profile.update',
        'vitals.record',
        'webhook.create', 'webhook.delete',
        'dpdp.data_export', 'dpdp.patient_erasure'
    ]::TEXT[];
$$;
REVOKE ALL ON FUNCTION private.audit_client_actions() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.audit_client_actions() IS
    'The actions public.log_audit accepts from a signed-in member (parity: lib/audit/audit.ts AUDIT_ACTIONS without the reserved prefixes, plus the two bound DPDP events; tests/audit/log-audit-allowlist.spec.ts). V2-08 08-06a (S-5): appointment.cancel, appointment.reschedule, queue.transition, visit.status_update and visit.create are no longer accepted; their writers are the commands (private.log_command_audit) and the API-key path (audit_logs insert by the service client). V2-09a 000109: prescription.pdf_integrity_failed (a served sealed Rx PDF whose bytes did not match the stored SHA-256). V2-09b 000112: consultation.draft_save is written by save_consultation_draft only, and follow_up.record is gone with the app-side follow-up writer. V2-09c 000117: prescription.item_add and prescription.item_remove are gone with the app-side Rx writers; prescription.lines_change is written by change_prescription only. V2-10 000142: invoice.item_add and invoice.item_remove are gone with the app-side invoice line writers; the line commands write them (and invoice.item_update, invoice.discount_set) through private.log_command_audit.';

CREATE OR REPLACE FUNCTION private.audit_metadata_keys()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'added', 'allergies_count', 'allergy_overrides', 'amendment_reason', 'conflict_overwrite', 'coded_count', 'consent_type', 'correlation_id', 'diagnoses_added', 'discount', 'dose_form', 'draft_version', 'erased_at',
        'fields_changed',
        'follow_up_date', 'format', 'invoice_id', 'invoice_number', 'is_chronic', 'is_custom', 'is_initial_grant',
        'is_overbooked', 'item_id', 'items_count', 'late_arrival', 'letterhead_mode', 'line_total', 'new_scheduled_at', 'new_status',
        'old_scheduled_at', 'old_status', 'origin_type',
        'patient_consents_history_sharing', 'payment_method', 'priority', 'promoted_from_waitlist_id',
        'promoted_visit_id', 'reason', 'referral_type', 'removed', 'retention_policy', 'revision_number', 'sha256', 'skipped', 'specialty', 'status',
        'storage_path', 'target_date', 'target_tenant_id', 'template_name', 'token_number', 'total_amount', 'updated', 'urgency',
        'version', 'view_context'
    ]::TEXT[];
$$;
REVOKE ALL ON FUNCTION private.audit_metadata_keys() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.audit_metadata_keys() IS
    'The metadata keys an audit row may carry (public.log_audit, private.log_command_audit; parity: lib/audit/audit.ts AUDIT_METADATA_KEYS). V2-10 000142: item_id, line_total, discount (the invoice line commands).';

CREATE OR REPLACE FUNCTION private.log_command_audit(p_tenant uuid, p_action text, p_entity_type text, p_entity_id uuid, p_metadata jsonb)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_role text;
    v_id bigint;
    v_key text;
    v_value jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant IS NULL OR p_tenant IS DISTINCT FROM authz.active_tenant_id() THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant AND m.user_id = v_uid;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = '42501';
    END IF;
    -- Only the actions a command writes (log_audit refuses these): a closed list.
    IF p_action IS NULL OR p_action NOT IN ('visit.complete_and_sign', 'visit.reopen_for_amendment', 'visit.amend_finalized',
                                            'invoice.create', 'queue.check_in',
                                            'visit.consultation_start', 'visit.complete_at_desk',
                                            'visit.reschedule', 'visit.no_show', 'visit.cancel', 'visit.confirm',
                                            'visit.auto_promoted_from_waitlist', 'waitlist.add', 'waitlist.promote',
                                            'visit.create', 'consultation.draft_save', 'prescription.lines_change', 'patient.allergies_record', 'visit.repeat_plan',
                                            'invoice.item_add', 'invoice.item_update', 'invoice.item_remove', 'invoice.discount_set')
       OR p_entity_type IS NULL OR p_entity_type !~ '^[a-z][a-z0-9_]{0,49}$'
       OR (p_metadata IS NOT NULL AND (jsonb_typeof(p_metadata) <> 'object' OR octet_length(p_metadata::text) > 4096)) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Metadata: the same allow-listed keys and bounded scalar values as public.log_audit.
    IF p_metadata IS NOT NULL THEN
        IF (SELECT count(*) FROM jsonb_object_keys(p_metadata)) > 20 THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        FOR v_key, v_value IN SELECT e.key, e.value FROM jsonb_each(p_metadata) e LOOP
            IF NOT (v_key = ANY (private.audit_metadata_keys())) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
            IF jsonb_typeof(v_value) = 'array' THEN
                IF jsonb_array_length(v_value) > 50
                   OR EXISTS (
                       SELECT 1 FROM jsonb_array_elements(v_value) a(el)
                        WHERE jsonb_typeof(a.el) NOT IN ('string', 'number', 'boolean', 'null')
                           OR (jsonb_typeof(a.el) = 'string' AND char_length(a.el #>> '{}') > 500)
                   ) THEN
                    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END IF;
            ELSIF jsonb_typeof(v_value) = 'object'
                  OR (jsonb_typeof(v_value) = 'string' AND char_length(v_value #>> '{}') > 500) THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    END IF;

    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, actor_type, api_key_id, action, entity_type, entity_id, metadata)
    VALUES (p_tenant, v_uid, v_role, 'user', NULL, p_action, p_entity_type, p_entity_id, p_metadata)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION private.log_command_audit(uuid, text, text, uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.log_command_audit(uuid, text, text, uuid, jsonb) IS
    'V2-07 07-04a (F-1), V2-08 08-01b, 08-04a, 08-06a, V2-09b 000112, V2-09c 000117, 000118, 000119, V2-10 000142: writes an audit row as the session user for the actions only a command writes (visit.complete_and_sign, visit.reopen_for_amendment, visit.amend_finalized, invoice.create, queue.check_in, visit.consultation_start, visit.complete_at_desk, visit.reschedule, visit.no_show, visit.cancel, visit.confirm, visit.auto_promoted_from_waitlist, waitlist.add, waitlist.promote, visit.create, consultation.draft_save, prescription.lines_change, patient.allergies_record, visit.repeat_plan, invoice.item_add, invoice.item_update, invoice.item_remove, invoice.discount_set), with log_audit''s metadata rules. The active clinic and a membership are required. No API grant: public.log_audit refuses these actions.';

-- 3. Shared steps -------------------------------------------------------------------------------------------------------------------------------
-- 3a. Lock the invoice, compare the version, refuse a locked bill, mark the invoice for the row-version trigger.
CREATE FUNCTION private.invoice_lines_open(p_tenant_id uuid, p_invoice_id uuid, p_expected_version bigint)
RETURNS public.invoices
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inv public.invoices;
BEGIN
    SELECT i.* INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 09E R-19: after the claim (a replay was answered) and the lock, before any write.
    IF p_expected_version IS NOT NULL AND v_inv.row_version IS DISTINCT FROM p_expected_version THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    -- D-4: lines lock as soon as any money was taken (and on a paid, cancelled, void or draft invoice).
    IF v_inv.status IS DISTINCT FROM 'issued'
       OR EXISTS (SELECT 1 FROM public.payments p WHERE p.tenant_id = p_tenant_id AND p.invoice_id = p_invoice_id) THEN
        RAISE EXCEPTION 'INVOICE_LOCKED' USING ERRCODE = 'P0001';
    END IF;
    PERFORM set_config('clinicos.invoice_lines_changed', p_invoice_id::text, true);
    RETURN v_inv;
END;
$$;
REVOKE ALL ON FUNCTION private.invoice_lines_open(uuid, uuid, bigint) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoice_lines_open(uuid, uuid, bigint) IS
    'V2-10 10-03 (000142): the invoice line commands'' shared step: locks the invoice (FOR UPDATE), INVOICE_NOT_FOUND (P0002) outside p_tenant_id, ROW_CHANGED (P0001) when p_expected_version is given and differs, INVOICE_LOCKED (P0001) when the invoice is not issued or any payment exists (D-4); marks the invoice for this transaction (clinicos.invoice_lines_changed) so its row_version moves. The caller has checked actor, clinic, permission and holds the claim; no API grant.';

-- 3b. The scalar result every line command returns (after its write).
CREATE FUNCTION private.invoice_lines_result(p_tenant_id uuid, p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inv record;
    v_paid numeric;
    v_count integer;
BEGIN
    SELECT i.invoice_number, i.status, i.subtotal, i.discount, i.tax, i.total_amount, i.row_version INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;
    SELECT coalesce(sum(p.amount), 0) INTO v_paid FROM public.payments p WHERE p.tenant_id = p_tenant_id AND p.invoice_id = p_invoice_id;
    SELECT count(*)::integer INTO v_count FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id;
    RETURN jsonb_build_object(
        'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number, 'invoice_status', v_inv.status,
        'subtotal', v_inv.subtotal, 'discount', v_inv.discount, 'tax', v_inv.tax, 'total_amount', v_inv.total_amount,
        'paid_total', v_paid, 'balance_due', greatest(v_inv.total_amount - v_paid, 0), 'items_count', v_count,
        'row_version', v_inv.row_version, 'replayed', false
    );
END;
$$;
REVOKE ALL ON FUNCTION private.invoice_lines_result(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoice_lines_result(uuid, uuid) IS
    'V2-10 10-03 (000142): the invoice''s header after a line command, as scalars (000099 F-5): ids, the number, the status, amounts, the line count and the new row_version. No API grant.';

-- 4. The commands -------------------------------------------------------------------------------------------------------------------------------
-- 4a. add_invoice_item
CREATE FUNCTION public.add_invoice_item(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_item jsonb,
    p_client_request_id uuid,
    p_expected_version bigint DEFAULT NULL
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
    v_item jsonb;
    v_replay jsonb;
    v_inv public.invoices;
    v_count integer;
    v_line numeric;
    v_item_id uuid;
    v_row public.invoice_items;
    v_result jsonb;
BEGIN
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then billing:collect there (PO-3: owner, admin, receptionist).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Input: one item with create_invoice's bounds and reasons.
    IF p_invoice_id IS NULL OR p_item IS NULL OR jsonb_typeof(p_item) <> 'object' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_item := private.invoice_items_normalize(jsonb_build_array(p_item)) -> 0;

    -- 3. Claim; a replay returns the stored result whatever the version.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.add_invoice_item',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'item', v_item)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock, version, lock-after-payment.
    v_inv := private.invoice_lines_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- 5. Invariants: 1-50 lines, subtotal and total below 1e8.
    SELECT count(*)::integer INTO v_count FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id;
    IF v_count >= 50 THEN
        RAISE EXCEPTION 'ITEM_COUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_line := round((v_item ->> 'unit_price')::numeric * (v_item ->> 'quantity')::integer, 2);
    IF v_inv.subtotal + v_line >= 100000000 OR v_inv.subtotal + v_line - v_inv.discount + v_inv.tax > 100000000 THEN
        RAISE EXCEPTION 'INVOICE_TOTAL_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 6. The write (the integrity guard stamps total_price; the sync trigger moves the totals; the statement trigger moves `billing`).
    INSERT INTO public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
    VALUES (p_tenant_id, p_invoice_id, v_item ->> 'item_type', v_item ->> 'description',
            (v_item ->> 'unit_price')::numeric, (v_item ->> 'quantity')::integer, v_line)
    RETURNING * INTO v_row;
    v_item_id := v_row.id;

    v_result := private.invoice_lines_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.item_add', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'item_id', v_item_id,
                                                         'line_total', v_row.total_price, 'total_amount', v_result -> 'total_amount',
                                                         'items_count', v_result -> 'items_count'));
    v_result := v_result || jsonb_build_object('item_id', v_item_id, 'item_type', v_row.item_type, 'unit_price', v_row.unit_price,
                                               'quantity', v_row.quantity, 'total_price', v_row.total_price);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.add_invoice_item(uuid, uuid, jsonb, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.add_invoice_item(uuid, uuid, jsonb, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.add_invoice_item(uuid, uuid, jsonb, uuid, bigint) IS
    $c$V2-10 10-03 (D-4): adds one line to an issued invoice with no payment. billing:collect. Guard block, claim (replay before the version compare), invoice locked FOR UPDATE, ROW_CHANGED on a stale p_expected_version, INVOICE_LOCKED once any payment exists or the invoice is not issued, ITEM_COUNT_INVALID past 50 lines, INVOICE_TOTAL_INVALID past 1e8; the item reasons of invoice_items_normalize. Audit invoice.item_add. Result: the invoice header (invoice_lines_result), the line's item_id, item_type, unit_price, quantity, total_price, versions.$c$;

-- 4b. update_invoice_item
CREATE FUNCTION public.update_invoice_item(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_item_id uuid,
    p_item jsonb,
    p_client_request_id uuid,
    p_expected_version bigint DEFAULT NULL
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
    v_replay jsonb;
    v_inv public.invoices;
    v_old public.invoice_items;
    v_row public.invoice_items;
    v_item jsonb;
    v_line numeric;
    v_subtotal numeric;
    v_fields text[];
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Input: an object of description, unit_price and/or quantity only (the key and item_type never change).
    IF p_invoice_id IS NULL OR p_item_id IS NULL OR p_item IS NULL OR jsonb_typeof(p_item) <> 'object' OR p_item = '{}'::jsonb
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_item) k WHERE k NOT IN ('description', 'unit_price', 'quantity')) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.update_invoice_item',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'item_id', p_item_id, 'item', p_item)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_lines_open(p_tenant_id, p_invoice_id, p_expected_version);

    SELECT it.* INTO v_old
      FROM public.invoice_items it
     WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id AND it.id = p_item_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_ITEM_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- The changed fields over the line as it is, through the same bounds and reasons as a new line.
    v_item := private.invoice_items_normalize(jsonb_build_array(
                  jsonb_build_object('item_type', v_old.item_type, 'description', v_old.description,
                                     'unit_price', v_old.unit_price, 'quantity', v_old.quantity) || p_item)) -> 0;
    v_line := round((v_item ->> 'unit_price')::numeric * (v_item ->> 'quantity')::integer, 2);
    v_subtotal := v_inv.subtotal - v_old.total_price + v_line;
    IF v_subtotal >= 100000000 OR v_subtotal - v_inv.discount + v_inv.tax > 100000000 THEN
        RAISE EXCEPTION 'INVOICE_TOTAL_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- F-2: never below the discount (the 23514 CHECK would refuse it without a reason).
    IF v_inv.discount > v_subtotal THEN
        RAISE EXCEPTION 'DISCOUNT_EXCEEDS_SUBTOTAL' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.invoice_items it
       SET description = v_item ->> 'description',
           unit_price = (v_item ->> 'unit_price')::numeric,
           quantity = (v_item ->> 'quantity')::integer,
           total_price = v_line
     WHERE it.tenant_id = p_tenant_id AND it.id = p_item_id
    RETURNING * INTO v_row;

    v_fields := ARRAY(SELECT f FROM unnest(ARRAY['description', 'unit_price', 'quantity']) f
                       WHERE (f = 'description' AND v_row.description IS DISTINCT FROM v_old.description)
                          OR (f = 'unit_price' AND v_row.unit_price IS DISTINCT FROM v_old.unit_price)
                          OR (f = 'quantity' AND v_row.quantity IS DISTINCT FROM v_old.quantity));
    v_result := private.invoice_lines_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.item_update', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'item_id', p_item_id,
                                                         'line_total', v_row.total_price, 'total_amount', v_result -> 'total_amount',
                                                         'fields_changed', to_jsonb(v_fields)));
    v_result := v_result || jsonb_build_object('item_id', p_item_id, 'item_type', v_row.item_type, 'unit_price', v_row.unit_price,
                                               'quantity', v_row.quantity, 'total_price', v_row.total_price);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.update_invoice_item(uuid, uuid, uuid, jsonb, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.update_invoice_item(uuid, uuid, uuid, jsonb, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.update_invoice_item(uuid, uuid, uuid, jsonb, uuid, bigint) IS
    $c$V2-10 10-03 (D-4, F-2): changes one line's description, unit price and/or quantity (p_item; id, invoice and item_type never change). billing:collect. Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_LOCKED, INVOICE_ITEM_NOT_FOUND (P0002) for a line not on the invoice, the item reasons, INVOICE_TOTAL_INVALID, DISCOUNT_EXCEEDS_SUBTOTAL when the new subtotal would fall below the discount. Audit invoice.item_update (fields_changed). Result as add_invoice_item.$c$;

-- 4c. remove_invoice_item
CREATE FUNCTION public.remove_invoice_item(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_item_id uuid,
    p_client_request_id uuid,
    p_expected_version bigint DEFAULT NULL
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
    v_replay jsonb;
    v_inv public.invoices;
    v_old public.invoice_items;
    v_count integer;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_item_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.remove_invoice_item',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'item_id', p_item_id)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_lines_open(p_tenant_id, p_invoice_id, p_expected_version);

    SELECT it.* INTO v_old
      FROM public.invoice_items it
     WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id AND it.id = p_item_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_ITEM_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- A bill keeps at least one line (create_invoice's 1-50): to drop the whole bill, cancel it (10-04).
    SELECT count(*)::integer INTO v_count FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id;
    IF v_count <= 1 THEN
        RAISE EXCEPTION 'ITEM_COUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- F-2: never below the discount.
    IF v_inv.discount > v_inv.subtotal - v_old.total_price THEN
        RAISE EXCEPTION 'DISCOUNT_EXCEEDS_SUBTOTAL' USING ERRCODE = 'P0001';
    END IF;

    DELETE FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.id = p_item_id;

    v_result := private.invoice_lines_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.item_remove', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'item_id', p_item_id,
                                                         'line_total', v_old.total_price, 'total_amount', v_result -> 'total_amount',
                                                         'items_count', v_result -> 'items_count'));
    v_result := v_result || jsonb_build_object('item_id', p_item_id);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.remove_invoice_item(uuid, uuid, uuid, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.remove_invoice_item(uuid, uuid, uuid, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.remove_invoice_item(uuid, uuid, uuid, uuid, bigint) IS
    $c$V2-10 10-03 (D-4, F-2): removes one line. billing:collect. Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_LOCKED, INVOICE_ITEM_NOT_FOUND (P0002), ITEM_COUNT_INVALID for the last line (cancel the bill instead), DISCOUNT_EXCEEDS_SUBTOTAL when the subtotal would fall below the discount. Audit invoice.item_remove. Result: the invoice header and item_id.$c$;

-- 4d. set_invoice_discount
CREATE FUNCTION public.set_invoice_discount(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_discount numeric,
    p_client_request_id uuid,
    p_expected_version bigint DEFAULT NULL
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
    v_replay jsonb;
    v_inv public.invoices;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_discount IS NULL OR p_discount < 0 OR p_discount <> round(p_discount, 2) OR p_discount >= 100000000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.set_invoice_discount',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'discount', p_discount)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_lines_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- F-2 / the 000140 CHECK: a discount never above the subtotal.
    IF p_discount > v_inv.subtotal THEN
        RAISE EXCEPTION 'DISCOUNT_EXCEEDS_SUBTOTAL' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.invoices i
       SET discount = p_discount,
           total_amount = i.subtotal - p_discount + i.tax,
           updated_at = now()
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_lines_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.discount_set', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'discount', p_discount,
                                                         'total_amount', v_result -> 'total_amount'));
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.set_invoice_discount(uuid, uuid, numeric, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.set_invoice_discount(uuid, uuid, numeric, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.set_invoice_discount(uuid, uuid, numeric, uuid, bigint) IS
    $c$V2-10 10-03 (D-4, F-2): sets an issued, unpaid invoice's discount (rupees, 2 decimals, 0 to below 1e8); the total follows (subtotal - discount + tax). billing:collect. Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_LOCKED, DISCOUNT_EXCEEDS_SUBTOTAL above the subtotal, INPUT_INVALID for a malformed amount. Audit invoice.discount_set. Result: the invoice header.$c$;

-- 5. Direct writes end ----------------------------------------------------------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE ON public.invoice_items FROM anon, authenticated;
DROP POLICY invoice_items_insert ON public.invoice_items;
DROP POLICY invoice_items_update ON public.invoice_items;
DROP POLICY invoice_items_delete ON public.invoice_items;

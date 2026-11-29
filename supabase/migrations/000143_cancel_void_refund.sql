-- Migration: 000143_cancel_void_refund.sql
-- V2-10 10-04 (D-2, D-3, D-5; PO-4; threats T-10-02 money out above money in, T-10-05 lost update, T-10-07 permission drift; forward-fix F-4, F-5).
-- A bill is corrected only by one of three audited commands, each with a reason, each refusing a stale screen:
--
--   public.cancel_invoice(p_tenant_id, p_invoice_id, p_reason, p_client_request_id, p_expected_version DEFAULT NULL)
--        billing:collect. An issued bill with nothing collected net (payments - refunds = 0) becomes `cancelled`; the visit can be billed again
--        (a new number; the cancelled bill keeps its own). Money held: INVOICE_HAS_PAYMENTS (refund or void instead).
--   public.refund_payment(p_tenant_id, p_invoice_id, p_amount, p_method, p_reason, p_client_request_id, p_expected_version DEFAULT NULL)
--        billing:refund (owner, admin; D-5). One row in public.invoice_refunds; refunds never above payments (REFUND_EXCEEDS_PAID, under the
--        invoice lock); a `paid` bill whose balance reappears goes back to `issued` (D-2) and can be collected again up to its balance.
--   public.void_invoice(p_tenant_id, p_invoice_id, p_reason, p_method, p_client_request_id, p_expected_version DEFAULT NULL)
--        billing:refund. Refunds the whole net still held in one row (p_method required when anything is held), then `void`; frees the visit.
--
-- Order inside every command (07-PLAN command pattern, 09E R-19): actor; p_tenant_id the session's active full clinic (else INVOICE_NOT_FOUND, P0002);
-- the permission (else FORBIDDEN 42501); input (reason one of the closed codes, amount and method as record_payment's); the request-id claim (a replay
-- answers the STORED result whatever the version); private.invoice_correction_open: the invoice FOR UPDATE (the lock record_payment takes, so a payment
-- and a correction run one after the other), ROW_CHANGED when p_expected_version is given and differs, INVOICE_NOT_REFUNDABLE when the bill is already
-- cancelled or void; the caps from private.invoice_balance read under that lock; one write; the audit row (invoice.cancel / invoice.refund /
-- invoice.void, command-only); private.command_complete. Reasons are closed codes (billing_error, duplicate, patient_request, service_not_given,
-- other), never free text, so the audit row and the stored result carry no PHI (000099 F-5; the cancel_visit reason-code rule).
-- Results are scalars: invoice_id, invoice_number, invoice_status, total_amount, paid_total (payments), refunded_total, net_paid, balance_due,
-- row_version (the invoice's new version), refund_id and refund_amount (refund; void when money was held), replayed, versions (000134).
--
-- Money: private.invoice_balance(invoice_id) is the ONE expression (D-2: balance = total - payments + refunds; 0 for a cancelled or void bill) used by
-- every read and command: step_record_payment's overpayment cap and status, record_payment's replay, the line steps (000142), the item triggers
-- (000072/000075), sign_and_bill_context (F-5), today_board and the new invoice_sheet read. SECURITY INVOKER (RLS applies to an invoker read's caller;
-- the definer commands read as the owner).
-- Live statuses (F-4): complete_and_bill's ALREADY_BILLED, collect_payment's live-invoice version lookup and today_board's invoice now skip `void` as
-- well as `cancelled`; the item integrity guard locks `void` like `paid`/`cancelled`. consult_screen (000124) reads no invoice and is unchanged.
-- Row version: a refund that leaves the status as it is still moves the invoice's row_version (the step marks the invoice for the 000142 trigger,
-- clinicos.invoice_lines_changed), so a screen that showed the old balance is refused.
-- Webhooks: the webhook event list is closed (features/webhooks/constants.ts ALLOWED_WEBHOOK_EVENTS holds no invoice events), so no outbox event is
-- written here; invoice.cancelled / invoice.refunded / invoice.voided are a V2-12 hand-off (10-NOTES).
-- Permission (D-5): billing:refund joins authz.permission_keys() (owner holds every known key) and the admin's list in authz.role_has_permission,
-- with lib/permissions/matrix.ts in the same commit (tests/permissions/has-permission-parity.spec.ts).
--
-- Per-migration checklist: one new table (invoice_refunds: tenant_id, composite FKs to invoices and payments, RLS on, one SELECT policy mirroring
-- payments_select, SELECT only for authenticated, the billing statement trigger), one UNIQUE (tenant_id, id) on payments (the composite FK's target),
-- three public DEFINER commands and one public INVOKER read (search_path '', EXECUTE authenticated only), three private DEFINER steps (no API grant),
-- one private INVOKER money function (EXECUTE authenticated: the invoker reads call it), the permission functions, the command-only audit list and
-- the metadata keys (+amount, refund_id) replaced, nine existing functions replaced (bodies as before except the lines marked 10-04). No data change.
-- Expand-only.

-- 1. Permission: billing:refund (owner, admin) ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION authz.permission_keys()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'clinic:manage', 'clinic:view',
        'staff:invite', 'staff:view',
        'billing:view', 'billing:collect', 'billing:refund',
        'patients:view', 'patients:edit',
        'appointments:view', 'appointments:edit',
        'prescriptions:view', 'prescriptions:edit',
        'consultations:view', 'consultations:edit',
        'vitals:view', 'vitals:edit',
        'labs:view', 'labs:edit',
        'reports:view',
        'exports:create'
    ]::TEXT[]
$$;

CREATE OR REPLACE FUNCTION authz.role_has_permission(p_role TEXT, p_perm TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT COALESCE(CASE p_role
        WHEN 'owner' THEN p_perm = ANY (authz.permission_keys())
        WHEN 'admin' THEN p_perm = ANY (ARRAY[
            'clinic:manage', 'clinic:view', 'staff:invite', 'staff:view', 'billing:view', 'billing:collect', 'billing:refund',
            'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit', 'reports:view'
        ]::TEXT[])
        WHEN 'doctor' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit',
            'prescriptions:view', 'prescriptions:edit', 'consultations:view', 'consultations:edit', 'vitals:view',
            'vitals:edit', 'labs:view', 'labs:edit'
        ]::TEXT[])
        WHEN 'receptionist' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'billing:view', 'billing:collect', 'patients:view', 'patients:edit',
            'appointments:view', 'appointments:edit'
        ]::TEXT[])
        WHEN 'nurse' THEN p_perm = ANY (ARRAY[
            'clinic:view', 'staff:view', 'patients:view', 'patients:edit', 'appointments:view', 'appointments:edit',
            'consultations:view', 'vitals:view', 'vitals:edit', 'labs:view', 'labs:edit'
        ]::TEXT[])
        ELSE FALSE
    END, FALSE)
$$;
COMMENT ON FUNCTION authz.role_has_permission(TEXT, TEXT) IS
    'The hard-coded role -> permission CASE (C19): lib/permissions/matrix.ts ROLE_PERMISSIONS verbatim (parity: tests/permissions/has-permission-parity.spec.ts). V2-10 000143: billing:refund for owner (every known key) and admin (D-5).';

-- 2. The refunds table ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.payments ADD CONSTRAINT payments_tenant_id_id_key UNIQUE (tenant_id, id);

CREATE TABLE public.invoice_refunds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    invoice_id uuid NOT NULL,
    payment_id uuid NULL,
    amount numeric(10,2) NOT NULL,
    payment_method text NOT NULL,
    reason text NOT NULL,
    kind text NOT NULL,
    recorded_by uuid NOT NULL REFERENCES auth.users(id),
    command_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT invoice_refunds_amount_check CHECK (amount > 0 AND amount < 100000000),
    CONSTRAINT invoice_refunds_payment_method_check CHECK (payment_method IN ('cash', 'upi', 'card')),
    CONSTRAINT invoice_refunds_reason_check CHECK (reason IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other')),
    CONSTRAINT invoice_refunds_kind_check CHECK (kind IN ('refund', 'void')),
    CONSTRAINT invoice_refunds_tenant_command_id UNIQUE (tenant_id, command_id),
    CONSTRAINT invoice_refunds_tenant_invoice_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES public.invoices(tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT invoice_refunds_tenant_payment_fkey FOREIGN KEY (tenant_id, payment_id) REFERENCES public.payments(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_invoice_refunds_tenant_invoice ON public.invoice_refunds (tenant_id, invoice_id);
CREATE INDEX idx_invoice_refunds_tenant_payment ON public.invoice_refunds (tenant_id, payment_id);
CREATE INDEX idx_invoice_refunds_recorded_by ON public.invoice_refunds (recorded_by);
CREATE INDEX idx_invoice_refunds_tenant_recorded ON public.invoice_refunds (tenant_id, recorded_at, id);
COMMENT ON TABLE public.invoice_refunds IS
    'V2-10 10-04 (D-3, X-2): money returned on an invoice, one row per refund (kind refund) or per void (kind void: everything still held). Written only by public.refund_payment and public.void_invoice (no client write grant); Σ amount per invoice never above Σ payments (checked under the invoice lock). payment_id is reserved for a refund tied to one payment (NULL today). reason is a closed code, never free text.';

ALTER TABLE public.invoice_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.invoice_refunds FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.invoice_refunds TO authenticated;
-- As payments_select (000056): billing:view in the clinic, or the doctor of the invoice's visit (so a doctor's own receipt and Sign & Bill read the
-- same net amounts as the desk).
CREATE POLICY invoice_refunds_select ON public.invoice_refunds
  FOR SELECT TO authenticated
  USING (
    tenant_id IN (SELECT authz.tenant_ids_with('billing:view'))
    OR (
      tenant_id IN (SELECT authz.tenant_ids_with('consultations:edit'))
      AND EXISTS (
        SELECT 1 FROM public.invoices i
          JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
         WHERE i.tenant_id = invoice_refunds.tenant_id
           AND i.id = invoice_refunds.invoice_id
           AND v.doctor_id = (SELECT auth.uid())
      )
    )
  );

-- Live: a refund moves `billing` (once per transaction, private.clinic_bump), as payments do (000123).
CREATE FUNCTION private.cv_invoice_refunds()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM private.clinic_bump((SELECT array_agg(DISTINCT c.tenant_id ORDER BY c.tenant_id) FROM changed_rows c), 'billing');
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.cv_invoice_refunds() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER invoice_refunds_clinic_version_insert AFTER INSERT ON public.invoice_refunds
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION private.cv_invoice_refunds();

-- 3. The one money expression --------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.invoice_balance(p_invoice_id uuid)
RETURNS TABLE (total_amount numeric, paid_total numeric, refunded_total numeric, net_paid numeric, balance_due numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT i.total_amount,
           coalesce(p.paid, 0),
           coalesce(r.refunded, 0),
           coalesce(p.paid, 0) - coalesce(r.refunded, 0),
           CASE WHEN i.status IN ('cancelled', 'void') THEN 0
                ELSE greatest(i.total_amount - coalesce(p.paid, 0) + coalesce(r.refunded, 0), 0) END
      FROM public.invoices i
      LEFT JOIN LATERAL (SELECT sum(py.amount) AS paid FROM public.payments py WHERE py.tenant_id = i.tenant_id AND py.invoice_id = i.id) p ON true
      LEFT JOIN LATERAL (SELECT sum(rf.amount) AS refunded FROM public.invoice_refunds rf WHERE rf.tenant_id = i.tenant_id AND rf.invoice_id = i.id) r ON true
     WHERE i.id = p_invoice_id
$$;
REVOKE ALL ON FUNCTION private.invoice_balance(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.invoice_balance(uuid) TO authenticated;
COMMENT ON FUNCTION private.invoice_balance(uuid) IS
    'V2-10 10-04 (D-2): the invoice''s money in one expression: total_amount, paid_total (Σ payments), refunded_total (Σ invoice_refunds), net_paid (paid - refunded) and balance_due (total - payments + refunds, never below 0; 0 for a cancelled or void bill). SECURITY INVOKER: an invoker read''s caller sees only what RLS admits; the definer commands read as the owner. EXECUTE for authenticated (today_board, sign_and_bill_context, invoice_sheet call it); private is not exposed through the Data API.';

-- 4. Audit: the correction actions are command-only ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.audit_metadata_keys()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'added', 'allergies_count', 'allergy_overrides', 'amendment_reason', 'amount', 'conflict_overwrite', 'coded_count', 'consent_type', 'correlation_id', 'diagnoses_added', 'discount', 'dose_form', 'draft_version', 'erased_at',
        'fields_changed',
        'follow_up_date', 'format', 'invoice_id', 'invoice_number', 'is_chronic', 'is_custom', 'is_initial_grant',
        'is_overbooked', 'item_id', 'items_count', 'late_arrival', 'letterhead_mode', 'line_total', 'new_scheduled_at', 'new_status',
        'old_scheduled_at', 'old_status', 'origin_type',
        'patient_consents_history_sharing', 'payment_method', 'priority', 'promoted_from_waitlist_id',
        'promoted_visit_id', 'reason', 'referral_type', 'refund_id', 'removed', 'retention_policy', 'revision_number', 'sha256', 'skipped', 'specialty', 'status',
        'storage_path', 'target_date', 'target_tenant_id', 'template_name', 'token_number', 'total_amount', 'updated', 'urgency',
        'version', 'view_context'
    ]::TEXT[];
$$;
REVOKE ALL ON FUNCTION private.audit_metadata_keys() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.audit_metadata_keys() IS
    'The metadata keys an audit row may carry (public.log_audit, private.log_command_audit; parity: lib/audit/audit.ts AUDIT_METADATA_KEYS). V2-10 000142: item_id, line_total, discount (the invoice line commands). V2-10 000143: amount, refund_id (cancel, refund, void).';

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
                                            'invoice.item_add', 'invoice.item_update', 'invoice.item_remove', 'invoice.discount_set',
                                            'invoice.cancel', 'invoice.refund', 'invoice.void')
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
    'V2-07 07-04a (F-1), V2-08 08-01b, 08-04a, 08-06a, V2-09b 000112, V2-09c 000117, 000118, 000119, V2-10 000142, 000143: writes an audit row as the session user for the actions only a command writes (visit.complete_and_sign, visit.reopen_for_amendment, visit.amend_finalized, invoice.create, queue.check_in, visit.consultation_start, visit.complete_at_desk, visit.reschedule, visit.no_show, visit.cancel, visit.confirm, visit.auto_promoted_from_waitlist, waitlist.add, waitlist.promote, visit.create, consultation.draft_save, prescription.lines_change, patient.allergies_record, visit.repeat_plan, invoice.item_add, invoice.item_update, invoice.item_remove, invoice.discount_set, invoice.cancel, invoice.refund, invoice.void), with log_audit''s metadata rules. The active clinic and a membership are required. No API grant: public.log_audit refuses these actions.';

-- 5. Shared steps ---------------------------------------------------------------------------------------------------------------------------------
-- 5a. Lock the invoice, compare the version, refuse a closed bill, mark the invoice for the row-version trigger (000142).
CREATE FUNCTION private.invoice_correction_open(p_tenant_id uuid, p_invoice_id uuid, p_expected_version bigint)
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
    -- A cancelled or void bill is closed: nothing to cancel, refund or void again.
    IF v_inv.status NOT IN ('draft', 'issued', 'paid') THEN
        RAISE EXCEPTION 'INVOICE_NOT_REFUNDABLE' USING ERRCODE = 'P0001';
    END IF;
    PERFORM set_config('clinicos.invoice_lines_changed', p_invoice_id::text, true);
    RETURN v_inv;
END;
$$;
REVOKE ALL ON FUNCTION private.invoice_correction_open(uuid, uuid, bigint) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoice_correction_open(uuid, uuid, bigint) IS
    'V2-10 10-04 (000143): the correction commands'' shared step: locks the invoice (FOR UPDATE), INVOICE_NOT_FOUND (P0002) outside p_tenant_id, ROW_CHANGED (P0001) on a stale p_expected_version, INVOICE_NOT_REFUNDABLE (P0001) for a cancelled or void bill; marks the invoice for this transaction (clinicos.invoice_lines_changed) so its row_version moves with the write. The caller has checked actor, clinic, permission and holds the claim; no API grant.';

-- 5b. The scalar result every correction command returns (after its write).
CREATE FUNCTION private.invoice_correction_result(p_tenant_id uuid, p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inv record;
    v_bal record;
BEGIN
    SELECT i.invoice_number, i.status, i.row_version INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    RETURN jsonb_build_object(
        'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number, 'invoice_status', v_inv.status,
        'total_amount', v_bal.total_amount, 'paid_total', v_bal.paid_total, 'refunded_total', v_bal.refunded_total,
        'net_paid', v_bal.net_paid, 'balance_due', v_bal.balance_due, 'row_version', v_inv.row_version, 'replayed', false
    );
END;
$$;
REVOKE ALL ON FUNCTION private.invoice_correction_result(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoice_correction_result(uuid, uuid) IS
    'V2-10 10-04 (000143): the invoice after a correction command, as scalars (000099 F-5): ids, the number, the status, the money of private.invoice_balance and the new row_version. No API grant.';

-- 5c. The refund row (refund and void).
CREATE FUNCTION private.step_record_refund(p_tenant_id uuid, p_invoice_id uuid, p_amount numeric, p_method text, p_reason text, p_kind text, p_command_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_id uuid;
BEGIN
    INSERT INTO public.invoice_refunds (tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id)
    VALUES (p_tenant_id, p_invoice_id, p_amount, p_method, p_reason, p_kind, auth.uid(), p_command_id)
    RETURNING id INTO v_id;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION private.step_record_refund(uuid, uuid, numeric, text, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.step_record_refund(uuid, uuid, numeric, text, text, text, uuid) IS
    'V2-10 10-04 (000143): inserts one invoice_refunds row as the session user (recorded_by = auth.uid()). The caller holds the invoice lock and has checked the cap; no API grant.';

-- 6. The commands ----------------------------------------------------------------------------------------------------------------------------------
-- 6a. cancel_invoice
CREATE FUNCTION public.cancel_invoice(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_reason text,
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
    v_bal record;
    v_result jsonb;
BEGIN
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then billing:collect there (D-5: cancelling a bill with nothing collected is a desk action).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim; a replay returns the stored result whatever the version.
    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.cancel_invoice',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'reason', p_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock, version, not closed.
    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- 5. D-3: only a bill with nothing collected net is cancelled; money held is refunded or the bill voided.
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF v_bal.net_paid > 0 THEN
        RAISE EXCEPTION 'INVOICE_HAS_PAYMENTS' USING ERRCODE = 'P0001';
    END IF;

    UPDATE public.invoices i SET status = 'cancelled', updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.cancel', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'reason', p_reason,
                                                         'old_status', v_inv.status, 'new_status', 'cancelled',
                                                         'total_amount', v_inv.total_amount));
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_invoice(uuid, uuid, text, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_invoice(uuid, uuid, text, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.cancel_invoice(uuid, uuid, text, uuid, bigint) IS
    $c$V2-10 10-04 (D-3): cancels an issued bill with nothing collected net (payments - refunds = 0); the visit can be billed again and the cancelled bill keeps its number. billing:collect. p_reason one of billing_error, duplicate, patient_request, service_not_given, other (INPUT_INVALID otherwise). Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a cancelled or void bill, INVOICE_HAS_PAYMENTS when money is held. Audit invoice.cancel (reason code). Result: invoice_correction_result, versions.$c$;

-- 6b. refund_payment
CREATE FUNCTION public.refund_payment(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_amount numeric,
    p_method text,
    p_reason text,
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
    v_bal record;
    v_new_status text;
    v_refund_id uuid;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- D-5: money leaving the clinic is billing:refund (owner, admin); doctors never refund (O12).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:refund') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount >= 100000000 THEN
        RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.refund_payment',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'amount', p_amount,
                                                                                      'method', p_method, 'reason', p_reason)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- T-10-02: money out never above money in, read under the invoice lock (a parallel refund waits for it).
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF p_amount > v_bal.net_paid THEN
        RAISE EXCEPTION 'REFUND_EXCEEDS_PAID' USING ERRCODE = 'P0001';
    END IF;

    v_refund_id := private.step_record_refund(p_tenant_id, p_invoice_id, p_amount, p_method, p_reason, 'refund', p_client_request_id);
    -- D-2: a paid bill whose balance reappears is issued again (and can be collected up to its balance).
    v_new_status := CASE WHEN v_inv.status = 'paid' AND v_bal.net_paid - p_amount < v_inv.total_amount THEN 'issued' ELSE v_inv.status END;
    UPDATE public.invoices i SET status = v_new_status, updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.refund', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'refund_id', v_refund_id, 'amount', p_amount,
                                                         'payment_method', p_method, 'reason', p_reason,
                                                         'old_status', v_inv.status, 'new_status', v_new_status));
    v_result := v_result || jsonb_build_object('refund_id', v_refund_id, 'refund_amount', p_amount);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.refund_payment(uuid, uuid, numeric, text, text, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.refund_payment(uuid, uuid, numeric, text, text, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.refund_payment(uuid, uuid, numeric, text, text, uuid, bigint) IS
    $c$V2-10 10-04 (D-2, D-3, D-5): refunds p_amount (rupees, 2 decimals) of an issued or paid bill by p_method (cash, upi, card) for p_reason (closed code). billing:refund (owner, admin). Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a cancelled or void bill, REFUND_EXCEEDS_PAID when refunds would pass payments (checked under the lock), AMOUNT_INVALID, METHOD_INVALID, INPUT_INVALID. One invoice_refunds row; a paid bill whose balance reappears becomes issued; the invoice's row_version moves. Audit invoice.refund. Result: invoice_correction_result, refund_id, refund_amount, versions.$c$;

-- 6c. void_invoice
CREATE FUNCTION public.void_invoice(
    p_tenant_id uuid,
    p_invoice_id uuid,
    p_reason text,
    p_method text,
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
    v_bal record;
    v_refund_id uuid;
    v_refund numeric := 0;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:refund') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_invoice_id IS NULL OR p_reason IS NULL OR p_reason NOT IN ('billing_error', 'duplicate', 'patient_request', 'service_not_given', 'other') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NOT NULL AND p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.void_invoice',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'reason', p_reason, 'method', p_method)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- D-3: everything still held is refunded in one row (a partly refunded bill refunds only the rest), read under the lock.
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF v_bal.net_paid > 0 THEN
        IF p_method IS NULL THEN
            RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_refund := v_bal.net_paid;
        v_refund_id := private.step_record_refund(p_tenant_id, p_invoice_id, v_refund, p_method, p_reason, 'void', p_client_request_id);
    END IF;

    UPDATE public.invoices i SET status = 'void', updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.void', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'refund_id', v_refund_id, 'amount', v_refund,
                                                         'payment_method', CASE WHEN v_refund_id IS NULL THEN NULL ELSE p_method END, 'reason', p_reason,
                                                         'old_status', v_inv.status, 'new_status', 'void'));
    v_result := v_result || jsonb_build_object('refund_id', v_refund_id, 'refund_amount', v_refund);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
REVOKE ALL ON FUNCTION public.void_invoice(uuid, uuid, text, text, uuid, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.void_invoice(uuid, uuid, text, text, uuid, bigint) TO authenticated;
COMMENT ON FUNCTION public.void_invoice(uuid, uuid, text, text, uuid, bigint) IS
    $c$V2-10 10-04 (D-3, D-5): voids an issued or paid bill: everything still held (net of earlier refunds) is refunded in one invoice_refunds row (kind void) by p_method (required when anything is held: METHOD_INVALID), then the status is void; the visit can be billed again. billing:refund (owner, admin). p_reason closed code. Guard block, claim before the version compare, invoice locked, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a cancelled or void bill. Audit invoice.void. Result: invoice_correction_result, refund_id (null when nothing was held), refund_amount, versions.$c$;

-- 7. The invoice sheet's read ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.invoice_sheet(p_tenant_id uuid, p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_inv record;
    v_bal record;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_invoice_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:view') THEN
        RETURN NULL;
    END IF;
    SELECT i.id, i.visit_id, i.invoice_number, i.status, i.subtotal, i.discount, i.tax, i.row_version, i.created_at INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;

    RETURN jsonb_build_object(
        'invoice', jsonb_build_object(
            'id', v_inv.id, 'visit_id', v_inv.visit_id, 'invoice_number', v_inv.invoice_number, 'status', v_inv.status,
            'subtotal', v_inv.subtotal, 'discount', v_inv.discount, 'tax', v_inv.tax, 'total_amount', v_bal.total_amount,
            'paid_total', v_bal.paid_total, 'refunded_total', v_bal.refunded_total, 'net_paid', v_bal.net_paid, 'balance_due', v_bal.balance_due,
            'row_version', v_inv.row_version, 'created_at', v_inv.created_at),
        'items', coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'id', it.id, 'item_type', it.item_type, 'description', it.description, 'unit_price', it.unit_price,
                     'quantity', it.quantity, 'total_price', it.total_price) ORDER BY it.created_at, it.id)
                   FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id), '[]'::jsonb),
        'payments', coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'id', p.id, 'amount', p.amount, 'payment_method', p.payment_method, 'recorded_at', p.recorded_at) ORDER BY p.recorded_at, p.id)
                   FROM public.payments p WHERE p.tenant_id = p_tenant_id AND p.invoice_id = p_invoice_id), '[]'::jsonb),
        'refunds', coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'id', r.id, 'amount', r.amount, 'payment_method', r.payment_method, 'reason', r.reason, 'kind', r.kind,
                     'recorded_at', r.recorded_at) ORDER BY r.recorded_at, r.id)
                   FROM public.invoice_refunds r WHERE r.tenant_id = p_tenant_id AND r.invoice_id = p_invoice_id), '[]'::jsonb)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.invoice_sheet(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.invoice_sheet(uuid, uuid) TO authenticated;
COMMENT ON FUNCTION public.invoice_sheet(uuid, uuid) IS
    $c$V2-10 10-04: what the invoice sheet reads, in one STABLE INVOKER read: invoice {id, visit_id, invoice_number, status, subtotal, discount, tax, total_amount, paid_total, refunded_total, net_paid, balance_due (private.invoice_balance), row_version, created_at}, items, payments {id, amount, payment_method, recorded_at}, refunds {id, amount, payment_method, reason, kind, recorded_at}. NULL unless a session, p_tenant_id the active full clinic and billing:view there, and the invoice in p_tenant_id. No patient field.$c$;

-- 8. Existing functions, replaced (F-4: `void` is not live; F-5 and D-2: money net of refunds through private.invoice_balance) ---------------------
-- Bodies as pg_get_functiondef printed them after 000142, with only the lines marked 10-04 (or the status predicate) changed; ACLs and comments are kept
-- by CREATE OR REPLACE.

-- private.step_record_payment
CREATE OR REPLACE FUNCTION private.step_record_payment(p_tenant_id uuid, p_invoice_id uuid, p_amount numeric, p_method text, p_reference text, p_notes text, p_command_id uuid, p_system_actor text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_is_system boolean := p_system_actor IS NOT NULL;
    v_invoice RECORD;
    v_paid numeric;
    v_payment_id uuid;
    v_new_status text;
    v_reference text := NULLIF(btrim(p_reference), '');
    v_notes text := NULLIF(btrim(p_notes), '');
    v_metadata jsonb;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount >= 100000000 THEN
        RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF char_length(v_reference) > 100 OR char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The aggregate root, in the given tenant only (a second lock in the same transaction is a no-op).
    SELECT i.id, i.tenant_id, i.total_amount, i.status INTO v_invoice
      FROM public.invoices i
     WHERE i.id = p_invoice_id AND i.tenant_id = p_tenant_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- Invariants.
    IF v_invoice.status NOT IN ('draft', 'issued') THEN
        RAISE EXCEPTION 'INVOICE_NOT_PAYABLE' USING ERRCODE = 'P0001';
    END IF;
    -- 10-04 (D-2, D-3): the cap is the balance net of refunds (private.invoice_balance): a refunded bill can be collected again up to its balance.
    SELECT b.net_paid INTO v_paid FROM private.invoice_balance(v_invoice.id) b;
    IF p_amount > v_invoice.total_amount - v_paid THEN
        RAISE EXCEPTION 'OVERPAYMENT' USING ERRCODE = 'P0001';
    END IF;

    -- Payment. The id is chosen here and marked transaction-locally for the actor guard and the outbox writer.
    v_payment_id := gen_random_uuid();
    PERFORM set_config('clinicos.record_payment_id', v_payment_id::text, true);
    IF v_is_system THEN
        INSERT INTO public.payments
            (id, tenant_id, invoice_id, amount, payment_method, reference_number, notes, recorded_by_system, command_id)
        VALUES
            (v_payment_id, v_invoice.tenant_id, v_invoice.id, p_amount, p_method, v_reference, v_notes, p_system_actor,
             p_command_id);
    ELSE
        INSERT INTO public.payments
            (id, tenant_id, invoice_id, amount, payment_method, reference_number, notes, recorded_by, command_id)
        VALUES
            (v_payment_id, v_invoice.tenant_id, v_invoice.id, p_amount, p_method, v_reference, v_notes, v_uid,
             p_command_id);
    END IF;

    -- Status transition.
    v_paid := v_paid + p_amount;
    v_new_status := CASE WHEN v_paid >= v_invoice.total_amount THEN 'paid' ELSE v_invoice.status END;
    IF v_new_status <> v_invoice.status THEN
        UPDATE public.invoices SET status = v_new_status, updated_at = now() WHERE id = v_invoice.id;
    END IF;

    -- Audit (same transaction): the session's actor on the user path, the system actor on the system path.
    v_metadata := jsonb_build_object(
        'invoice_id', v_invoice.id,
        'payment_method', p_method,
        'old_status', v_invoice.status,
        'new_status', v_new_status
    );
    IF v_is_system THEN
        PERFORM private.log_system_audit(v_invoice.tenant_id, p_system_actor, 'invoice.payment_recorded', 'payment',
                                         v_payment_id, v_metadata);
    ELSE
        PERFORM public.log_audit(v_invoice.tenant_id, 'invoice.payment_recorded', 'payment', v_payment_id, v_metadata);
    END IF;

    -- Outbox (same transaction), then clear the marker.
    PERFORM private.outbox_payment_recorded(v_payment_id);
    PERFORM set_config('clinicos.record_payment_id', '', true);

    RETURN jsonb_build_object(
        'payment_id', v_payment_id,
        'invoice_status', v_new_status,
        'paid_total', v_paid,
        'total_amount', v_invoice.total_amount,
        'balance_due', GREATEST(v_invoice.total_amount - v_paid, 0),
        'replayed', false
    );
END;
$function$
;

-- public.record_payment
CREATE OR REPLACE FUNCTION public.record_payment(p_tenant_id uuid, p_invoice_id uuid, p_amount numeric, p_method text, p_reference text, p_command_id uuid, p_notes text DEFAULT NULL::text, p_system_actor text DEFAULT NULL::text, p_expected_invoice_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_result jsonb;
    v_invoice_version bigint;
    v_uid UUID := auth.uid();
    v_is_system BOOLEAN;
    v_invoice RECORD;
    v_existing RECORD;
    v_paid NUMERIC;
    v_reference TEXT := NULLIF(btrim(p_reference), '');
    v_notes TEXT := NULLIF(btrim(p_notes), '');
BEGIN
    -- 1. Actor. User path: a session (auth.uid()) and no system actor. System path (TARGET §7.1): the service role,
    --    no session, and a system actor from the closed set.
    IF v_uid IS NOT NULL AND p_system_actor IS NULL THEN
        v_is_system := false;
    ELSIF v_uid IS NULL
        AND current_setting('role', true) = 'service_role'
        AND p_system_actor IN ('system:payment_webhook') THEN
        v_is_system := true;
    ELSE
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 2. Input.
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount >= 100000000 THEN
        RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF char_length(v_reference) > 100 OR char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. User path: the tenant is the session's ACTIVE clinic, and the caller collects there (billing:collect, PO-3).
    --    Another clinic reads as not found.
    IF NOT v_is_system THEN
        IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
            RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
        IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
            RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
        END IF;
    END IF;

    -- 4. Lock the aggregate root, in the given tenant only.
    SELECT i.id, i.tenant_id, i.total_amount, i.status, i.row_version
    INTO v_invoice
    FROM public.invoices i
    WHERE i.id = p_invoice_id
      AND i.tenant_id = p_tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVOICE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- 5. Idempotent replay of this actor's own command only (H-PAY). Command ids are written by this function alone
    --    (payments_actor_guard), and a row of another actor with the same command id is a mismatch, never a replay.
    IF p_command_id IS NOT NULL THEN
        SELECT p.id, p.invoice_id, p.amount, p.payment_method, p.recorded_by, p.recorded_by_system
        INTO v_existing
        FROM public.payments p
        WHERE p.tenant_id = v_invoice.tenant_id
          AND p.command_id = p_command_id;

        IF FOUND THEN
            IF v_existing.invoice_id <> v_invoice.id
                OR v_existing.amount <> p_amount
                OR v_existing.payment_method <> p_method
                OR v_existing.recorded_by IS DISTINCT FROM (CASE WHEN v_is_system THEN NULL ELSE v_uid END)
                OR v_existing.recorded_by_system IS DISTINCT FROM (CASE WHEN v_is_system THEN p_system_actor ELSE NULL END) THEN
                RAISE EXCEPTION 'IDEMPOTENCY_MISMATCH' USING ERRCODE = 'P0001';
            END IF;

            -- 10-04: net of refunds (private.invoice_balance, the one money expression).
            SELECT b.net_paid INTO v_paid FROM private.invoice_balance(v_invoice.id) b;

            RETURN jsonb_build_object(
                'payment_id', v_existing.id,
                'invoice_status', v_invoice.status,
                'paid_total', v_paid,
                'total_amount', v_invoice.total_amount,
                'balance_due', GREATEST(v_invoice.total_amount - v_paid, 0),
                'invoice_version', v_invoice.row_version,
                'replayed', true
            );
        END IF;
    END IF;

    -- 6.-10. Invariants, payment, status transition, audit, outbox: the shared step (V2-07 07-02, R-7).
    -- 5a. Stale-write refusal (09E-07, R-19): the invoice is locked (4) and a replay was answered (5); a version that differs now means the invoice
    --     (status, total, subtotal, discount or tax) moved since the screen read it. Nothing is written.
    IF p_expected_invoice_version IS NOT NULL AND v_invoice.row_version IS DISTINCT FROM p_expected_invoice_version THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;

    v_result := private.step_record_payment(v_invoice.tenant_id, v_invoice.id, p_amount, p_method, v_reference, v_notes,
                                       p_command_id, CASE WHEN v_is_system THEN p_system_actor ELSE NULL END);
    SELECT i.row_version INTO v_invoice_version FROM public.invoices i WHERE i.id = v_invoice.id AND i.tenant_id = v_invoice.tenant_id;
    RETURN v_result || jsonb_build_object('invoice_version', v_invoice_version);
END;
$function$
;

-- public.collect_payment
CREATE OR REPLACE FUNCTION public.collect_payment(p_tenant_id uuid, p_visit_id uuid, p_items jsonb, p_amount numeric, p_method text, p_reference text, p_notes text, p_client_request_id uuid, p_discount numeric DEFAULT 0, p_tax numeric DEFAULT 0, p_expected_invoice_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_invoice_version bigint;
    v_uid uuid := auth.uid();
    v_reference text := NULLIF(btrim(p_reference), '');
    v_notes text := NULLIF(btrim(p_notes), '');
    v_replay jsonb;
    v_visit_ok boolean;
    v_inv jsonb;
    v_pay jsonb;
    v_result jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then billing:collect there (PO-3: owner, admin, receptionist).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Input (the payment rules of record_payment; the item list is validated when an invoice is created).
    IF p_visit_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) OR p_amount >= 100000000 THEN
        RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF char_length(v_reference) > 100 OR char_length(v_notes) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.collect_payment',
        private.command_request_hash(jsonb_build_object('visit', p_visit_id, 'items', p_items, 'amount', p_amount, 'method', p_method,
                               'reference', v_reference, 'notes', v_notes,
                               'discount', COALESCE(p_discount, 0), 'tax', COALESCE(p_tax, 0)))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Get or create the visit's invoice (locks the visit), then pay it in the same transaction.
    SELECT true INTO v_visit_ok
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 4a. Stale-write refusal (09E-07, R-19): the visit's live invoice (locked here, as the step locks it) is compared before anything is
    --     written; a version given when the visit has no live invoice is refused too (the screen saw one that is gone). A replay was answered above.
    IF p_expected_invoice_version IS NOT NULL THEN
        SELECT i.row_version INTO v_invoice_version
          FROM public.invoices i
         WHERE i.tenant_id = p_tenant_id AND i.visit_id = p_visit_id AND i.status NOT IN ('cancelled', 'void')
           FOR UPDATE;
        IF NOT FOUND OR v_invoice_version IS DISTINCT FROM p_expected_invoice_version THEN
            RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    v_inv := private.step_create_invoice(p_tenant_id, p_visit_id, p_items, p_discount, p_tax);
    v_pay := private.step_record_payment(p_tenant_id, (v_inv ->> 'invoice_id')::uuid, p_amount, p_method, v_reference,
                                         v_notes, p_client_request_id, NULL);

    SELECT i.row_version INTO v_invoice_version FROM public.invoices i WHERE i.id = (v_inv ->> 'invoice_id')::uuid AND i.tenant_id = p_tenant_id;
    v_result := (v_pay - 'replayed') || jsonb_build_object(
        'invoice_version', v_invoice_version,
        'invoice_id', v_inv -> 'invoice_id',
        'invoice_number', v_inv -> 'invoice_number',
        'invoice_created', NOT (v_inv ->> 'existing')::boolean,
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$
;

-- public.complete_and_bill
CREATE OR REPLACE FUNCTION public.complete_and_bill(p_tenant_id uuid, p_visit_id uuid, p_items jsonb, p_discount numeric, p_tax numeric, p_payment jsonb, p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_row_version bigint;
    v_invoice_version bigint;
    v_uid uuid := auth.uid();
    v_pay jsonb := CASE WHEN p_payment IS NULL OR jsonb_typeof(p_payment) = 'null' THEN NULL ELSE p_payment END;
    v_method text;
    v_reference text;
    v_amount numeric;
    v_replay jsonb;
    v_visit record;
    v_resumed boolean := false;
    v_sign jsonb;
    v_inv jsonb;
    v_payment jsonb;
    v_key text;
    v_result jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then consultations:edit there; collecting needs billing:collect too (PO-3), refused before anything
    --    is signed.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'consultations:edit')
       OR (v_pay IS NOT NULL AND NOT public.has_permission(p_tenant_id, 'billing:collect')) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_visit_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- Payment input: {method, reference?, amount?}; the amount defaults to the invoice total.
    IF v_pay IS NOT NULL THEN
        IF jsonb_typeof(v_pay) <> 'object' THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        FOR v_key IN SELECT k FROM jsonb_object_keys(v_pay) k LOOP
            IF v_key NOT IN ('method', 'reference', 'amount') THEN
                RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
        IF jsonb_typeof(v_pay -> 'method') IS DISTINCT FROM 'string' OR (v_pay ->> 'method') NOT IN ('cash', 'upi', 'card') THEN
            RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_method := v_pay ->> 'method';
        IF v_pay ? 'reference' AND jsonb_typeof(v_pay -> 'reference') NOT IN ('string', 'null') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_reference := NULLIF(btrim(v_pay ->> 'reference'), '');
        IF char_length(v_reference) > 100 THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        IF v_pay ? 'amount' AND jsonb_typeof(v_pay -> 'amount') NOT IN ('number', 'null') THEN
            RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        v_amount := (v_pay ->> 'amount')::numeric;
        IF v_amount IS NOT NULL AND (v_amount <= 0 OR v_amount <> round(v_amount, 2) OR v_amount >= 100000000) THEN
            RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.complete_and_bill',
        private.command_request_hash(jsonb_build_object('visit', p_visit_id, 'items', p_items, 'discount', COALESCE(p_discount, 0),
                               'tax', COALESCE(p_tax, 0), 'method', v_method, 'reference', v_reference,
                               'amount', v_amount, 'collect', v_pay IS NOT NULL))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock the visit (the aggregate root); the invoice needs a collector or the visit's own doctor, as create_invoice.
    SELECT v.status, v.signed_at, v.signed_by, v.doctor_id, v.row_version INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT (public.has_permission(p_tenant_id, 'billing:collect') OR v_visit.doctor_id IS NOT DISTINCT FROM v_uid) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_expected_version IS NOT NULL AND v_visit.row_version IS DISTINCT FROM p_expected_version THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;

    -- 5. Sign off. A visit this user already signed whose billing never happened resumes at billing (IR2-L1: it is not
    --    re-signed, P1-23); one that is already billed is refused; anything else signed is ALREADY_SIGNED (in the step).
    IF v_visit.status = 'completed' AND v_visit.signed_at IS NOT NULL AND v_visit.signed_by IS NOT DISTINCT FROM v_uid THEN
        IF EXISTS (SELECT 1 FROM public.invoices i
                    WHERE i.tenant_id = p_tenant_id AND i.visit_id = p_visit_id AND i.status NOT IN ('cancelled', 'void')) THEN
            RAISE EXCEPTION 'ALREADY_BILLED' USING ERRCODE = 'P0001';
        END IF;
        v_resumed := true;
        v_sign := jsonb_build_object('visit_id', p_visit_id, 'signed_at', v_visit.signed_at, 'sealed_prescriptions', 0);
    ELSE
        v_sign := private.step_sign_consultation(p_tenant_id, p_visit_id);
    END IF;

    -- 6. Invoice, then the payment: an invoice that already existed (an invoice made at the desk before the sign-off)
    --    is returned and nothing is paid (AR3-N2: "already billed", never "payment pending").
    v_inv := private.step_create_invoice(p_tenant_id, p_visit_id, p_items, p_discount, p_tax);
    IF v_pay IS NOT NULL AND NOT (v_inv ->> 'existing')::boolean AND (v_inv ->> 'total_amount')::numeric > 0 THEN
        v_payment := private.step_record_payment(p_tenant_id, (v_inv ->> 'invoice_id')::uuid,
                                                 coalesce(v_amount, (v_inv ->> 'total_amount')::numeric),
                                                 v_method, v_reference, NULL, p_client_request_id, NULL);
    END IF;

    SELECT v.row_version INTO v_row_version FROM public.visits v WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    SELECT i.row_version INTO v_invoice_version FROM public.invoices i WHERE i.id = (v_inv ->> 'invoice_id')::uuid AND i.tenant_id = p_tenant_id;
    v_result := jsonb_build_object(
        'visit_id', p_visit_id,
        'row_version', v_row_version,
        'invoice_version', v_invoice_version,
        'signed_at', v_sign -> 'signed_at',
        'sealed_prescriptions', v_sign -> 'sealed_prescriptions',
        'resumed', v_resumed,
        'invoice_id', v_inv -> 'invoice_id',
        'invoice_number', v_inv -> 'invoice_number',
        'total_amount', v_inv -> 'total_amount',
        'already_billed', (v_inv ->> 'existing')::boolean,
        'payment_recorded', v_payment IS NOT NULL,
        'payment_id', v_payment -> 'payment_id',
        'invoice_status', coalesce(v_payment ->> 'invoice_status', v_inv ->> 'status'),
        'paid_total', coalesce((v_payment ->> 'paid_total')::numeric, 0),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$
;

-- public.today_board
CREATE OR REPLACE FUNCTION public.today_board(p_tenant_id uuid, p_mode text, p_doctor_id uuid DEFAULT NULL::uuid, p_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_tz text;
    v_zone text;
    v_day date;
    v_start timestamptz;
    v_end timestamptz;
    v_doctor uuid;
    v_allergies boolean;
    v_vitals boolean;
    v_billing boolean;
    v_follow boolean;
    v_versions jsonb;
    v_doctors jsonb;
    v_visits jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_mode IS NULL OR p_mode NOT IN ('front', 'triage', 'doctor') THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:view') THEN
        RETURN NULL;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The database's own resolution of the stored zone (case-insensitive IANA name, else Asia/Kolkata), as tenant_local_date reads it.
    SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_day := coalesce(p_date, (now() AT TIME ZONE v_zone)::date);
    v_start := v_day::timestamp AT TIME ZONE v_zone;
    v_end := (v_day + 1)::timestamp AT TIME ZONE v_zone;

    v_doctor := CASE WHEN p_doctor_id IS NOT NULL THEN p_doctor_id WHEN p_mode = 'doctor' THEN v_uid END;
    v_allergies := public.has_permission(p_tenant_id, 'vitals:view') OR public.has_permission(p_tenant_id, 'consultations:view');
    v_vitals := public.has_permission(p_tenant_id, 'consultations:view');
    v_billing := public.has_permission(p_tenant_id, 'billing:view');
    v_follow := public.has_permission(p_tenant_id, 'appointments:edit');

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    SELECT coalesce(jsonb_agg(jsonb_build_object('id', d.user_id, 'full_name', d.full_name) ORDER BY d.created_at, d.id), '[]'::jsonb)
      INTO v_doctors
      FROM public.memberships d
     WHERE d.tenant_id = p_tenant_id
       AND (d.role = 'doctor' OR (d.role = 'owner' AND coalesce((SELECT t.owner_is_practicing_doctor FROM public.tenants t WHERE t.id = p_tenant_id), true)));

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', v.id,
               'patient_id', v.patient_id,
               'doctor_id', v.doctor_id,
               'origin_type', v.origin_type,
               'status', v.status,
               'scheduled_at', v.scheduled_at,
               'is_overbooked', v.is_overbooked,
               'signed_at', v.signed_at,
               'row_version', v.row_version,
               'patient', CASE WHEN p.id IS NULL THEN NULL ELSE jsonb_build_object(
                   'full_name', p.full_name, 'phone', p.phone, 'sex', p.sex, 'age', p.age, 'date_of_birth', p.date_of_birth) END,
               'has_allergy', CASE WHEN v_allergies THEN coalesce(cardinality(p.allergies), 0) > 0 END,
               'token', CASE WHEN q.id IS NULL THEN NULL ELSE jsonb_build_object(
                   'token_number', q.token_number, 'priority', q.priority, 'created_at', q.created_at) END,
               'vitals', CASE WHEN v_vitals THEN n.vitals END,
               'invoice', CASE WHEN v_billing AND v.status = 'completed' AND i.id IS NOT NULL THEN jsonb_build_object(
                   'id', i.id, 'total_amount', i.total_amount, 'paid', coalesce(pay.paid, 0), 'row_version', i.row_version) END,
               'follow_up', CASE WHEN v_follow AND v.status = 'completed' AND f.id IS NOT NULL THEN jsonb_build_object(
                   'date', f.follow_up_date,
                   'booked', EXISTS (
                       SELECT 1 FROM public.visits fv
                        WHERE fv.tenant_id = p_tenant_id AND fv.patient_id = v.patient_id AND fv.doctor_id = v.doctor_id
                          AND fv.status IN ('booked', 'confirmed')
                          AND fv.scheduled_at >= v_start - interval '3 days'
                          AND (fv.scheduled_at AT TIME ZONE v_zone)::date >= f.follow_up_date - 3)) END
           ) ORDER BY coalesce(v.scheduled_at, v.created_at), v.id), '[]'::jsonb)
      INTO v_visits
      FROM public.visits v
      LEFT JOIN public.patients p ON p.id = v.patient_id AND p.tenant_id = p_tenant_id
      LEFT JOIN LATERAL (SELECT q0.id, q0.token_number, q0.priority, q0.created_at FROM public.queue_tokens q0
                          WHERE q0.visit_id = v.id AND q0.tenant_id = p_tenant_id ORDER BY q0.created_at, q0.id LIMIT 1) q ON true
      LEFT JOIN public.clinical_notes n ON v_vitals AND n.visit_id = v.id AND n.tenant_id = p_tenant_id
      LEFT JOIN LATERAL (SELECT i0.id, i0.total_amount, i0.row_version FROM public.invoices i0
                          WHERE v_billing AND v.status = 'completed' AND i0.visit_id = v.id AND i0.tenant_id = p_tenant_id AND i0.status NOT IN ('cancelled', 'void')
                          ORDER BY i0.created_at DESC, i0.id LIMIT 1) i ON true
      LEFT JOIN LATERAL (SELECT b.net_paid AS paid FROM private.invoice_balance(i.id) b WHERE i.id IS NOT NULL) pay ON true
      LEFT JOIN LATERAL (SELECT f0.id, f0.follow_up_date FROM public.follow_ups f0
                          WHERE v_follow AND v.status = 'completed' AND f0.visit_id = v.id AND f0.tenant_id = p_tenant_id
                          ORDER BY f0.created_at DESC, f0.id LIMIT 1) f ON true
     WHERE v.tenant_id = p_tenant_id
       AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
       AND ((v.scheduled_at >= v_start AND v.scheduled_at < v_end)
            OR (v.scheduled_at IS NULL AND v.created_at >= v_start AND v.created_at < v_end));

    RETURN jsonb_build_object('time_zone', v_tz, 'versions', v_versions, 'doctors', v_doctors, 'visits', v_visits);
END;
$function$
;

-- public.sign_and_bill_context
CREATE OR REPLACE FUNCTION public.sign_and_bill_context(p_tenant_id uuid, p_visit_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_visit record;
    v_tenant record;
    v_invoice jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_visit_id IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT (public.has_permission(p_tenant_id, 'billing:collect') OR public.has_permission(p_tenant_id, 'consultations:edit')) THEN
        RETURN NULL;
    END IF;

    SELECT v.id, v.row_version, v.status, v.doctor_id INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- Without billing:collect only the visit's own doctor may bill it (consultations:edit alone is not enough for another doctor's visit).
    IF NOT public.has_permission(p_tenant_id, 'billing:collect') AND v_visit.doctor_id IS DISTINCT FROM v_uid THEN
        RETURN NULL;
    END IF;

    SELECT t.default_consultation_fee, t.default_followup_fee, t.accepted_payment_methods INTO v_tenant
      FROM public.tenants t
     WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT jsonb_build_object(
               'id', i.id,
               'row_version', i.row_version,
               'total', i.total_amount,
               'paid', coalesce((SELECT b.net_paid FROM private.invoice_balance(i.id) b), 0)
           )
      INTO v_invoice
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.visit_id = p_visit_id AND i.status NOT IN ('cancelled', 'void')
     ORDER BY i.created_at DESC
     LIMIT 1;

    RETURN jsonb_build_object(
        'fee', jsonb_build_object('consultation', v_tenant.default_consultation_fee, 'followup', v_tenant.default_followup_fee),
        'methods', to_jsonb(coalesce(v_tenant.accepted_payment_methods, ARRAY[]::text[])),
        'visit', jsonb_build_object('id', v_visit.id, 'row_version', v_visit.row_version, 'status', v_visit.status),
        'invoice', v_invoice
    );
END;
$function$
;

-- private.invoice_lines_result
CREATE OR REPLACE FUNCTION private.invoice_lines_result(p_tenant_id uuid, p_invoice_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_inv record;
    v_paid numeric;
    v_count integer;
BEGIN
    SELECT i.invoice_number, i.status, i.subtotal, i.discount, i.tax, i.total_amount, i.row_version INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;
    SELECT b.net_paid INTO v_paid FROM private.invoice_balance(p_invoice_id) b;
    SELECT count(*)::integer INTO v_count FROM public.invoice_items it WHERE it.tenant_id = p_tenant_id AND it.invoice_id = p_invoice_id;
    RETURN jsonb_build_object(
        'invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number, 'invoice_status', v_inv.status,
        'subtotal', v_inv.subtotal, 'discount', v_inv.discount, 'tax', v_inv.tax, 'total_amount', v_inv.total_amount,
        'paid_total', v_paid, 'balance_due', greatest(v_inv.total_amount - v_paid, 0), 'items_count', v_count,
        'row_version', v_inv.row_version, 'replayed', false
    );
END;
$function$
;

-- private.invoice_items_sync_invoice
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

        -- 05-11d (N-3): `paid` comes only from record_payment. A paid invoice whose payments no longer cover its total
        -- goes back to `issued`; nothing here moves an invoice to `paid`.
        UPDATE public.invoices inv
           SET subtotal = v_subtotal,
               total_amount = v_total,
               status = CASE
                            WHEN inv.status = 'paid' AND NOT (v_total > 0 AND v_paid >= v_total) THEN 'issued'
                            ELSE inv.status
                        END,
               updated_at = now()
         WHERE inv.tenant_id = v_tenant AND inv.id = v_invoice;
    END LOOP;

    RETURN NULL;
END;
$function$
;

-- private.invoice_items_integrity_guard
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
$function$
;

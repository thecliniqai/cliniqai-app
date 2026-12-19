-- Migration: 000210_clq28_doctor_bill_items.sql
-- CLQ-28 (PO decision 2026-12-19): the doctor can add bill items (procedure, medicine, other: description, unit price, quantity) on the finish-visit
-- (Sign & Bill) screen. A clinic setting controls it, ON by default for every clinic (existing and new); whoever edits the clinic's billing settings
-- today (clinic:manage: owner, admin) can turn it off. Off = today's behaviour: the modal offers no items and reception adds them on the invoice.
--
-- 1. public.tenants.doctor_bill_items_enabled boolean NOT NULL DEFAULT true (expand only; the default fills every existing row). Column UPDATE grant to
--    authenticated, as the other settings columns (000204 ADV-02); the tenants_update policy (000057) keeps the write to clinic:manage.
-- 2. private.doctor_bill_items_check(tenant, items): the server rule. A caller with billing:collect is never limited (reception, the owner of a solo
--    clinic). Anyone else, while the clinic's setting is off, may send only the one consultation fee line (exactly one item, item_type consultation,
--    quantity 1, description 'OPD Consultation Fee' as the service builds it, after private.invoice_items_normalize); anything more raises
--    DOCTOR_BILL_ITEMS_OFF (P0001). The setting is read from the row of p_tenant_id, which every caller has already checked is the session's active
--    clinic; a missing row reads as off.
-- 3. public.complete_and_bill (000143 body) and public.create_invoice (000099 body; the visit's own doctor may call it directly) call the check after the
--    permission checks on the locked visit, before the sign-off and the invoice (the exception rolls back the claim too: nothing is written). Only the
--    marked lines change; CREATE OR REPLACE keeps owner, ACL and comments. Item limits, discount <= subtotal, idempotency, the expected_version check
--    and the money columns are unchanged.
-- 4. public.sign_and_bill_context (000143 body, the latest: invoice.paid is net of refunds) also answers bill_items: the clinic's setting, so the modal
--    shows "+ Add item" only when it is on.
-- Per-migration checklist: one new column with a default, one new column grant, one new private function (INVOKER, search_path '', EXECUTE revoked
-- from PUBLIC, anon, authenticated, service_role: only the definer commands call it), three replaced functions with unchanged signatures, SECURITY
-- settings and grants. No policy change. Tests: tests/billing/doctor-bill-items.spec.ts, supabase/tests/database/sign_and_bill_context.test.sql.

-- 1. The setting ------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenants ADD COLUMN doctor_bill_items_enabled boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.tenants.doctor_bill_items_enabled IS
    'CLQ-28 (000210): true (the default) lets a doctor without billing:collect add bill items on Sign & Bill (complete_and_bill) and on their own visit''s invoice (create_invoice); false limits them to the consultation fee line. Set by clinic:manage.';
GRANT UPDATE (doctor_bill_items_enabled) ON public.tenants TO authenticated;

-- 2. The rule -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.doctor_bill_items_check(p_tenant_id uuid, p_items jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_items jsonb;
BEGIN
    IF public.has_permission(p_tenant_id, 'billing:collect') THEN
        RETURN;
    END IF;
    IF coalesce((SELECT t.doctor_bill_items_enabled FROM public.tenants t WHERE t.id = p_tenant_id), false) THEN
        RETURN;
    END IF;
    -- Same bounds and reasons as the invoice step (a malformed list is refused for what it is, not as an extra item).
    v_items := private.invoice_items_normalize(p_items);
    IF jsonb_array_length(v_items) <> 1
       OR v_items -> 0 ->> 'item_type' <> 'consultation'
       OR (v_items -> 0 ->> 'quantity')::integer <> 1
       -- The one line is the fee line the service builds (a free description would carry any charge under the consultation type).
       OR v_items -> 0 ->> 'description' <> 'OPD Consultation Fee' THEN
        RAISE EXCEPTION 'DOCTOR_BILL_ITEMS_OFF' USING ERRCODE = 'P0001';
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.doctor_bill_items_check(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.doctor_bill_items_check(uuid, jsonb) IS
    'CLQ-28 (000210): raises DOCTOR_BILL_ITEMS_OFF (P0001) when the caller lacks billing:collect, the clinic''s tenants.doctor_bill_items_enabled is false (or the row is missing), and p_items is more than the one consultation fee line (quantity 1, description ''OPD Consultation Fee''). Called by complete_and_bill and create_invoice after their permission checks; the caller has checked that p_tenant_id is the session''s active clinic. No API grant.';

-- 3a. public.complete_and_bill (000143 body; 000210 adds the check) ------------------------------------------------------------------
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
    -- 000210 (CLQ-28): a caller without billing:collect adds bill items only when the clinic allows it (only the consultation line otherwise).
    PERFORM private.doctor_bill_items_check(p_tenant_id, p_items);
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

-- 3b. public.create_invoice (000099 body; 000210 adds the check) -------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_invoice(
    p_tenant_id uuid,
    p_visit_id uuid,
    p_items jsonb,
    p_client_request_id uuid,
    p_discount numeric DEFAULT 0,
    p_tax numeric DEFAULT 0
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
    v_doctor uuid;
    v_replay jsonb;
    v_step jsonb;
    v_result jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. The tenant is the session's ACTIVE clinic; another clinic reads as not found. Permission: a collector, or a
    --    clinician (consultations:edit) who is the visit's doctor (Sign & Bill, checked on the locked visit below).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT (public.has_permission(p_tenant_id, 'billing:collect') OR public.has_permission(p_tenant_id, 'consultations:edit')) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_visit_id IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim; a replay returns the first result and writes nothing.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.create_invoice',
        private.command_request_hash(jsonb_build_object('visit', p_visit_id, 'items', p_items, 'discount', COALESCE(p_discount, 0), 'tax', COALESCE(p_tax, 0)))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock the visit; the fine permission needs its doctor.
    SELECT v.doctor_id INTO v_doctor
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT (public.has_permission(p_tenant_id, 'billing:collect')
            OR (public.has_permission(p_tenant_id, 'consultations:edit') AND v_doctor IS NOT DISTINCT FROM v_uid)) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- 000210 (CLQ-28): the visit's own doctor without billing:collect adds bill items only when the clinic allows it.
    PERFORM private.doctor_bill_items_check(p_tenant_id, p_items);

    -- 5. Writes, audit (in the step), result.
    v_step := private.step_create_invoice(p_tenant_id, p_visit_id, p_items, p_discount, p_tax);
    v_result := v_step || jsonb_build_object('replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;


-- 4. public.sign_and_bill_context (000143 body; 000210 adds bill_items) -----------------------------------------------------------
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

    SELECT t.default_consultation_fee, t.default_followup_fee, t.accepted_payment_methods, t.doctor_bill_items_enabled INTO v_tenant  -- 000210: + the setting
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
        'invoice', v_invoice,
        'bill_items', v_tenant.doctor_bill_items_enabled  -- 000210 (CLQ-28)
    );
END;
$function$
;
COMMENT ON FUNCTION public.sign_and_bill_context(uuid, uuid) IS
    $c$V2-10 10-02 (D-10): what Sign & Bill reads when it opens, in one STABLE INVOKER read: fee {consultation, followup} (the clinic's defaults now, null when unset), methods (accepted payment methods), visit {id, row_version, status} (sent back as complete_and_bill's p_expected_version), invoice {id, row_version, total, paid (net of refunds, 000143)} of the live invoice or null, bill_items (CLQ-28, 000210: the clinic's doctor_bill_items_enabled; the modal offers "+ Add item" only when true). NULL unless a session, p_tenant_id the active full clinic, and billing:collect there or consultations:edit and the visit's own doctor. No PHI.$c$;

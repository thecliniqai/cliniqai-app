-- V2-13b 13B-07 (SUB-COUPON-04/05; SUBSCRIPTIONS_AND_PLANS §14.7, §14.10 items 3, 5; plan D-16; threat T-13B-09; FF-5, FF-13):
-- refunds and GST credit notes. A refund is idempotent, audited, never changes access, and issues a credit note whose lines reverse
-- the invoice exactly; a refund made in the Razorpay Dashboard is imported.
--
-- 1. billing_internal.saas_refunds (no Data API exposure; 13B-NOTES E-53): one row per refund, UNIQUE provider_refund_id and
--    idempotency_key (the Razorpay `receipt`, sent on every attempt: a retried job never refunds twice). Tenant and payment FKs RESTRICT
--    and the credit-note FK RESTRICT: money records survive a purge (8 years, saas_billing_8y). The owner sees the credit note rows.
-- 2. billing_internal.refund_request: lock the payment, captured, younger than 6 months (REFUND_TOO_OLD: the runbook pays out by
--    hand), amount ≤ captured − every requested or processed refund (REFUND_EXCEEDS_CAPTURED), one `requested` row and one
--    `billing.refund` job in the same transaction; events refund.requested. platform.refund_payment wraps it (§8.1 actor rule,
--    platform_audit_log refund.requested); the charge-after-cancel race (D-16) calls it with reason cancel_race (actor system).
-- 3. billing_internal.settle_refund(provider refund, p_now): matches our row by provider id or receipt; an unknown refund of a known
--    payment (made in the Dashboard) is imported with a `refund_imported` finding; `processed` → refunded_paise, the payment's status,
--    the credit note; `failed` → a `refund_failed` finding. Idempotent.
-- 4. billing_internal.issue_credit_note(p_refund, p_now): from the invoice's OWN lines (SUB §14.7): full = an exact reversal; partial
--    = the invoice's ratio (taxable = refund × taxable ÷ total, half-up; tax split like the original); the final credit note takes the
--    remainder of each line, so the credit notes never add up to more than the invoice. Series CN per FY (`CQ/CN/<fy>/<6 digits>`),
--    gapless under the same sequence lock.
-- 5. record_payment (000185 body): a charge captured after the owner's cancel is refunded automatically (`cancel_race`, D-16).
-- 6. record_webhook_event (000180 body): refund.* events enqueue `billing.sync_refund` (payment id from the minimised payload); the
--    unprocessed refund.* rows recorded since 13B-01 are backfilled (FF-5).
-- 7. public.billing_refund_system: the jobs' entry (service role): get | settle | finish_event | check_payment | pending.
-- 8. Alerts: billing_refund_attention (a Dashboard refund imported or a refund failed in 24 h), credit_note_reporting_due (credit
--    notes of an FY not marked reported 30 days before 30 Nov after its end; platform_settings.credit_notes_reported_through_fy).
-- 9. Retention: saas_billing_8y also counts refunds and invoiced redemptions (statutory survivors; still counts only).

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.saas_refunds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE RESTRICT,
    saas_payment_id uuid NOT NULL REFERENCES public.saas_payments (id) ON DELETE RESTRICT,
    provider_refund_id text UNIQUE CHECK (provider_refund_id IS NULL OR provider_refund_id ~ '^[A-Za-z0-9_]{1,64}$'),
    amount_paise bigint NOT NULL CHECK (amount_paise > 0),
    speed_requested text NOT NULL DEFAULT 'normal' CHECK (speed_requested IN ('normal', 'optimum')),
    speed_processed text CHECK (speed_processed IS NULL OR speed_processed IN ('normal', 'instant', 'optimum')),
    status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'processed', 'failed')),
    reason_code text NOT NULL CHECK (reason_code IN ('uat_tester', 'double_debit', 'cancel_race', 'goodwill', 'other')),
    reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
    channel text NOT NULL CHECK (channel IN ('sql', 'ui', 'system', 'provider')),
    requested_by uuid,
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[a-z]{3}_[A-Za-z0-9]{8,36}$'),
    credit_note_id uuid REFERENCES public.saas_invoices (id) ON DELETE RESTRICT,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    failed_at timestamptz
);
CREATE INDEX idx_saas_refunds_tenant ON billing_internal.saas_refunds (tenant_id, created_at);
CREATE INDEX idx_saas_refunds_payment ON billing_internal.saas_refunds (saas_payment_id, status);
CREATE INDEX idx_saas_refunds_credit_note ON billing_internal.saas_refunds (credit_note_id);
-- One automatic cancel_race refund per payment (D-16).
CREATE UNIQUE INDEX uq_saas_refunds_cancel_race ON billing_internal.saas_refunds (saas_payment_id) WHERE reason_code = 'cancel_race';
ALTER TABLE billing_internal.saas_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.saas_refunds FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON billing_internal.saas_refunds TO service_role;
COMMENT ON TABLE billing_internal.saas_refunds IS
    '13B-07 (SUB §14.3, §14.7): refunds of SaaS payments; idempotent by idempotency_key (the provider receipt); never deleted (8 years, statutory). Written only by billing_internal refund functions.';

ALTER TABLE public.platform_settings ADD COLUMN credit_notes_reported_through_fy text
    CHECK (credit_notes_reported_through_fy IS NULL OR credit_notes_reported_through_fy ~ '^\d{4}-\d{2}$');
COMMENT ON COLUMN public.platform_settings.credit_notes_reported_through_fy IS
    '13B-07 (SUB §14.7): the last FY whose credit notes the PO declared in GSTR-1 (manual in v2.0); credit_note_reporting_due alerts for later FYs from 30 days before 30 November after the FY ends.';

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.refund_request(p_payment uuid, p_amount bigint, p_speed text, p_reason_code text, p_reason text,
                                                p_actor uuid, p_channel text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    pay public.saas_payments;
    v_held bigint;
    v_id uuid := gen_random_uuid();
    v_key text;
    v_status text;
BEGIN
    IF p_payment IS NULL OR p_amount IS NULL OR p_now IS NULL OR coalesce(p_speed, 'normal') NOT IN ('normal', 'optimum')
       OR p_reason_code NOT IN ('uat_tester', 'double_debit', 'cancel_race', 'goodwill', 'other')
       OR p_channel NOT IN ('sql', 'ui', 'system') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The payment row lock serialises every refund of this payment: the cap below sees every earlier request (T-13B-09).
    SELECT * INTO pay FROM public.saas_payments p WHERE p.id = p_payment FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'PAYMENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF pay.status NOT IN ('captured', 'refunded') OR pay.captured_at IS NULL OR pay.amount_paise <= 500 THEN
        RAISE 'PAYMENT_NOT_CAPTURED' USING ERRCODE = 'P0001';
    END IF;
    -- Razorpay refuses normal refunds of payments older than 6 months (SUB §14.1): the runbook pays out by bank transfer.
    IF pay.captured_at < p_now - interval '6 months' THEN
        RAISE 'REFUND_TOO_OLD' USING ERRCODE = 'P0001';
    END IF;
    SELECT coalesce(sum(r.amount_paise), 0) INTO v_held FROM billing_internal.saas_refunds r
     WHERE r.saas_payment_id = pay.id AND r.status IN ('requested', 'processed');
    IF p_amount <= 0 OR p_amount > pay.amount_paise - v_held THEN
        RAISE 'REFUND_EXCEEDS_CAPTURED' USING ERRCODE = 'P0001';
    END IF;
    v_key := 'rfd_' || replace(v_id::text, '-', '');
    INSERT INTO billing_internal.saas_refunds (id, tenant_id, saas_payment_id, amount_paise, speed_requested, reason_code, reason,
                                              channel, requested_by, idempotency_key, created_at)
    VALUES (v_id, pay.tenant_id, pay.id, p_amount, coalesce(p_speed, 'normal'), p_reason_code, p_reason, p_channel, p_actor, v_key, p_now);
    PERFORM ops.enqueue_job('billing.refund', NULL, jsonb_build_object('refund_id', v_id), 'billing.refund:' || v_id, now(), 8);
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = pay.tenant_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload, occurred_at)
    VALUES (pay.tenant_id, 'base', 'refund.requested', v_status, v_status,
            CASE WHEN p_channel = 'system' THEN 'system' ELSE 'platform_admin' END, p_actor, left(p_reason, 500),
            jsonb_build_object('refund_id', v_id, 'amount_paise', p_amount, 'reason_code', p_reason_code, 'payment', pay.provider_payment_id),
            p_now);
    RETURN jsonb_build_object('refund_id', v_id, 'idempotency_key', v_key, 'amount_paise', p_amount, 'tenant_id', pay.tenant_id);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.refund_request(uuid, bigint, text, text, text, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.refund_request(uuid, bigint, text, text, text, uuid, text, timestamptz) TO service_role;

CREATE FUNCTION platform.refund_payment(p_payment uuid, p_amount_paise bigint, p_speed text DEFAULT 'normal',
                                        p_reason_code text DEFAULT 'other', p_reason text DEFAULT NULL, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_res jsonb;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    v_reason := private.platform_reason(p_reason);
    IF p_reason_code = 'cancel_race' THEN
        -- The race refund is the system's (D-16); an admin uses double_debit or other.
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_res := billing_internal.refund_request(p_payment, p_amount_paise, p_speed, p_reason_code, v_reason, v_actor, v_channel, now());
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'refund.requested', (v_res ->> 'tenant_id')::uuid,
            jsonb_build_object('refund_id', v_res ->> 'refund_id', 'payment_id', p_payment, 'amount_paise', p_amount_paise,
                               'speed', coalesce(p_speed, 'normal'), 'reason_code', p_reason_code, 'reason', v_reason));
    RETURN v_res - 'tenant_id';
END;
$$;
REVOKE ALL ON FUNCTION platform.refund_payment(uuid, bigint, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION platform.refund_payment(uuid, bigint, text, text, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.refund_payment(uuid, bigint, text, text, text, uuid) IS
    '13B-07 (SUB §14.7): requests a refund of a captured SaaS payment (normal | optimum; reason uat_tester | double_debit | goodwill | other). Refused: PAYMENT_NOT_CAPTURED, REFUND_TOO_OLD (> 6 months: pay out by hand), REFUND_EXCEEDS_CAPTURED. One requested row and one idempotent billing.refund job; never changes access. Actor rule; audit refund.requested.';

-- 4. ---------------------------------------------------------------------------------------------------------------------------
-- The pure split (lib/billing/credit-note.ts is its TypeScript twin; tests/billing/credit-note-split.spec.ts runs one table against both).
CREATE FUNCTION billing_internal.credit_note_split(
    p_inv_taxable bigint, p_inv_cgst bigint, p_inv_sgst bigint, p_inv_igst bigint, p_inv_total bigint,
    p_prior_taxable bigint, p_prior_cgst bigint, p_prior_sgst bigint, p_prior_igst bigint, p_prior_total bigint,
    p_amount bigint)
RETURNS TABLE (taxable bigint, cgst bigint, sgst bigint, igst bigint, total bigint)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_rem_taxable bigint := p_inv_taxable - p_prior_taxable;
    v_rem_cgst bigint := p_inv_cgst - p_prior_cgst;
    v_rem_sgst bigint := p_inv_sgst - p_prior_sgst;
    v_rem_igst bigint := p_inv_igst - p_prior_igst;
    v_rem_total bigint := p_inv_total - p_prior_total;
    v_amount bigint;
    v_tax bigint;
BEGIN
    IF v_rem_total <= 0 OR p_amount IS NULL OR p_amount <= 0 THEN
        RETURN;
    END IF;
    v_amount := least(p_amount, v_rem_total);
    cgst := 0;
    sgst := 0;
    igst := 0;
    IF v_amount = v_rem_total THEN
        -- Full, or the final credit note: the remainder of each line (an exact reversal when nothing came before).
        taxable := v_rem_taxable;
        cgst := v_rem_cgst;
        sgst := v_rem_sgst;
        igst := v_rem_igst;
    ELSE
        -- Partial: the invoice's own ratio, half-up; the tax split like the original, never above any line's remainder.
        taxable := least(round(v_amount * p_inv_taxable::numeric / p_inv_total)::bigint, v_rem_taxable);
        v_tax := v_amount - taxable;
        IF p_inv_igst > 0 THEN
            igst := least(v_tax, v_rem_igst);
        ELSIF p_inv_cgst + p_inv_sgst > 0 THEN
            cgst := least(round(v_tax * p_inv_cgst::numeric / (p_inv_cgst + p_inv_sgst))::bigint, v_rem_cgst);
            sgst := least(v_tax - cgst, v_rem_sgst);
        END IF;
        taxable := v_amount - cgst - sgst - igst;
    END IF;
    total := v_amount;
    RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.credit_note_split(bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.credit_note_split(bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint)
    TO service_role;

CREATE FUNCTION billing_internal.issue_credit_note(p_refund uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    rf billing_internal.saas_refunds;
    inv public.saas_invoices;
    v_prior record;
    v_split record;
    v_fy text;
    v_seq integer;
    v_number text;
    v_id uuid := gen_random_uuid();
    v_hash text;
    v_status text;
BEGIN
    SELECT * INTO rf FROM billing_internal.saas_refunds r WHERE r.id = p_refund FOR UPDATE;
    IF NOT FOUND OR rf.status <> 'processed' THEN
        RETURN NULL;
    END IF;
    IF rf.credit_note_id IS NOT NULL THEN
        RETURN rf.credit_note_id;
    END IF;
    -- The invoice row lock serialises the credit notes of one invoice (the remainder below is exact).
    SELECT * INTO inv FROM public.saas_invoices i WHERE i.payment_id = rf.saas_payment_id AND i.doc_type = 'invoice' FOR UPDATE;
    IF NOT FOUND THEN
        -- Nothing was invoiced (the ₹5 token never is): no credit note.
        RETURN NULL;
    END IF;
    SELECT coalesce(sum(c.taxable_paise), 0)::bigint AS taxable, coalesce(sum(c.cgst_paise), 0)::bigint AS cgst,
           coalesce(sum(c.sgst_paise), 0)::bigint AS sgst, coalesce(sum(c.igst_paise), 0)::bigint AS igst,
           coalesce(sum(c.total_paise), 0)::bigint AS total
      INTO v_prior
      FROM public.saas_invoices c WHERE c.credit_note_of = inv.id AND c.doc_type = 'credit_note';
    SELECT * INTO v_split FROM billing_internal.credit_note_split(inv.taxable_paise, inv.cgst_paise, inv.sgst_paise, inv.igst_paise,
                                                                    inv.total_paise, v_prior.taxable, v_prior.cgst, v_prior.sgst,
                                                                    v_prior.igst, v_prior.total, rf.amount_paise);
    IF v_split.total IS NULL THEN
        RETURN NULL;
    END IF;

    v_fy := private.indian_fy((p_now AT TIME ZONE 'Asia/Kolkata')::date);
    v_seq := billing_internal.next_invoice_number('CN', v_fy);
    v_number := 'CQ/CN/' || v_fy || '/' || lpad(v_seq::text, 6, '0');
    v_hash := encode(pg_catalog.sha256(convert_to(jsonb_build_object(
        'number', v_number, 'issued_at', p_now, 'credit_note_of', inv.number, 'supplier', inv.supplier, 'buyer', inv.buyer,
        'sac', inv.sac, 'place_of_supply', inv.place_of_supply, 'taxable', v_split.taxable, 'cgst', v_split.cgst, 'sgst', v_split.sgst,
        'igst', v_split.igst, 'total', v_split.total)::text, 'UTF8')), 'hex');
    INSERT INTO public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, payment_id, credit_note_of, issued_at, period_start,
                                      period_end, sac, place_of_supply, supplier, buyer, gross_paise, discount_paise, taxable_paise,
                                      tax_rate_bp, cgst_paise, sgst_paise, igst_paise, total_paise, pdf_sha256)
    VALUES (v_id, inv.tenant_id, 'credit_note', 'CN', v_fy, v_seq, v_number, inv.payment_id, inv.id, p_now, inv.period_start,
            inv.period_end, inv.sac, inv.place_of_supply, inv.supplier, inv.buyer, v_split.taxable, 0, v_split.taxable, inv.tax_rate_bp,
            v_split.cgst, v_split.sgst, v_split.igst, v_split.total, v_hash);
    UPDATE billing_internal.saas_refunds r SET credit_note_id = v_id WHERE r.id = rf.id;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = inv.tenant_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (inv.tenant_id, 'base', 'credit_note.issued', v_status, v_status, 'system',
            jsonb_build_object('credit_note_id', v_id, 'number', v_number, 'invoice', inv.number, 'total_paise', v_split.total, 'refund_id', rf.id),
            p_now);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.issue_credit_note(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.issue_credit_note(uuid, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.issue_credit_note(uuid, timestamptz) IS
    '13B-07 (SUB §14.7): the GST credit note of a processed refund, from the invoice''s own lines: full = exact reversal; partial = the invoice ratio (half-up), tax split like the original; the final one takes each line''s remainder (the credit notes never exceed the invoice). Series CN, gapless per FY.';

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.settle_refund(p_refund jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_rid text := p_refund ->> 'id';
    v_pid text := p_refund ->> 'payment_id';
    v_status text := p_refund ->> 'status';
    v_amount bigint;
    v_receipt text := p_refund ->> 'receipt';
    pay public.saas_payments;
    rf billing_internal.saas_refunds;
    v_new_status text;
    v_note uuid;
    v_imported boolean := false;
    v_sub text;
BEGIN
    IF v_rid IS NULL OR v_rid !~ '^[A-Za-z0-9_]{1,64}$' OR v_pid IS NULL OR v_pid !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('pending', 'processed', 'failed', 'created') OR (p_refund ->> 'amount') !~ '^[0-9]{1,12}$'
       OR (v_receipt IS NOT NULL AND v_receipt !~ '^[A-Za-z0-9_]{1,40}$') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_amount := (p_refund ->> 'amount')::bigint;
    SELECT * INTO pay FROM public.saas_payments p WHERE p.provider_payment_id = v_pid FOR UPDATE;
    IF NOT FOUND THEN
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_unknown_payment', NULL, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid));
        RETURN jsonb_build_object('outcome', 'unknown_payment');
    END IF;
    SELECT * INTO rf FROM billing_internal.saas_refunds r
     WHERE r.provider_refund_id = v_rid OR (v_receipt IS NOT NULL AND r.idempotency_key = v_receipt)
     ORDER BY (r.provider_refund_id = v_rid) DESC NULLS LAST LIMIT 1 FOR UPDATE;
    IF rf.id IS NULL THEN
        -- A refund made outside the app (the Razorpay Dashboard): imported so the ledger stays complete, and alerted (§14.7).
        IF v_amount <= 0 OR v_amount > pay.amount_paise THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        INSERT INTO billing_internal.saas_refunds AS r (tenant_id, saas_payment_id, provider_refund_id, amount_paise, status, reason_code,
                                                        reason, channel, idempotency_key, created_at)
        VALUES (pay.tenant_id, pay.id, v_rid, v_amount, 'requested', 'other', 'Imported: a refund made outside the app', 'provider',
                'imp_' || left(regexp_replace(v_rid, '[^A-Za-z0-9]', '', 'g'), 36), p_now)
        RETURNING r.* INTO rf;
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_imported', pay.tenant_id, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid, 'amount_paise', v_amount));
        v_imported := true;
    END IF;
    IF rf.provider_refund_id IS NULL THEN
        UPDATE billing_internal.saas_refunds r SET provider_refund_id = v_rid WHERE r.id = rf.id;
    END IF;
    v_new_status := CASE v_status WHEN 'processed' THEN 'processed' WHEN 'failed' THEN 'failed' ELSE 'requested' END;
    SELECT s.status INTO v_sub FROM public.tenant_subscriptions s WHERE s.tenant_id = pay.tenant_id;
    IF rf.status = 'requested' AND v_new_status = 'processed' THEN
        UPDATE billing_internal.saas_refunds r
           SET status = 'processed', processed_at = p_now, amount_paise = v_amount,
               speed_processed = CASE WHEN p_refund ->> 'speed_processed' IN ('normal', 'instant', 'optimum') THEN p_refund ->> 'speed_processed' END
         WHERE r.id = rf.id;
        UPDATE public.saas_payments p
           SET refunded_paise = least(p.amount_paise, (SELECT coalesce(sum(r.amount_paise), 0) FROM billing_internal.saas_refunds r
                                                        WHERE r.saas_payment_id = p.id AND r.status = 'processed')),
               updated_at = now()
         WHERE p.id = pay.id;
        UPDATE public.saas_payments p SET status = 'refunded' WHERE p.id = pay.id AND p.refunded_paise >= p.amount_paise;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (pay.tenant_id, 'base', 'refund.processed', v_sub, v_sub, 'provider',
                jsonb_build_object('refund_id', rf.id, 'amount_paise', v_amount, 'imported', v_imported), p_now);
        v_note := billing_internal.issue_credit_note(rf.id, p_now);
        RETURN jsonb_build_object('outcome', 'processed', 'refund_id', rf.id, 'credit_note_id', v_note, 'imported', v_imported);
    ELSIF rf.status = 'requested' AND v_new_status = 'failed' THEN
        UPDATE billing_internal.saas_refunds r SET status = 'failed', failed_at = p_now WHERE r.id = rf.id;
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('refund_failed', pay.tenant_id, p_now, jsonb_build_object('refund', v_rid, 'payment', v_pid, 'amount_paise', v_amount));
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (pay.tenant_id, 'base', 'refund.failed', v_sub, v_sub, 'provider', jsonb_build_object('refund_id', rf.id, 'amount_paise', v_amount),
                p_now);
        RETURN jsonb_build_object('outcome', 'failed', 'refund_id', rf.id, 'imported', v_imported);
    END IF;
    RETURN jsonb_build_object('outcome', CASE WHEN rf.status = v_new_status OR rf.status <> 'requested' THEN 'unchanged' ELSE 'pending' END,
                              'refund_id', rf.id, 'imported', v_imported);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.settle_refund(jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.settle_refund(jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.settle_refund(jsonb, timestamptz) IS
    '13B-07 (SUB §14.7, §10.1): applies one provider refund (fetched, never a webhook body): matched by provider id or our receipt, else imported (refund_imported finding); processed → refunded_paise, payment status, credit note; failed → refund_failed finding. Idempotent.';

-- 5. record_payment (000185 body) + the automatic cancel_race refund (D-16) -------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.record_payment(p_tenant uuid, p_payment jsonb, p_subscription_id text, p_method text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_id uuid;
    v_status text := p_payment ->> 'status';
    v_amount bigint := (p_payment ->> 'amount_paise')::bigint;
    v_at timestamptz := (p_payment ->> 'at')::timestamptz;
    v_invoice uuid;
    v_new boolean := false;
    s public.tenant_subscriptions;
    v_refund jsonb;
BEGIN
    IF p_tenant IS NULL OR p_payment IS NULL OR (p_payment ->> 'id') !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('created', 'authorized', 'captured', 'failed', 'refunded') OR v_amount IS NULL OR v_amount < 0 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant AND t.provider_subscription_id = p_subscription_id;
    IF NOT FOUND THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.saas_payments AS sp (tenant_id, provider_payment_id, provider_subscription_id, amount_paise, status, method, captured_at)
    VALUES (p_tenant, p_payment ->> 'id', p_subscription_id, v_amount, v_status,
            CASE WHEN p_method IN ('upi', 'card', 'emandate', 'nach') THEN p_method ELSE 'other' END,
            CASE WHEN v_status IN ('captured', 'refunded') THEN v_at END)
    ON CONFLICT (provider_payment_id) DO UPDATE
       SET status = CASE WHEN sp.status IN ('refunded', 'failed') THEN sp.status
                         WHEN array_position(ARRAY['created', 'authorized', 'captured', 'refunded'], EXCLUDED.status)
                              > coalesce(array_position(ARRAY['created', 'authorized', 'captured', 'refunded'], sp.status), 0)
                              OR EXCLUDED.status = 'failed' AND sp.status IN ('created', 'authorized') THEN EXCLUDED.status
                         ELSE sp.status END,
           captured_at = coalesce(sp.captured_at, EXCLUDED.captured_at),
           updated_at = now()
     WHERE sp.tenant_id = EXCLUDED.tenant_id
    RETURNING sp.id INTO v_id;
    IF v_id IS NULL THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    IF v_status = 'captured' AND v_amount > 500 THEN
        v_new := NOT EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.payment_id = v_id AND i.doc_type = 'invoice');
        v_invoice := billing_internal.issue_invoice(v_id, p_now);
        -- 13B-07 (D-16, SUB §6.3): a charge captured after the owner cancelled raced the cancellation: refunded automatically in full
        -- (once per payment), with its credit note when the refund is processed. Access does not change.
        IF s.cancel_source = 'owner' AND s.canceled_at IS NOT NULL AND v_at > s.canceled_at
           AND NOT EXISTS (SELECT 1 FROM billing_internal.saas_refunds r WHERE r.saas_payment_id = v_id AND r.reason_code = 'cancel_race') THEN
            v_refund := billing_internal.refund_request(v_id, v_amount, 'normal', 'cancel_race', 'A charge after the owner cancelled (automatic)',
                                                        NULL, 'system', p_now);
        END IF;
    END IF;
    RETURN jsonb_build_object('payment_id', v_id, 'invoice_id', v_invoice, 'invoice_new', v_new,
                              'invoice_number', (SELECT i.number FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'total_paise', (SELECT i.total_paise FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'cancel_race_refund', v_refund ->> 'refund_id',
                              'notify_to', CASE WHEN v_new THEN coalesce(
                                  (SELECT b.billing_email FROM public.billing_profiles b WHERE b.tenant_id = p_tenant),
                                  (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                                    WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)) END);
END;
$$;

-- 6. record_webhook_event (000180 body) + refund.* → billing.sync_refund ------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.record_webhook_event(
    p_event_id text,
    p_event_type text,
    p_subscription_id text,
    p_payload jsonb,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_inserted text;
    v_job uuid;
    v_payment text;
BEGIN
    IF p_event_id IS NULL OR p_event_id !~ '^[A-Za-z0-9_-]{1,64}$'
       OR p_event_type IS NULL OR p_event_type !~ '^[a-z][a-z_]*(\.[a-z][a-z_]*){1,3}$' OR char_length(p_event_type) > 64
       OR (p_subscription_id IS NOT NULL AND p_subscription_id !~ '^[A-Za-z0-9_]{1,64}$')
       OR (p_payload IS NOT NULL AND (jsonb_typeof(p_payload) <> 'object' OR octet_length(p_payload::text) > 8192)) THEN
        RAISE 'WEBHOOK_EVENT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO billing_internal.provider_webhook_events (event_id, event_type, provider_subscription_id, payload, received_at)
    VALUES (p_event_id, p_event_type, p_subscription_id, p_payload, coalesce(p_now, now()))
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id INTO v_inserted;
    IF v_inserted IS NULL THEN
        RETURN jsonb_build_object('status', 'duplicate', 'enqueued', false);
    END IF;

    IF p_event_type ~ '^(subscription|payment|invoice)\.' THEN
        IF p_subscription_id IS NULL THEN
            PERFORM billing_internal.webhook_event_finish(p_event_id, 'no_subscription', p_now);
            RETURN jsonb_build_object('status', 'new', 'enqueued', false);
        END IF;
        v_job := ops.enqueue_job('billing.sync_subscription', NULL,
                                 jsonb_build_object('subscription_id', p_subscription_id, 'event_id', p_event_id),
                                 'billing.sync:' || p_subscription_id || ':' || p_event_id, now(), 8);
        RETURN jsonb_build_object('status', 'new', 'enqueued', true, 'job_id', v_job);
    ELSIF p_event_type ~ '^refund\.' THEN
        -- 13B-07 (FF-5): event as a trigger, API as truth: the job fetches the payment's refunds and settles them.
        v_payment := p_payload -> 'refund' ->> 'payment_id';
        IF v_payment IS NULL OR v_payment !~ '^[A-Za-z0-9_]{1,64}$' THEN
            PERFORM billing_internal.webhook_event_finish(p_event_id, 'no_payment', p_now);
            RETURN jsonb_build_object('status', 'new', 'enqueued', false);
        END IF;
        v_job := ops.enqueue_job('billing.sync_refund', NULL, jsonb_build_object('payment_id', v_payment, 'event_id', p_event_id),
                                 'billing.sync_refund:' || v_payment || ':' || p_event_id, now(), 8);
        RETURN jsonb_build_object('status', 'new', 'enqueued', true, 'job_id', v_job);
    END IF;

    PERFORM billing_internal.webhook_event_finish(p_event_id, 'ignored_event_type', p_now);
    RETURN jsonb_build_object('status', 'new', 'enqueued', false);
END;
$$;

-- FF-5: refund.* events recorded unprocessed by 13B-01 get their job now.
SELECT ops.enqueue_job('billing.sync_refund', NULL,
                       jsonb_build_object('payment_id', e.payload -> 'refund' ->> 'payment_id', 'event_id', e.event_id),
                       'billing.sync_refund:' || (e.payload -> 'refund' ->> 'payment_id') || ':' || e.event_id, now(), 8)
  FROM billing_internal.provider_webhook_events e
 WHERE e.event_type ~ '^refund\.' AND e.processed_at IS NULL
   AND (e.payload -> 'refund' ->> 'payment_id') ~ '^[A-Za-z0-9_]{1,64}$';

-- 7. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.billing_refund_system(p_action text, p_refund uuid, p_args jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_out jsonb;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'get' THEN
        SELECT jsonb_build_object('refund_id', r.id, 'status', r.status, 'amount_paise', r.amount_paise, 'speed', r.speed_requested,
                                  'idempotency_key', r.idempotency_key, 'payment_id', p.provider_payment_id,
                                  'provider_refund_id', r.provider_refund_id)
          INTO v_out
          FROM billing_internal.saas_refunds r JOIN public.saas_payments p ON p.id = r.saas_payment_id
         WHERE r.id = p_refund;
        RETURN v_out;
    ELSIF p_action = 'attempt' THEN
        UPDATE billing_internal.saas_refunds r SET attempts = r.attempts + 1 WHERE r.id = p_refund AND r.status = 'requested';
        RETURN to_jsonb(FOUND);
    ELSIF p_action = 'settle' THEN
        RETURN billing_internal.settle_refund(p_args, p_now);
    ELSIF p_action = 'finish_event' THEN
        PERFORM billing_internal.webhook_event_finish(p_args ->> 'event_id', p_args ->> 'error', p_now);
        RETURN 'true'::jsonb;
    ELSIF p_action = 'check_payment' THEN
        -- Reconcile (§14.7): fetch the refunds of this payment when the provider's refunded sum differs from ours, or ours wait.
        RETURN (SELECT jsonb_build_object(
                    'known', true,
                    'fetch', coalesce((p_args ->> 'amount_refunded')::bigint, 0)
                                 <> coalesce((SELECT sum(r.amount_paise) FROM billing_internal.saas_refunds r
                                               WHERE r.saas_payment_id = p.id AND r.status = 'processed'), 0)
                             OR EXISTS (SELECT 1 FROM billing_internal.saas_refunds r WHERE r.saas_payment_id = p.id AND r.status = 'requested'))
                  FROM public.saas_payments p WHERE p.provider_payment_id = p_args ->> 'payment_id');
    ELSIF p_action = 'pending' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('refund_id', r.id, 'payment_id', p.provider_payment_id) ORDER BY r.created_at)
                           FROM (SELECT * FROM billing_internal.saas_refunds x WHERE x.status = 'requested' ORDER BY x.created_at LIMIT 200) r
                           JOIN public.saas_payments p ON p.id = r.saas_payment_id), '[]'::jsonb);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_refund_system(text, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_refund_system(text, uuid, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_refund_system(text, uuid, jsonb, timestamptz) IS
    '13B-07: the refund jobs'' entry (service role): get | attempt | settle (a fetched provider refund) | finish_event | check_payment (reconcile) | pending.';

-- 8. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.alert_rule_billing_refund_attention(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH f AS (
        SELECT count(*) FILTER (WHERE r.kind = 'refund_imported') AS imported, count(*) FILTER (WHERE r.kind = 'refund_failed') AS failed,
               count(*) FILTER (WHERE r.kind = 'refund_unknown_payment') AS unknown
          FROM billing_internal.reconcile_findings r
         WHERE r.kind IN ('refund_imported', 'refund_failed', 'refund_unknown_payment')
           AND r.found_at > now() - make_interval(hours => coalesce((p_params ->> 'window_hours')::int, 24)))
    SELECT f.imported + f.failed + f.unknown > 0, jsonb_build_object('imported', f.imported, 'failed', f.failed, 'unknown_payment', f.unknown) FROM f
$$;
CREATE FUNCTION ops.alert_rule_credit_note_reporting_due(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    -- GST (CGST Act s.34): a credit note is declared by 30 November after the FY ends; warn from `days_before` (30) days earlier.
    WITH due AS (
        SELECT i.fy, count(*) AS n
          FROM public.saas_invoices i
         WHERE i.doc_type = 'credit_note'
           AND i.fy > coalesce((SELECT ps.credit_notes_reported_through_fy FROM public.platform_settings ps WHERE ps.id), '')
           AND now() >= make_timestamptz(substr(i.fy, 1, 4)::int + 1, 11, 30, 23, 59, 59, 'Asia/Kolkata')
                        - make_interval(days => coalesce((p_params ->> 'days_before')::int, 30))
         GROUP BY i.fy)
    SELECT coalesce(sum(due.n), 0) > 0, jsonb_build_object('credit_notes', coalesce(sum(due.n), 0), 'fys', coalesce(jsonb_agg(due.fy), '[]'::jsonb))
      FROM due
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_billing_refund_attention(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION ops.alert_rule_credit_note_reporting_due(jsonb) FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO ops.alert_rules (rule, severity, fn, cooldown_minutes, params, description) VALUES
    ('billing_refund_attention', 'warn', 'ops.alert_rule_billing_refund_attention', 1440, '{"window_hours": 24}',
     'A SaaS refund failed, or a refund made outside the app (Razorpay Dashboard) was imported, in the last 24 h (SUB §14.7).'),
    ('credit_note_reporting_due', 'warn', 'ops.alert_rule_credit_note_reporting_due', 1440, '{"days_before": 30}',
     'GST credit notes of an FY not yet marked reported (platform_settings.credit_notes_reported_through_fy) within 30 days of 30 November after the FY ends.');

-- 9. Retention: the 8-year survivors also count refunds and invoiced redemptions (000186 body) -----------------------------------
CREATE OR REPLACE FUNCTION private.ret_saas_billing_8y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'live' THEN
        RETURN private.retention_result(0, 0, 0, false);
    END IF;
    SELECT count(*), count(DISTINCT x.tenant_id) INTO v_rows, v_tenants
      FROM (SELECT i.tenant_id FROM public.saas_invoices i WHERE i.issued_at < p_now - INTERVAL '8 years'
            UNION ALL
            SELECT r.tenant_id FROM billing_internal.saas_refunds r WHERE r.created_at < p_now - INTERVAL '8 years'
            UNION ALL
            SELECT c.tenant_id FROM billing_internal.coupon_redemptions c
             WHERE EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.coupon_redemption_id = c.id AND i.issued_at < p_now - INTERVAL '8 years')) x;
    RETURN private.retention_result(v_rows, v_tenants, 0, false);
END;
$$;
REVOKE ALL ON FUNCTION private.ret_saas_billing_8y(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
UPDATE private.retention_rules
   SET description = 'ClinicOS subscription payments, GST invoices, credit notes, refunds and the coupon redemptions invoices reference are kept 8 years after issue; they survive a tenant purge (statutory platform records).'
 WHERE key = 'saas_billing_8y';

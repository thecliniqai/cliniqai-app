-- V2-13b 13B-04 (SUB-05; SUB §4 GST, §6.6 survivors, §14.5 step 5; plan D-13, D-14; T-13B-07): SaaS payments and gapless GST invoices.
--
-- 1. public.saas_payments: one row per provider payment (UNIQUE provider_payment_id): amount, status, method, captured_at,
--    refunded_paise. public.saas_invoices in its final shape (D-14): doc_type invoice | credit_note, series INV | CN, fy, seq,
--    number (`CQ/2026-27/000123`, credit notes `CQ/CN/2026-27/000001`), buyer snapshot (billing_profiles at issue) and supplier
--    snapshot (platform_settings at issue), sac, place_of_supply, gross/discount/taxable/cgst/sgst/igst/total paise, discount_label,
--    coupon_redemption_id, credit_note_of, period, pdf_sha256 (D-13: sha256 of the canonical invoice content; the PDF is rendered on
--    demand from the row and pinned by a golden test). FKs to tenants are RESTRICT (statutory survivors, SUB §6.6). Owner/admin of
--    the active clinic SELECT both (authz.billing_tenant_ids, any access level); no API role writes.
-- 2. billing_internal.saas_invoice_sequences(fy, series, next_value): the sequence row is locked FOR UPDATE inside the issuing
--    transaction, so numbers are gapless and unique under concurrency (a rolled-back issue rolls its number back).
-- 3. billing_internal.tax_split(p_taxable, p_rate_bp, p_intra) → (cgst, sgst, igst): half-up per line (lib/billing/tax.ts twin).
--    Intra-state (place of supply = supplier state): CGST = SGST = half the rate each, rounded per line; otherwise IGST.
-- 4. billing_internal.record_payment(p_tenant, p_payment jsonb, p_now): upserts the payment (provider truth from the sync job);
--    a captured charge (not the ₹5 mandate token) gets exactly one invoice through billing_internal.issue_invoice.
-- 5. billing_internal.issue_invoice(p_payment, p_now): FY of the capture in IST (private.indian_fy); taxable from the price's base
--    amount (and the coupon discount, 13B-06); the invoice total must equal the captured amount, else the taxable amount is
--    back-calculated from the capture and an `invoice_mismatch` finding raises the billing_invoice_mismatch alert (SUB §14.5).
-- 6. public.billing_record_payment_system: the sync job's entry (service role). Alert rule billing_invoice_mismatch.

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.saas_payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE RESTRICT,
    provider text NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
    provider_payment_id text NOT NULL UNIQUE CHECK (provider_payment_id ~ '^[A-Za-z0-9_]{1,64}$'),
    provider_subscription_id text CHECK (provider_subscription_id IS NULL OR provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
    currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    status text NOT NULL CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'refunded')),
    method text CHECK (method IS NULL OR method IN ('upi', 'card', 'emandate', 'nach', 'other')),
    captured_at timestamptz,
    refunded_paise bigint NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0 AND refunded_paise <= amount_paise),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_saas_payments_tenant ON public.saas_payments (tenant_id, captured_at);
ALTER TABLE public.saas_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY saas_payments_select ON public.saas_payments FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.billing_tenant_ids()));
REVOKE ALL ON public.saas_payments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.saas_payments TO authenticated, service_role;
COMMENT ON TABLE public.saas_payments IS
    '13B-04 (SUB-05): provider payments of the clinic''s ClinicOS subscription. Owner/admin SELECT of the active clinic; written only by billing_internal.record_payment. Survives the tenant purge (RESTRICT, SUB §6.6).';

CREATE TABLE public.saas_invoices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE RESTRICT,
    doc_type text NOT NULL CHECK (doc_type IN ('invoice', 'credit_note')),
    series text NOT NULL CHECK (series IN ('INV', 'CN')),
    fy text NOT NULL CHECK (fy ~ '^\d{4}-\d{2}$'),
    seq integer NOT NULL CHECK (seq >= 1),
    number text NOT NULL UNIQUE,
    payment_id uuid REFERENCES public.saas_payments (id) ON DELETE RESTRICT,
    credit_note_of uuid REFERENCES public.saas_invoices (id) ON DELETE RESTRICT,
    coupon_redemption_id uuid,
    issued_at timestamptz NOT NULL,
    period_start timestamptz,
    period_end timestamptz,
    sac text NOT NULL,
    place_of_supply text NOT NULL,
    supplier jsonb NOT NULL CHECK (jsonb_typeof(supplier) = 'object'),
    buyer jsonb NOT NULL CHECK (jsonb_typeof(buyer) = 'object'),
    gross_paise bigint NOT NULL CHECK (gross_paise >= 0),
    discount_paise bigint NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
    discount_label text CHECK (discount_label IS NULL OR char_length(discount_label) <= 80),
    taxable_paise bigint NOT NULL CHECK (taxable_paise >= 0),
    tax_rate_bp integer NOT NULL CHECK (tax_rate_bp BETWEEN 0 AND 10000),
    cgst_paise bigint NOT NULL DEFAULT 0 CHECK (cgst_paise >= 0),
    sgst_paise bigint NOT NULL DEFAULT 0 CHECK (sgst_paise >= 0),
    igst_paise bigint NOT NULL DEFAULT 0 CHECK (igst_paise >= 0),
    total_paise bigint NOT NULL CHECK (total_paise >= 0),
    pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT saas_invoices_series_doc CHECK ((doc_type = 'invoice') = (series = 'INV')),
    CONSTRAINT saas_invoices_seq_unique UNIQUE (series, fy, seq),
    CONSTRAINT saas_invoices_sum CHECK (total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise),
    CONSTRAINT saas_invoices_taxable CHECK (taxable_paise = gross_paise - discount_paise),
    CONSTRAINT saas_invoices_credit_note_of CHECK ((doc_type = 'credit_note') = (credit_note_of IS NOT NULL)),
    CONSTRAINT saas_invoices_one_tax_kind CHECK (igst_paise = 0 OR (cgst_paise = 0 AND sgst_paise = 0))
);
CREATE UNIQUE INDEX uq_saas_invoices_payment ON public.saas_invoices (payment_id) WHERE doc_type = 'invoice';
CREATE INDEX idx_saas_invoices_tenant ON public.saas_invoices (tenant_id, issued_at);
CREATE INDEX idx_saas_invoices_credit_note_of ON public.saas_invoices (credit_note_of);
CREATE INDEX idx_saas_invoices_payment ON public.saas_invoices (payment_id);
ALTER TABLE public.saas_invoices ENABLE ROW LEVEL SECURITY;
CREATE POLICY saas_invoices_select ON public.saas_invoices FOR SELECT TO authenticated
    USING (tenant_id IN (SELECT authz.billing_tenant_ids()));
REVOKE ALL ON public.saas_invoices FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.saas_invoices TO authenticated, service_role;
COMMENT ON TABLE public.saas_invoices IS
    '13B-04 (SUB-05, D-13, D-14): gapless GST tax invoices and credit notes of the ClinicOS subscription; immutable rows (no API role writes; no UPDATE path). Owner/admin SELECT of the active clinic at any access level. Survives the tenant purge (RESTRICT).';

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.saas_invoice_sequences (
    fy text NOT NULL CHECK (fy ~ '^\d{4}-\d{2}$'),
    series text NOT NULL CHECK (series IN ('INV', 'CN')),
    next_value integer NOT NULL DEFAULT 1 CHECK (next_value >= 1),
    PRIMARY KEY (fy, series)
);
ALTER TABLE billing_internal.saas_invoice_sequences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.saas_invoice_sequences FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION billing_internal.next_invoice_number(p_series text, p_fy text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v integer;
BEGIN
    INSERT INTO billing_internal.saas_invoice_sequences (fy, series) VALUES (p_fy, p_series) ON CONFLICT DO NOTHING;
    -- The row lock serialises every issuer of this (fy, series) until its transaction ends: gapless and unique (T-13B-07).
    SELECT s.next_value INTO v FROM billing_internal.saas_invoice_sequences s WHERE s.fy = p_fy AND s.series = p_series FOR UPDATE;
    UPDATE billing_internal.saas_invoice_sequences s SET next_value = v + 1 WHERE s.fy = p_fy AND s.series = p_series;
    RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.next_invoice_number(text, text) FROM PUBLIC, anon, authenticated, service_role;

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.tax_split(p_taxable bigint, p_rate_bp integer, p_intra boolean)
RETURNS TABLE (cgst bigint, sgst bigint, igst bigint)
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT CASE WHEN p_intra THEN round(p_taxable * (p_rate_bp / 2.0) / 10000.0)::bigint ELSE 0 END,
           CASE WHEN p_intra THEN round(p_taxable * (p_rate_bp / 2.0) / 10000.0)::bigint ELSE 0 END,
           CASE WHEN p_intra THEN 0 ELSE round(p_taxable * p_rate_bp / 10000.0)::bigint END
$$;
REVOKE ALL ON FUNCTION billing_internal.tax_split(bigint, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.tax_split(bigint, integer, boolean) TO service_role;
COMMENT ON FUNCTION billing_internal.tax_split(bigint, integer, boolean) IS
    '13B-04 (SUB §4): GST of one line in paise, half-up (numeric round): intra-state CGST = SGST = rate/2 each, else IGST = rate. lib/billing/tax.ts is the TypeScript twin (one case table).';

-- 5. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.issue_invoice(p_payment uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    pay public.saas_payments;
    s public.tenant_subscriptions;
    v_existing uuid;
    v_base bigint;
    v_rate integer;
    v_gross bigint;
    v_discount bigint := 0;
    v_taxable bigint;
    v_tax record;
    v_total bigint;
    v_supplier jsonb;
    v_buyer jsonb;
    v_pos text;
    v_intra boolean;
    v_fy text;
    v_seq integer;
    v_number text;
    v_id uuid := gen_random_uuid();
    v_hash text;
    v_sac text;
BEGIN
    SELECT * INTO pay FROM public.saas_payments p WHERE p.id = p_payment FOR UPDATE;
    IF NOT FOUND OR pay.status NOT IN ('captured', 'refunded') OR pay.captured_at IS NULL THEN
        RAISE 'PAYMENT_NOT_CAPTURED' USING ERRCODE = 'P0001';
    END IF;
    SELECT i.id INTO v_existing FROM public.saas_invoices i WHERE i.payment_id = p_payment AND i.doc_type = 'invoice';
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = pay.tenant_id;
    SELECT pp.base_amount_paise, pp.tax_rate_bp INTO v_base, v_rate
      FROM public.plan_prices pp WHERE pp.id = s.plan_price_id;
    v_rate := coalesce(v_rate, 1800);
    v_gross := coalesce(v_base, 149900);

    SELECT jsonb_build_object('legal_name', coalesce(ps.supplier_legal_name, 'ClinicOS'), 'gstin', ps.supplier_gstin, 'state_code', ps.supplier_state),
           coalesce(ps.sac, '998314')
      INTO v_supplier, v_sac
      FROM public.platform_settings ps LIMIT 1;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email),
           b.state_code
      INTO v_buyer, v_pos
      FROM public.billing_profiles b WHERE b.tenant_id = pay.tenant_id;
    v_buyer := coalesce(v_buyer, jsonb_build_object('legal_name', (SELECT t.name FROM public.tenants t WHERE t.id = pay.tenant_id)));
    v_pos := coalesce(v_pos, v_supplier ->> 'state_code', '97');
    v_intra := v_pos IS NOT DISTINCT FROM (v_supplier ->> 'state_code');

    v_taxable := v_gross - v_discount;
    SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
    v_total := v_taxable + v_tax.cgst + v_tax.sgst + v_tax.igst;
    IF v_total <> pay.amount_paise THEN
        -- SUB §14.5 step 5: the invoice follows the money; taxable back-calculated from the capture, the mismatch alerted.
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('invoice_mismatch', pay.tenant_id, p_now,
                jsonb_build_object('expected_paise', v_total, 'captured_paise', pay.amount_paise, 'payment', pay.provider_payment_id));
        -- The taxable value whose half-up tax makes the total exactly the capture (t0 - 1 .. t0 + 1), else t0 with the paisa absorbed.
        v_taxable := round(pay.amount_paise * 10000.0 / (10000 + v_rate))::bigint;
        SELECT c.t INTO v_gross
          FROM (VALUES (v_taxable - 1, 2), (v_taxable, 1), (v_taxable + 1, 3)) AS c(t, pref),
               LATERAL billing_internal.tax_split(c.t, v_rate, v_intra) x
         WHERE c.t >= 0 AND c.t + x.cgst + x.sgst + x.igst = pay.amount_paise
         ORDER BY c.pref LIMIT 1;
        v_taxable := coalesce(v_gross, v_taxable);
        SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
        -- Absorb a one-paisa rounding difference in the tax so the total equals the capture.
        IF v_intra THEN
            v_tax.cgst := v_tax.cgst + (pay.amount_paise - v_taxable - v_tax.cgst - v_tax.sgst);
        ELSE
            v_tax.igst := pay.amount_paise - v_taxable;
        END IF;
        v_gross := v_taxable;
        v_discount := 0;
        v_total := pay.amount_paise;
    END IF;

    v_fy := private.indian_fy((pay.captured_at AT TIME ZONE 'Asia/Kolkata')::date);
    v_seq := billing_internal.next_invoice_number('INV', v_fy);
    v_number := 'CQ/' || v_fy || '/' || lpad(v_seq::text, 6, '0');
    v_hash := encode(pg_catalog.sha256(convert_to(jsonb_build_object(
        'number', v_number, 'issued_at', pay.captured_at, 'supplier', v_supplier, 'buyer', v_buyer, 'sac', v_sac,
        'place_of_supply', v_pos, 'gross', v_gross, 'discount', v_discount, 'taxable', v_taxable, 'cgst', v_tax.cgst,
        'sgst', v_tax.sgst, 'igst', v_tax.igst, 'total', v_total)::text, 'UTF8')), 'hex');

    INSERT INTO public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, payment_id, issued_at, period_start, period_end,
                                      sac, place_of_supply, supplier, buyer, gross_paise, discount_paise, taxable_paise, tax_rate_bp,
                                      cgst_paise, sgst_paise, igst_paise, total_paise, pdf_sha256)
    VALUES (v_id, pay.tenant_id, 'invoice', 'INV', v_fy, v_seq, v_number, pay.id, pay.captured_at, s.current_period_start,
            s.current_period_end, v_sac, v_pos, v_supplier, v_buyer, v_gross, v_discount, v_taxable, v_rate,
            v_tax.cgst, v_tax.sgst, v_tax.igst, v_total, v_hash);
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (pay.tenant_id, 'base', 'invoice.issued', s.status, s.status, 'system',
            jsonb_build_object('invoice_id', v_id, 'number', v_number, 'total_paise', v_total), p_now);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.issue_invoice(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.issue_invoice(uuid, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.issue_invoice(uuid, timestamptz) IS
    '13B-04 (SUB-05): exactly one GST invoice per captured payment (idempotent): FY of the capture in IST, gapless number under the sequence row lock, buyer/supplier snapshots, tax_split per line; total = captured, else back-calculated with an invoice_mismatch finding.';

-- 4. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings ADD COLUMN supplier_legal_name text CHECK (supplier_legal_name IS NULL OR char_length(supplier_legal_name) <= 200);
COMMENT ON COLUMN public.platform_settings.supplier_legal_name IS '13B-04: the supplier''s legal name printed on SaaS invoices (PO-supplied).';

CREATE FUNCTION billing_internal.record_payment(p_tenant uuid, p_payment jsonb, p_subscription_id text, p_method text, p_now timestamptz)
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
BEGIN
    IF p_tenant IS NULL OR p_payment IS NULL OR (p_payment ->> 'id') !~ '^[A-Za-z0-9_]{1,64}$'
       OR v_status NOT IN ('created', 'authorized', 'captured', 'failed', 'refunded') OR v_amount IS NULL OR v_amount < 0 THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant AND t.provider_subscription_id = p_subscription_id) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.saas_payments AS sp (tenant_id, provider_payment_id, provider_subscription_id, amount_paise, status, method, captured_at)
    VALUES (p_tenant, p_payment ->> 'id', p_subscription_id, v_amount, v_status,
            CASE WHEN p_method IN ('upi', 'card', 'emandate', 'nach') THEN p_method ELSE 'other' END,
            CASE WHEN v_status IN ('captured', 'refunded') THEN v_at END)
    ON CONFLICT (provider_payment_id) DO UPDATE
       SET status = CASE WHEN sp.status = 'refunded' THEN sp.status ELSE EXCLUDED.status END,
           captured_at = coalesce(sp.captured_at, EXCLUDED.captured_at),
           updated_at = now()
     WHERE sp.tenant_id = EXCLUDED.tenant_id
    RETURNING sp.id INTO v_id;
    IF v_id IS NULL THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    -- The ₹5 mandate token (auto-refunded, SUB §5.1) is not a charge: the Fake and Razorpay report it `refunded`, never left `captured`; any captured amount from ₹1 is invoiced.
    IF v_status = 'captured' AND v_amount >= 100 THEN
        v_new := NOT EXISTS (SELECT 1 FROM public.saas_invoices i WHERE i.payment_id = v_id AND i.doc_type = 'invoice');
        v_invoice := billing_internal.issue_invoice(v_id, p_now);
    END IF;
    RETURN jsonb_build_object('payment_id', v_id, 'invoice_id', v_invoice, 'invoice_new', v_new,
                              'invoice_number', (SELECT i.number FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'total_paise', (SELECT i.total_paise FROM public.saas_invoices i WHERE i.id = v_invoice),
                              'notify_to', CASE WHEN v_new THEN coalesce(
                                  (SELECT b.billing_email FROM public.billing_profiles b WHERE b.tenant_id = p_tenant),
                                  (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
                                    WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1)) END);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.record_payment(uuid, jsonb, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.record_payment(uuid, jsonb, text, text, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.record_payment(uuid, jsonb, text, text, timestamptz) IS
    '13B-04: upserts one provider payment of the clinic (the stored subscription must match); a captured charge (>= ₹1; the ₹5 token is refunded, not captured) is invoiced once.';

-- 6. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.billing_record_payment_system(p_snapshot jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid;
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF jsonb_typeof(p_snapshot -> 'latest_payment') IS DISTINCT FROM 'object' THEN
        RETURN jsonb_build_object('outcome', 'no_payment');
    END IF;
    SELECT t.tenant_id INTO v_tenant FROM public.tenant_subscriptions t WHERE t.provider_subscription_id = p_snapshot ->> 'subscription_id';
    IF v_tenant IS NULL THEN
        RETURN jsonb_build_object('outcome', 'unknown_subscription');
    END IF;
    RETURN billing_internal.record_payment(v_tenant, p_snapshot -> 'latest_payment', p_snapshot ->> 'subscription_id',
                                           p_snapshot -> 'mandate' ->> 'method', p_now) || jsonb_build_object('outcome', 'recorded');
END;
$$;
REVOKE ALL ON FUNCTION public.billing_record_payment_system(jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_record_payment_system(jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_record_payment_system(jsonb, timestamptz) IS
    '13B-04: the sync job''s payment writer (service role): the snapshot''s latest payment for the clinic whose stored subscription it names; a captured charge is invoiced once.';

CREATE FUNCTION ops.alert_rule_billing_invoice_mismatch(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH f AS (
        SELECT count(*) AS n FROM billing_internal.reconcile_findings r
         WHERE r.kind = 'invoice_mismatch' AND r.found_at > now() - make_interval(hours => coalesce((p_params ->> 'window_hours')::int, 24)))
    SELECT f.n > 0, jsonb_build_object('mismatches', f.n) FROM f
$$;
REVOKE ALL ON FUNCTION ops.alert_rule_billing_invoice_mismatch(jsonb) FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO ops.alert_rules (rule, severity, fn, cooldown_minutes, params, description) VALUES
    ('billing_invoice_mismatch', 'warn', 'ops.alert_rule_billing_invoice_mismatch', 1440, '{"window_hours": 24}',
     'A captured SaaS charge differed from the expected amount; the invoice was issued from the captured amount (SUB §14.5 step 5).');

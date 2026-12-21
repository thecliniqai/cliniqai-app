-- Migration: 000144_billing_collections.sql
-- V2-10 10-05 (D-12 to D-14; P1-33 collections register; threats T-10-04 cross-clinic read, T-10-08 register range abuse; forward-fix F-6 / E-47).
--
-- 1. public.billing_collections(p_tenant_id, p_from, p_to, p_filters, p_cursor, p_limit DEFAULT 50) returns one jsonb, or NULL: the collections register
--    in ONE STABLE INVOKER read (D-13):
--      rows         at most p_limit (1..1000) money movements of the clinic dates p_from..p_to (clinic-local days, the zone as today_board resolves it),
--                   newest first by (at, id): payments (kind 'payment', amount > 0) and refunds (kind 'refund' or 'void', amount < 0 = the money returned),
--                   each {id, kind, at, amount, method, reference, invoice_id, invoice_number, invoice_status, patient_name, doctor_id, doctor_name};
--                   doctor_name from the doctor directory (memberships.full_name of the visit's doctor), never a token's metadata.
--      next_cursor  {at, id, dir 'next'} of the page's last row when an older row matches, else null; prev_cursor {at, id, dir 'prev'} of the page's first
--                   row when a newer row matches, else null. A cursor is a keyset position (at, id), so rows inserted between two page reads never
--                   duplicate or skip a row of the pages already seen (an insert is newer than every row of a past range end, or lands on its own key).
--      totals       for the WHOLE filter (not the page): count, collected (Σ payments), refunded (Σ refunds, positive), net, and by_method {cash, upi, card}
--                   each {collected, refunded, net}.
--      invoices     only when p_filters.summary is true (the daily summary, /billing/reports; null otherwise): the bills created in the range (the other
--                   filters do not apply): count, billed (Σ total), outstanding (Σ balance of the live ones by the rule of private.invoice_balance).
--      versions     {schedule, queue, billing, settings} of clinic_versions in the SAME snapshot as the rows (an exact basis for the changed-elsewhere notice).
--      range        {from, to} as read (a NULL date answered as the clinic's today).
--    p_filters keys (each optional): method (cash|upi|card), kind (payment|refund), status (issued|paid|cancelled|void: the invoice's), doctor (uuid),
--    summary (boolean: also answer `invoices`).
--    p_from / p_to NULL: the clinic's today (clinic-local). NULL for: no session, a NULL tenant or limit, p_tenant_id that is not the session's active full clinic or a role without billing:view there
--    (public.has_permission), a reversed range or one longer than 92 days (T-10-08), a limit outside 1..1000, an unknown filter value or a malformed cursor.
--    SECURITY INVOKER: RLS applies to every table it reads (payments, invoice_refunds, invoices, patients, visits, memberships, clinic_versions).
-- 2. Indexes for the keyset: payments (tenant_id, recorded_at, id) INCLUDE (amount, payment_method, invoice_id) replaces payments (tenant_id,
--    recorded_at); invoice_refunds (tenant_id, recorded_at, id) exists (000143).
-- 3. F-6 (E-47): private.step_record_payment marks its invoice for the row-version trigger (clinicos.invoice_lines_changed, 000142) and always updates the
--    invoice row, so EVERY payment moves invoices.row_version (before: only when the status changed): a correction sheet or drawer opened before another
--    device's partial payment is refused (ROW_CHANGED). Body as 000143 printed it, only the lines marked 10-05 changed. The billing signal is unchanged
--    (one per transaction: the payment insert and the invoice update both raise `billing` through private.clinic_bump).
-- Per-migration checklist: one new public function and one private helper (STABLE INVOKER, search_path '', EXECUTE for authenticated only; the helper
-- private.collections_bill_matches checks a bill's status / doctor for the filters), one private definer step replaced (same
-- signature, ACL kept by CREATE OR REPLACE), one index added and one redundant index dropped. No table, column, policy, trigger or data change. Expand-safe.

-- 1. The collections register ------------------------------------------------------------------------------------------------------------------
-- The bill filter of the register (status and/or doctor of a movement's bill), INVOKER: RLS applies to the caller as in the register itself.
CREATE FUNCTION private.collections_bill_matches(p_tenant_id uuid, p_invoice_id uuid, p_status text, p_doctor uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1
          FROM public.invoices i
          LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
         WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id
           AND (p_status IS NULL OR i.status = p_status)
           AND (p_doctor IS NULL OR v.doctor_id = p_doctor)
    )
$$;
REVOKE ALL ON FUNCTION private.collections_bill_matches(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.collections_bill_matches(uuid, uuid, text, uuid) TO authenticated;
COMMENT ON FUNCTION private.collections_bill_matches(uuid, uuid, text, uuid) IS
    'V2-10 10-05 (000144): true when the bill p_invoice_id of p_tenant_id has status p_status (when given) and its visit''s doctor is p_doctor (when given): the register''s bill filters. STABLE INVOKER (RLS applies to the caller); EXECUTE for authenticated (public.billing_collections calls it); private is not exposed by the Data API.';

CREATE FUNCTION public.billing_collections(
    p_tenant_id uuid,
    p_from date,
    p_to date,
    p_filters jsonb DEFAULT '{}'::jsonb,
    p_cursor jsonb DEFAULT NULL,
    p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tz text;
    v_zone text;
    v_from date;
    v_to date;
    v_start timestamptz;
    v_end timestamptz;
    v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
    v_method text;
    v_kind text;
    v_status text;
    v_doctor uuid;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_versions jsonb;
    v_rows jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_older boolean;
    v_newer boolean;
    v_totals jsonb;
    v_invoices jsonb;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_limit IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'billing:view') THEN
        RETURN NULL;
    END IF;
    IF p_limit < 1 OR p_limit > 1000 THEN
        RETURN NULL;
    END IF;

    -- Filters: closed values only (anything else is refused, never ignored).
    IF jsonb_typeof(v_filters) <> 'object' THEN
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_filters) k WHERE k NOT IN ('method', 'kind', 'status', 'doctor', 'summary')) THEN
        RETURN NULL;
    END IF;
    IF v_filters ? 'summary' AND jsonb_typeof(v_filters -> 'summary') <> 'boolean' THEN
        RETURN NULL;
    END IF;
    v_method := v_filters ->> 'method';
    v_kind := v_filters ->> 'kind';
    v_status := v_filters ->> 'status';
    IF (v_method IS NOT NULL AND v_method NOT IN ('cash', 'upi', 'card'))
       OR (v_kind IS NOT NULL AND v_kind NOT IN ('payment', 'refund'))
       OR (v_status IS NOT NULL AND v_status NOT IN ('issued', 'paid', 'cancelled', 'void')) THEN
        RETURN NULL;
    END IF;
    IF v_filters ? 'doctor' THEN
        IF coalesce(v_filters ->> 'doctor', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN NULL;
        END IF;
        v_doctor := (v_filters ->> 'doctor')::uuid;
    END IF;

    -- Cursor: {at, id, dir} from a previous answer of this function.
    IF p_cursor IS NOT NULL THEN
        IF jsonb_typeof(p_cursor) <> 'object' OR coalesce(p_cursor ->> 'dir', '') NOT IN ('next', 'prev')
           OR coalesce(p_cursor ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR coalesce(p_cursor ->> 'at', '') !~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$' THEN
            RETURN NULL;
        END IF;
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The stored zone as the database resolves it (a case-insensitive IANA name, else Asia/Kolkata), as today_board and tenant_local_date read it. The
    -- clinic's own zone is tried first (pg_timezone_names reads every zone file, about 40 ms a call); the catalogue is the fallback for any other spelling.
    v_zone := CASE WHEN v_tz IN ('Asia/Kolkata', 'Asia/Calcutta') THEN v_tz END;
    IF v_zone IS NULL THEN
        SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    END IF;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    -- A NULL date is the clinic's today (the page needs no zone read of its own).
    v_from := coalesce(p_from, (now() AT TIME ZONE v_zone)::date);
    v_to := coalesce(p_to, (now() AT TIME ZONE v_zone)::date);
    -- T-10-08: a reversed range or more than 92 clinic days is refused.
    IF v_to < v_from OR v_to - v_from > 91 THEN
        RETURN NULL;
    END IF;
    v_start := v_from::timestamp AT TIME ZONE v_zone;
    v_end := (v_to + 1)::timestamp AT TIME ZONE v_zone;

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    -- Totals of the whole filter: one narrow aggregate over the range's payments and refunds (the bill's status and doctor checked only when filtered, by a
    -- correlated test that is skipped otherwise).
    SELECT jsonb_build_object(
               'count', count(*)::integer,
               'collected', coalesce(sum(m.amount) FILTER (WHERE m.amount > 0), 0),
               'refunded', coalesce(-sum(m.amount) FILTER (WHERE m.amount < 0), 0),
               'net', coalesce(sum(m.amount), 0),
               'by_method', jsonb_build_object(
                   'cash', jsonb_build_object('collected', coalesce(sum(m.amount) FILTER (WHERE m.amount > 0 AND m.method = 'cash'), 0),
                                              'refunded', coalesce(-sum(m.amount) FILTER (WHERE m.amount < 0 AND m.method = 'cash'), 0),
                                              'net', coalesce(sum(m.amount) FILTER (WHERE m.method = 'cash'), 0)),
                   'upi', jsonb_build_object('collected', coalesce(sum(m.amount) FILTER (WHERE m.amount > 0 AND m.method = 'upi'), 0),
                                             'refunded', coalesce(-sum(m.amount) FILTER (WHERE m.amount < 0 AND m.method = 'upi'), 0),
                                             'net', coalesce(sum(m.amount) FILTER (WHERE m.method = 'upi'), 0)),
                   'card', jsonb_build_object('collected', coalesce(sum(m.amount) FILTER (WHERE m.amount > 0 AND m.method = 'card'), 0),
                                              'refunded', coalesce(-sum(m.amount) FILTER (WHERE m.amount < 0 AND m.method = 'card'), 0),
                                              'net', coalesce(sum(m.amount) FILTER (WHERE m.method = 'card'), 0))))
      INTO v_totals
      FROM (
        SELECT py.amount, py.payment_method AS method, py.invoice_id
          FROM public.payments py
         WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND py.recorded_at < v_end
           AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
        UNION ALL
        SELECT -rf.amount, rf.payment_method, rf.invoice_id
          FROM public.invoice_refunds rf
         WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND rf.recorded_at < v_end
           AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
      ) m
     WHERE (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, m.invoice_id, v_status, NULL))
       AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, m.invoice_id, NULL, v_doctor));

    -- One page: the newest (or, for a previous page, the oldest) p_limit movements after the cursor, each table read in its keyset index order and
    -- stopped at the page size; then what a row shows for those rows only.
    WITH page AS (
        SELECT u.* FROM (
            (SELECT py.id, 'payment'::text AS kind, py.recorded_at AS at, py.amount AS amount, py.payment_method AS method,
                    py.reference_number AS reference, py.invoice_id
               FROM public.payments py
              WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND py.recorded_at < v_end
                AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
                AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, v_status, NULL))
                AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, NULL, v_doctor))
                AND (v_dir IS NULL OR (v_dir = 'next' AND (py.recorded_at, py.id) < (v_cur_at, v_cur_id))
                                   OR (v_dir = 'prev' AND (py.recorded_at, py.id) > (v_cur_at, v_cur_id)))
              ORDER BY CASE WHEN v_dir = 'prev' THEN py.recorded_at END ASC, CASE WHEN v_dir = 'prev' THEN py.id END ASC,
                       py.recorded_at DESC, py.id DESC
              LIMIT p_limit)
            UNION ALL
            (SELECT rf.id, rf.kind, rf.recorded_at, -rf.amount, rf.payment_method, NULL::text, rf.invoice_id
               FROM public.invoice_refunds rf
              WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND rf.recorded_at < v_end
                AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
                AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, v_status, NULL))
                AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, NULL, v_doctor))
                AND (v_dir IS NULL OR (v_dir = 'next' AND (rf.recorded_at, rf.id) < (v_cur_at, v_cur_id))
                                   OR (v_dir = 'prev' AND (rf.recorded_at, rf.id) > (v_cur_at, v_cur_id)))
              ORDER BY CASE WHEN v_dir = 'prev' THEN rf.recorded_at END ASC, CASE WHEN v_dir = 'prev' THEN rf.id END ASC,
                       rf.recorded_at DESC, rf.id DESC
              LIMIT p_limit)
        ) u
        ORDER BY CASE WHEN v_dir = 'prev' THEN u.at END ASC, CASE WHEN v_dir = 'prev' THEN u.id END ASC, u.at DESC, u.id DESC
        LIMIT p_limit
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id, 'kind', pg.kind, 'at', pg.at, 'amount', pg.amount, 'method', pg.method, 'reference', pg.reference,
               'invoice_id', pg.invoice_id, 'invoice_number', i.invoice_number, 'invoice_status', i.status,
               'patient_name', p.full_name, 'doctor_id', v.doctor_id, 'doctor_name', d.full_name) ORDER BY pg.at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.at ORDER BY pg.at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.at DESC, pg.id DESC))[1],
           (array_agg(pg.at ORDER BY pg.at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      JOIN public.invoices i ON i.tenant_id = p_tenant_id AND i.id = pg.invoice_id
      LEFT JOIN public.visits v ON v.tenant_id = p_tenant_id AND v.id = i.visit_id
      LEFT JOIN public.patients p ON p.tenant_id = p_tenant_id AND p.id = i.patient_id
      LEFT JOIN public.memberships d ON d.tenant_id = p_tenant_id AND d.user_id = v.doctor_id;

    -- Is there a newer row than the page's first, an older one than its last (the cursors offered)?
    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.payments py
             WHERE py.tenant_id = p_tenant_id AND py.recorded_at < v_end AND (py.recorded_at, py.id) > (v_first_at, v_first_id)
               AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
               AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, v_status, NULL))
               AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, NULL, v_doctor)))
          OR EXISTS (
            SELECT 1 FROM public.invoice_refunds rf
             WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at < v_end AND (rf.recorded_at, rf.id) > (v_first_at, v_first_id)
               AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
               AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, v_status, NULL))
               AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, NULL, v_doctor)));
        v_older := EXISTS (
            SELECT 1 FROM public.payments py
             WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND (py.recorded_at, py.id) < (v_last_at, v_last_id)
               AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
               AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, v_status, NULL))
               AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, py.invoice_id, NULL, v_doctor)))
          OR EXISTS (
            SELECT 1 FROM public.invoice_refunds rf
             WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND (rf.recorded_at, rf.id) < (v_last_at, v_last_id)
               AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
               AND (v_status IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, v_status, NULL))
               AND (v_doctor IS NULL OR private.collections_bill_matches(p_tenant_id, rf.invoice_id, NULL, v_doctor)));
    ELSE
        v_newer := false;
        v_older := false;
    END IF;

    -- The bills of the range (only when asked: the daily summary shows them, the register does not): the balance by the rule of private.invoice_balance (total - payments + refunds, never below 0, 0 for a cancelled or void
    -- bill), computed for the whole set in one pass (the function per bill re-applies RLS per call: 2 s on 500 bills).
    IF coalesce((v_filters ->> 'summary')::boolean, false) THEN
    WITH bills AS (
        SELECT i.id, i.total_amount, i.status
          FROM public.invoices i
         WHERE i.tenant_id = p_tenant_id AND i.created_at >= v_start AND i.created_at < v_end
    ), paid AS (
        SELECT py.invoice_id, sum(py.amount) AS amount
          FROM public.payments py
         WHERE py.tenant_id = p_tenant_id AND py.invoice_id IN (SELECT b.id FROM bills b)
         GROUP BY py.invoice_id
    ), refunded AS (
        SELECT rf.invoice_id, sum(rf.amount) AS amount
          FROM public.invoice_refunds rf
         WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id IN (SELECT b.id FROM bills b)
         GROUP BY rf.invoice_id
    )
    SELECT jsonb_build_object(
               'count', count(*)::integer,
               'billed', coalesce(sum(b.total_amount), 0),
               'outstanding', coalesce(sum(CASE WHEN b.status IN ('cancelled', 'void') THEN 0
                                                ELSE greatest(b.total_amount - coalesce(pd.amount, 0) + coalesce(rd.amount, 0), 0) END), 0))
      INTO v_invoices
      FROM bills b
      LEFT JOIN paid pd ON pd.invoice_id = b.id
      LEFT JOIN refunded rd ON rd.invoice_id = b.id;
    END IF;

    RETURN jsonb_build_object(
        'range', jsonb_build_object('from', v_from, 'to', v_to),
        'versions', v_versions,
        'rows', v_rows,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'totals', v_totals,
        'invoices', v_invoices
    );
END;
$$;
REVOKE ALL ON FUNCTION public.billing_collections(uuid, date, date, jsonb, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.billing_collections(uuid, date, date, jsonb, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.billing_collections(uuid, date, date, jsonb, jsonb, integer) IS
    $c$V2-10 10-05 (D-13, D-14): the collections register in one STABLE INVOKER read. billing:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL tenant or limit (a NULL date is the clinic's today), a reversed range or more than 92 clinic days, a limit outside 1..1000, an unknown filter key or value, a malformed cursor. Returns range, versions {schedule, queue, billing, settings} (same snapshot), rows (payments > 0 and refunds < 0 newest first by (at, id), at most p_limit: id, kind payment|refund|void, at, amount, method, reference, invoice_id, invoice_number, invoice_status, patient_name, doctor_id, doctor_name from memberships), next_cursor / prev_cursor (keyset {at, id, dir}), totals of the whole filter (count, collected, refunded, net, by_method cash|upi|card), invoices created in the range (count, billed, outstanding) when p_filters.summary is true, else null. Filters: method, kind payment|refund, status (the invoice's), doctor; summary. SECURITY INVOKER: RLS applies to every table it reads.$c$;

-- 2. Keyset indexes ------------------------------------------------------------------------------------------------------------------------------
-- Covering (amount, method, invoice): the register's totals over a range are an index-only scan (the RLS policy reads tenant_id and invoice_id).
CREATE INDEX idx_payments_tenant_recorded_id ON public.payments (tenant_id, recorded_at, id) INCLUDE (amount, payment_method, invoice_id);
DROP INDEX IF EXISTS public.idx_payments_tenant_recorded;

-- 3. F-6 (E-47): every payment moves the invoice's row_version ------------------------------------------------------------------------------------
-- private.step_record_payment: body as 000143 printed it; only the lines marked 10-05 changed.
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
    -- 10-05 (F-6, E-47): every payment moves the invoice's row_version (the 000142 marker; the update runs even when the status stays), so a screen that
    -- showed the bill before this payment is refused (ROW_CHANGED) by a correction or line command.
    PERFORM set_config('clinicos.invoice_lines_changed', v_invoice.id::text, true);
    UPDATE public.invoices SET status = v_new_status, updated_at = now() WHERE id = v_invoice.id;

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
COMMENT ON FUNCTION private.step_record_payment(uuid, uuid, numeric, text, text, text, uuid, text) IS
    'V2-07 07-02 (R-7): the payment body shared by record_payment, collect_payment and (07-03) complete_and_bill: lock the invoice, refuse a settled invoice or an overpayment, insert the payment, move the invoice to paid, audit, payment.recorded outbox. A non-null p_system_actor is the system path. The caller has checked actor, clinic and permission; no API grant. V2-10 10-05 (000144, F-6): every payment moves invoices.row_version (the clinicos.invoice_lines_changed marker and an unconditional invoice update), so a stale correction or line command is refused.';

-- Migration: 000145_review_fixes_10.sql
-- V2-10 10-06 review fixes (the one fix round; findings of the isolated and the adversarial review of V2-10).
--
-- 1. M-1 (adversarial, Medium): public.billing_collections without the per-row helper private.collections_bill_matches (a SQL function with SET
--    search_path is never inlined: called per movement it re-planned and re-applied RLS per row, 10 s on 6,000 payments with a status or doctor filter,
--    past the authenticated statement_timeout). The bill filters are now direct joins to invoices (status) and visits (doctor) in the movements' own
--    queries: the totals sum the movements per bill and method and join each bill once (only when a bill filter is set, chosen by a one-time filter on a
--    parameter), the page and the cursor probes join the bill row by its key. Same signature, answer and refusals; the helper is dropped. New filter key `totals` (boolean, default true):
--    false answers `totals` null, so the CSV export reads the whole-filter totals once (first page), not once per page.
--    Item 6 (independent, Low): the summary's bills (`invoices`, p_filters.summary) count and bill only live bills (cancelled and void excluded).
-- 2. L-3 (adversarial, Low): the invoice line commands (000142) and the correction commands (000143) require p_expected_version at the database: their
--    shared steps private.invoice_lines_open and private.invoice_correction_open raise INPUT_INVALID for a NULL version (after the claim: a replay is still
--    answered first). The DEFAULT NULL signatures stay (convention); a direct RPC without a version is refused instead of skipping the compare.
-- 3. L-2 (adversarial, Low): money goes back the way it came. refund_payment refuses a refund by a method above what that method collected net on the bill
--    (payments - refunds by that method, read under the invoice lock): REFUND_METHOD_EXCEEDS_COLLECTED (P0001). void_invoice refunds what each method
--    still holds, one invoice_refunds row per method (kind void); its p_method is accepted for the stable signature and the request hash, and is ignored.
-- 4. Item 7 (independent, Low): a live bill whose total is 0 (created at 0, or discounted or edited to 0) is `paid` (the stamp "PAID", the sheet and the
--    register badge agree). private.invoice_items_sync_invoice (the create path and the line commands) and public.set_invoice_discount apply it;
--    private.step_create_invoice answers the bill's stored status (it answered 'issued' whatever the triggers did).
-- 5. L-4(a) (adversarial, Low; forward-fix F-7): the collections CSV export is audited: `invoice.collections_export` joins the member actions
--    (private.audit_client_actions) and the metadata keys date_from, date_to, row_count, filter_keys join private.audit_metadata_keys (no PHI: the range,
--    the number of rows and the names of the filters used).
--    The function is planned per call (SET plan_cache_mode = force_custom_plan): with the filter values as constants the planner drops the unused
--    branches and the `IS NULL OR` tests; the cached generic plan measured about 1.5x slower on every filter.
-- Per-migration checklist: functions replaced with the same signatures (ACLs kept by CREATE OR REPLACE), one private helper dropped (no other caller),
-- no table, column, policy, trigger, index or data change. Expand-safe; the helper drop is the contract step of 000144's own helper.

-- 1. The collections register ------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.billing_collections(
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
SET plan_cache_mode = force_custom_plan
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
    v_bill_filter boolean;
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
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_filters) k WHERE k NOT IN ('method', 'kind', 'status', 'doctor', 'summary', 'totals')) THEN
        RETURN NULL;
    END IF;
    IF (v_filters ? 'summary' AND jsonb_typeof(v_filters -> 'summary') <> 'boolean')
       OR (v_filters ? 'totals' AND jsonb_typeof(v_filters -> 'totals') <> 'boolean') THEN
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
    v_bill_filter := v_status IS NOT NULL OR v_doctor IS NOT NULL;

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
    -- The stored zone as the database resolves it (a case-insensitive IANA name, else Asia/Kolkata), as today_board and tenant_local_date read it.
    v_zone := CASE WHEN v_tz IN ('Asia/Kolkata', 'Asia/Calcutta') THEN v_tz END;
    IF v_zone IS NULL THEN
        SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    END IF;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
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

    -- Totals of the whole filter (unless p_filters.totals is false: the CSV's later pages): the range's movements summed per bill and method (an
    -- index-only scan), then, with a bill filter, joined to their bills (and visits) once per bill. `v_bill_filter` is a parameter, so each branch's test
    -- of it is a one-time filter: the other branch is never run.
    IF coalesce((v_filters ->> 'totals')::boolean, true) THEN
    WITH mv AS (
        -- The range's movements summed per bill and method (payments > 0, refunds < 0, never mixed in one row): the bill join below reads each bill once,
        -- not once per movement.
        SELECT py.invoice_id, py.payment_method AS method, count(*) AS n, sum(py.amount) AS amount
          FROM public.payments py
         WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND py.recorded_at < v_end
           AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
         GROUP BY py.invoice_id, py.payment_method
        UNION ALL
        SELECT rf.invoice_id, rf.payment_method, count(*), -sum(rf.amount)
          FROM public.invoice_refunds rf
         WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND rf.recorded_at < v_end
           AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
         GROUP BY rf.invoice_id, rf.payment_method
    )
    SELECT jsonb_build_object(
               'count', coalesce(sum(m.n), 0)::integer,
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
        SELECT g.n, g.amount, g.method FROM mv g WHERE NOT v_bill_filter
        UNION ALL
        SELECT g.n, g.amount, g.method
          FROM mv g
          JOIN public.invoices i ON i.tenant_id = p_tenant_id AND i.id = g.invoice_id
          LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
         WHERE v_bill_filter
           AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
      ) m;
    END IF;

    -- One page: the newest (or, for a previous page, the oldest) p_limit movements after the cursor, each table read in its keyset index order joined to
    -- its bill (and visit) by key and stopped at the page size; then what a row shows for those rows only.
    WITH page AS (
        SELECT u.* FROM (
            (SELECT py.id, 'payment'::text AS kind, py.recorded_at AS at, py.amount AS amount, py.payment_method AS method,
                    py.reference_number AS reference, py.invoice_id, i.invoice_number, i.status AS invoice_status, i.patient_id, v.doctor_id
               FROM public.payments py
               JOIN public.invoices i ON i.tenant_id = py.tenant_id AND i.id = py.invoice_id
               LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
              WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND py.recorded_at < v_end
                AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
                AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
                AND (v_dir IS NULL OR (v_dir = 'next' AND (py.recorded_at, py.id) < (v_cur_at, v_cur_id))
                                   OR (v_dir = 'prev' AND (py.recorded_at, py.id) > (v_cur_at, v_cur_id)))
              ORDER BY CASE WHEN v_dir = 'prev' THEN py.recorded_at END ASC, CASE WHEN v_dir = 'prev' THEN py.id END ASC,
                       py.recorded_at DESC, py.id DESC
              LIMIT p_limit)
            UNION ALL
            (SELECT rf.id, rf.kind, rf.recorded_at, -rf.amount, rf.payment_method, NULL::text, rf.invoice_id, i.invoice_number, i.status, i.patient_id,
                    v.doctor_id
               FROM public.invoice_refunds rf
               JOIN public.invoices i ON i.tenant_id = rf.tenant_id AND i.id = rf.invoice_id
               LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
              WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND rf.recorded_at < v_end
                AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
                AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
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
               'invoice_id', pg.invoice_id, 'invoice_number', pg.invoice_number, 'invoice_status', pg.invoice_status,
               'patient_name', p.full_name, 'doctor_id', pg.doctor_id, 'doctor_name', d.full_name) ORDER BY pg.at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.at ORDER BY pg.at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.at DESC, pg.id DESC))[1],
           (array_agg(pg.at ORDER BY pg.at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      LEFT JOIN public.patients p ON p.tenant_id = p_tenant_id AND p.id = pg.patient_id
      LEFT JOIN public.memberships d ON d.tenant_id = p_tenant_id AND d.user_id = pg.doctor_id;

    -- Is there a newer row than the page's first, an older one than its last (the cursors offered)? Each probe joins the bill by key and stops at the
    -- first match.
    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.payments py
              JOIN public.invoices i ON i.tenant_id = py.tenant_id AND i.id = py.invoice_id
              LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
             WHERE py.tenant_id = p_tenant_id AND py.recorded_at < v_end AND (py.recorded_at, py.id) > (v_first_at, v_first_id)
               AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
               AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor))
          OR EXISTS (
            SELECT 1 FROM public.invoice_refunds rf
              JOIN public.invoices i ON i.tenant_id = rf.tenant_id AND i.id = rf.invoice_id
              LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
             WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at < v_end AND (rf.recorded_at, rf.id) > (v_first_at, v_first_id)
               AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
               AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor));
        v_older := EXISTS (
            SELECT 1 FROM public.payments py
              JOIN public.invoices i ON i.tenant_id = py.tenant_id AND i.id = py.invoice_id
              LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
             WHERE py.tenant_id = p_tenant_id AND py.recorded_at >= v_start AND (py.recorded_at, py.id) < (v_last_at, v_last_id)
               AND (v_kind IS NULL OR v_kind = 'payment') AND (v_method IS NULL OR py.payment_method = v_method)
               AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor))
          OR EXISTS (
            SELECT 1 FROM public.invoice_refunds rf
              JOIN public.invoices i ON i.tenant_id = rf.tenant_id AND i.id = rf.invoice_id
              LEFT JOIN public.visits v ON v.tenant_id = i.tenant_id AND v.id = i.visit_id
             WHERE rf.tenant_id = p_tenant_id AND rf.recorded_at >= v_start AND (rf.recorded_at, rf.id) < (v_last_at, v_last_id)
               AND (v_kind IS NULL OR v_kind = 'refund') AND (v_method IS NULL OR rf.payment_method = v_method)
               AND (v_status IS NULL OR i.status = v_status) AND (v_doctor IS NULL OR v.doctor_id = v_doctor));
    ELSE
        v_newer := false;
        v_older := false;
    END IF;

    -- The live bills of the range (only when asked: the daily summary): count, billed, outstanding by the rule of private.invoice_balance, set-wise.
    -- 10-06 (item 6): cancelled and void bills are not counted or billed (they were never owed).
    IF coalesce((v_filters ->> 'summary')::boolean, false) THEN
    WITH bills AS (
        SELECT i.id, i.total_amount
          FROM public.invoices i
         WHERE i.tenant_id = p_tenant_id AND i.created_at >= v_start AND i.created_at < v_end
           AND i.status NOT IN ('cancelled', 'void')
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
               'outstanding', coalesce(sum(greatest(b.total_amount - coalesce(pd.amount, 0) + coalesce(rd.amount, 0), 0)), 0))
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
COMMENT ON FUNCTION public.billing_collections(uuid, date, date, jsonb, jsonb, integer) IS
    $c$V2-10 10-05 (D-13, D-14), 10-06 (000145): the collections register in one STABLE INVOKER read. billing:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL tenant or limit (a NULL date is the clinic's today), a reversed range or more than 92 clinic days, a limit outside 1..1000, an unknown filter key or value, a malformed cursor. Returns range, versions {schedule, queue, billing, settings} (same snapshot), rows (payments > 0 and refunds < 0 newest first by (at, id), at most p_limit: id, kind payment|refund|void, at, amount, method, reference, invoice_id, invoice_number, invoice_status, patient_name, doctor_id, doctor_name from memberships), next_cursor / prev_cursor (keyset {at, id, dir}), totals of the whole filter (count, collected, refunded, net, by_method cash|upi|card; null when p_filters.totals is false), invoices: the live bills created in the range (count, billed, outstanding; cancelled and void excluded) when p_filters.summary is true, else null. Filters: method, kind payment|refund, status (the invoice's), doctor (the bill filters are joins, no per-row helper); summary; totals. SECURITY INVOKER: RLS applies to every table it reads.$c$;

DROP FUNCTION private.collections_bill_matches(uuid, uuid, text, uuid);

-- 2. L-3: the line and correction commands require the version ---------------------------------------------------------------------------------
-- private.invoice_lines_open: body as 000142, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION private.invoice_lines_open(p_tenant_id uuid, p_invoice_id uuid, p_expected_version bigint)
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
    -- 10-06 (L-3): the version is required (the caller's claim answered a replay before this step; another clinic's bill is INVOICE_NOT_FOUND first).
    IF p_expected_version IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 09E R-19: after the claim (a replay was answered) and the lock, before any write.
    IF v_inv.row_version IS DISTINCT FROM p_expected_version THEN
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
COMMENT ON FUNCTION private.invoice_lines_open(uuid, uuid, bigint) IS
    'V2-10 10-03 (000142), 10-06 (000145, L-3): the invoice line commands'' shared step: locks the invoice (FOR UPDATE), INVOICE_NOT_FOUND (P0002) outside p_tenant_id, INPUT_INVALID (P0001) for a NULL p_expected_version (required), ROW_CHANGED (P0001) when the version differs, INVOICE_LOCKED (P0001) when the invoice is not issued or any payment exists (D-4); marks the invoice for this transaction (clinicos.invoice_lines_changed) so its row_version moves. The caller has checked actor, clinic, permission and holds the claim; no API grant.';

-- private.invoice_correction_open: body as 000143, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION private.invoice_correction_open(p_tenant_id uuid, p_invoice_id uuid, p_expected_version bigint)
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
    -- 10-06 (L-3): the version is required (the caller's claim answered a replay before this step; another clinic's bill is INVOICE_NOT_FOUND first).
    IF p_expected_version IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 09E R-19: after the claim (a replay was answered) and the lock, before any write.
    IF v_inv.row_version IS DISTINCT FROM p_expected_version THEN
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
COMMENT ON FUNCTION private.invoice_correction_open(uuid, uuid, bigint) IS
    'V2-10 10-04 (000143), 10-06 (000145, L-3): the correction commands'' shared step: locks the invoice (FOR UPDATE), INVOICE_NOT_FOUND (P0002) outside p_tenant_id, INPUT_INVALID (P0001) for a NULL p_expected_version (required), ROW_CHANGED (P0001) on a stale version, INVOICE_NOT_REFUNDABLE (P0001) for a cancelled or void bill; marks the invoice for this transaction (clinicos.invoice_lines_changed) so its row_version moves with the write. The caller has checked actor, clinic, permission and holds the claim; no API grant.';

-- 3. L-2: refunds go back by the method that collected ---------------------------------------------------------------------------------------------
-- What each method holds on a bill: payments by that method minus refunds by that method (the caller holds the invoice lock).
CREATE FUNCTION private.invoice_method_held(p_tenant_id uuid, p_invoice_id uuid)
RETURNS TABLE (method text, held numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT m.method,
           coalesce((SELECT sum(py.amount) FROM public.payments py
                      WHERE py.tenant_id = p_tenant_id AND py.invoice_id = p_invoice_id AND py.payment_method = m.method), 0)
         - coalesce((SELECT sum(rf.amount) FROM public.invoice_refunds rf
                      WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id = p_invoice_id AND rf.payment_method = m.method), 0)
      FROM (VALUES (1, 'cash'), (2, 'upi'), (3, 'card')) AS m(ord, method)
     ORDER BY m.ord
$$;
REVOKE ALL ON FUNCTION private.invoice_method_held(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.invoice_method_held(uuid, uuid) IS
    'V2-10 10-06 (000145, L-2): per payment method (cash, upi, card, in that order), what the bill still holds by that method: payments minus refunds by the method. The refund cap per method and the void split; the caller (a definer command) holds the invoice lock. SECURITY INVOKER, no grant: only the definer commands call it.';

-- public.refund_payment: body as 000143, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION public.refund_payment(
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
    v_held numeric;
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
    -- 10-06 (L-2): and never above what this method collected net on the bill (cash goes back as cash), under the same lock.
    SELECT h.held INTO v_held FROM private.invoice_method_held(p_tenant_id, p_invoice_id) h WHERE h.method = p_method;
    IF p_amount > coalesce(v_held, 0) THEN
        RAISE EXCEPTION 'REFUND_METHOD_EXCEEDS_COLLECTED' USING ERRCODE = 'P0001';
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
COMMENT ON FUNCTION public.refund_payment(uuid, uuid, numeric, text, text, uuid, bigint) IS
    $c$V2-10 10-04 (D-2, D-3, D-5), 10-06 (000145, L-2, L-3): refunds p_amount (rupees, 2 decimals) of an issued or paid bill by p_method (cash, upi, card) for p_reason (closed code). billing:refund (owner, admin). Guard block, claim before the version compare, p_expected_version required (INPUT_INVALID when NULL), invoice locked, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a cancelled or void bill, REFUND_EXCEEDS_PAID when refunds would pass payments, REFUND_METHOD_EXCEEDS_COLLECTED when the refund by p_method would pass what that method collected net on the bill (both checked under the lock), AMOUNT_INVALID, METHOD_INVALID, INPUT_INVALID. One invoice_refunds row; a paid bill whose balance reappears becomes issued; the invoice's row_version moves. Audit invoice.refund. Result: invoice_correction_result, refund_id, refund_amount, versions.$c$;

-- public.void_invoice: body as 000143, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION public.void_invoice(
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
    v_first_refund_id uuid;
    v_refund numeric := 0;
    v_left numeric;
    v_part numeric;
    v_methods text[] := ARRAY[]::text[];
    v_held record;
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
    -- 10-06 (L-2): p_method is ignored (each method's money goes back by that method); a given value is still one of the methods.
    IF p_method IS NOT NULL AND p_method NOT IN ('cash', 'upi', 'card') THEN
        RAISE EXCEPTION 'METHOD_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(p_tenant_id, p_client_request_id, 'public.void_invoice',
                                      private.command_request_hash(jsonb_build_object('invoice', p_invoice_id, 'reason', p_reason, 'method', p_method)));
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    v_inv := private.invoice_correction_open(p_tenant_id, p_invoice_id, p_expected_version);

    -- D-3: everything still held is refunded (a partly refunded bill refunds only the rest), read under the lock. 10-06 (L-2): one row per method that
    -- still holds money, by that method, together exactly the bill's net paid.
    SELECT b.* INTO v_bal FROM private.invoice_balance(p_invoice_id) b;
    IF v_bal.net_paid > 0 THEN
        v_left := v_bal.net_paid;
        FOR v_held IN SELECT h.method, h.held FROM private.invoice_method_held(p_tenant_id, p_invoice_id) h WHERE h.held > 0 LOOP
            EXIT WHEN v_left <= 0;
            v_part := least(v_held.held, v_left);
            -- invoice_refunds is unique on (tenant, command_id): the first row carries the request id (a one-method void is as before), each further
            -- row an id derived from the request id and its method (deterministic: one row per command and method).
            v_refund_id := private.step_record_refund(p_tenant_id, p_invoice_id, v_part, v_held.method, p_reason, 'void',
                                                      CASE WHEN v_first_refund_id IS NULL THEN p_client_request_id
                                                           ELSE md5(p_client_request_id::text || ':void:' || v_held.method)::uuid END);
            v_first_refund_id := coalesce(v_first_refund_id, v_refund_id);
            v_methods := v_methods || v_held.method;
            v_refund := v_refund + v_part;
            v_left := v_left - v_part;
        END LOOP;
    END IF;

    UPDATE public.invoices i SET status = 'void', updated_at = now() WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_correction_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.void', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'refund_id', v_first_refund_id, 'amount', v_refund,
                                                         'payment_method', CASE WHEN v_first_refund_id IS NULL THEN NULL ELSE array_to_string(v_methods, ',') END,
                                                         'reason', p_reason, 'old_status', v_inv.status, 'new_status', 'void'));
    v_result := v_result || jsonb_build_object('refund_id', v_first_refund_id, 'refund_amount', v_refund);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
COMMENT ON FUNCTION public.void_invoice(uuid, uuid, text, text, uuid, bigint) IS
    $c$V2-10 10-04 (D-3, D-5), 10-06 (000145, L-2, L-3): voids an issued or paid bill: everything still held (net of earlier refunds) is refunded, one invoice_refunds row (kind void) per method that still holds money, by that method (p_method is ignored; a given value must be cash, upi or card: METHOD_INVALID), then the status is void; the visit can be billed again. billing:refund (owner, admin). p_reason closed code. Guard block, claim before the version compare, p_expected_version required (INPUT_INVALID when NULL), invoice locked, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a cancelled or void bill. Audit invoice.void (payment_method: the methods refunded, comma-separated). Result: invoice_correction_result, refund_id (the first refund row; null when nothing was held), refund_amount (the total), versions.$c$;

-- 4. Item 7: a live bill at 0 is paid --------------------------------------------------------------------------------------------------------------
-- private.invoice_items_sync_invoice: body as 000143 printed it, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION private.invoice_items_sync_invoice()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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
$$;

-- public.set_invoice_discount: body as 000142, only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION public.set_invoice_discount(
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

    -- 10-06 (item 7): a bill discounted to 0 is paid (nothing is owed; lines_open admitted an issued bill with no payment).
    UPDATE public.invoices i
       SET discount = p_discount,
           total_amount = i.subtotal - p_discount + i.tax,
           status = CASE WHEN i.subtotal - p_discount + i.tax = 0 THEN 'paid' ELSE i.status END,
           updated_at = now()
     WHERE i.tenant_id = p_tenant_id AND i.id = p_invoice_id;

    v_result := private.invoice_lines_result(p_tenant_id, p_invoice_id);
    PERFORM private.log_command_audit(p_tenant_id, 'invoice.discount_set', 'invoice', p_invoice_id,
                                      jsonb_build_object('invoice_number', v_inv.invoice_number, 'discount', p_discount,
                                                         'total_amount', v_result -> 'total_amount'));
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$$;
COMMENT ON FUNCTION public.set_invoice_discount(uuid, uuid, numeric, uuid, bigint) IS
    $c$V2-10 10-03 (D-4), 10-06 (000145, item 7, L-3): sets the discount of an issued invoice with no payment (0 <= discount <= subtotal: DISCOUNT_EXCEEDS_SUBTOTAL); a total of 0 makes the bill paid. billing:collect. Guard block, claim (replay before the version compare), p_expected_version required (INPUT_INVALID when NULL), invoice locked FOR UPDATE, ROW_CHANGED on a stale version, INVOICE_LOCKED once any payment exists or the invoice is not issued. Audit invoice.discount_set. Result: the invoice header (invoice_lines_result), versions.$c$;

-- private.step_create_invoice: body as the live definition (000140), only the lines marked 10-06 changed.
CREATE OR REPLACE FUNCTION private.step_create_invoice(p_tenant_id uuid, p_visit_id uuid, p_items jsonb, p_discount numeric, p_tax numeric)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_visit RECORD;
    v_inv RECORD;
    v_items jsonb;
    v_number text;
    v_invoice_id uuid;
    v_subtotal numeric;
    v_discount numeric;
    v_tax numeric;
    v_total numeric;
    v_status text;
BEGIN
    -- The visit is the aggregate root: commands on one visit run one after the other (NO KEY UPDATE conflicts with itself
    -- but not with the key-share locks other rows take on the visit).
    SELECT v.id, v.patient_id, v.status INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    -- One live (not cancelled, not void) invoice per visit (invoices_one_live_per_visit, 000140): it is returned, nothing is written.
    SELECT i.id, i.invoice_number, i.status, i.total_amount INTO v_inv
      FROM public.invoices i
     WHERE i.tenant_id = p_tenant_id AND i.visit_id = p_visit_id AND i.status NOT IN ('cancelled', 'void')
       FOR UPDATE;
    IF FOUND THEN
        RETURN jsonb_build_object(
            'invoice_id', v_inv.id, 'invoice_number', v_inv.invoice_number, 'status', v_inv.status,
            'total_amount', v_inv.total_amount, 'existing', true
        );
    END IF;

    -- D-8 (10-01): no new bill for a visit that was cancelled or marked no-show.
    IF v_visit.status IN ('cancelled', 'no_show') THEN
        RAISE EXCEPTION 'VISIT_NOT_BILLABLE' USING ERRCODE = 'P0001';
    END IF;

    v_items := private.invoice_items_normalize(p_items);
    v_discount := round(COALESCE(p_discount, 0), 2);
    v_tax := round(COALESCE(p_tax, 0), 2);
    IF v_discount < 0 OR v_discount >= 100000000 OR v_tax < 0 OR v_tax >= 100000000 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT COALESCE(sum(round(x.unit_price * x.quantity, 2)), 0) INTO v_subtotal
      FROM jsonb_to_recordset(v_items) AS x(unit_price numeric, quantity integer);
    -- 10-01: discount <= subtotal (invoices_discount_within_subtotal); refused here with a validation reason.
    IF v_discount > v_subtotal THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_total := v_subtotal - v_discount + v_tax;
    IF v_total >= 100000000 THEN
        RAISE EXCEPTION 'INVOICE_TOTAL_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 10-01 (D-6): the number comes from the clinic's FY counter, taken as late as possible (the counter row stays locked
    -- until commit); a failure here or later rolls the increment back with the rest of the command.
    v_number := private.next_invoice_number(p_tenant_id);

    INSERT INTO public.invoices (tenant_id, visit_id, patient_id, invoice_number, subtotal, discount, tax, total_amount, status)
    VALUES (p_tenant_id, p_visit_id, v_visit.patient_id, v_number, v_subtotal, v_discount, v_tax, v_total, 'issued')
    RETURNING id INTO v_invoice_id;

    -- The invoice_items triggers (000072/000075) recompute subtotal and total from these rows (10-06: without the 0-is-paid rule until the last line).
    PERFORM set_config('clinicos.invoice_creating', v_invoice_id::text, true);
    INSERT INTO public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
    SELECT p_tenant_id, v_invoice_id, e.value ->> 'item_type', e.value ->> 'description',
           (e.value ->> 'unit_price')::numeric, (e.value ->> 'quantity')::integer,
           round((e.value ->> 'unit_price')::numeric * (e.value ->> 'quantity')::integer, 2)
      FROM jsonb_array_elements(v_items) WITH ORDINALITY AS e(value, ord)
     ORDER BY e.ord;
    PERFORM set_config('clinicos.invoice_creating', '', true);
    -- 10-06 (item 7): a bill created at 0 is paid (nothing is owed).
    UPDATE public.invoices i SET status = 'paid', updated_at = now()
     WHERE i.tenant_id = p_tenant_id AND i.id = v_invoice_id AND i.status = 'issued' AND i.total_amount = 0;

    PERFORM private.log_command_audit(p_tenant_id, 'invoice.create', 'invoice', v_invoice_id,
                             jsonb_build_object('invoice_number', v_number, 'total_amount', v_total));

    -- 10-06 (item 7): the stored status (a bill at 0 is paid), not a literal.
    SELECT i.status INTO v_status FROM public.invoices i WHERE i.tenant_id = p_tenant_id AND i.id = v_invoice_id;
    RETURN jsonb_build_object(
        'invoice_id', v_invoice_id, 'invoice_number', v_number, 'status', v_status,
        'total_amount', v_total, 'existing', false
    );
END;
$$;

-- 5. L-4(a): the collections export is audited ------------------------------------------------------------------------------------------------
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
        'diagnosis.update_note', 'invoice.collections_export', 'invoice.generate_receipt_pdf',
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

COMMENT ON FUNCTION private.audit_client_actions() IS
    'The actions public.log_audit accepts from a signed-in member (parity: lib/audit/audit.ts AUDIT_ACTIONS without the reserved prefixes, plus the two bound DPDP events; tests/audit/log-audit-allowlist.spec.ts). V2-08 08-06a (S-5): appointment.cancel, appointment.reschedule, queue.transition, visit.status_update and visit.create are no longer accepted; their writers are the commands (private.log_command_audit) and the API-key path (audit_logs insert by the service client). V2-09a 000109: prescription.pdf_integrity_failed (a served sealed Rx PDF whose bytes did not match the stored SHA-256). V2-09b 000112: consultation.draft_save is written by save_consultation_draft only, and follow_up.record is gone with the app-side follow-up writer. V2-09c 000117: prescription.item_add and prescription.item_remove are gone with the app-side Rx writers; prescription.lines_change is written by change_prescription only. V2-10 000142: invoice.item_add and invoice.item_remove are gone with the app-side invoice line writers; the line commands write them (and invoice.item_update, invoice.discount_set) through private.log_command_audit. V2-10 000145: invoice.collections_export (the collections CSV export, written by the export route with the range, row count and filter names).';

CREATE OR REPLACE FUNCTION private.audit_metadata_keys()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'added', 'allergies_count', 'allergy_overrides', 'amendment_reason', 'amount', 'conflict_overwrite', 'coded_count', 'consent_type', 'correlation_id',
        'date_from', 'date_to', 'diagnoses_added', 'discount', 'dose_form', 'draft_version', 'erased_at',
        'fields_changed', 'filter_keys',
        'follow_up_date', 'format', 'invoice_id', 'invoice_number', 'is_chronic', 'is_custom', 'is_initial_grant',
        'is_overbooked', 'item_id', 'items_count', 'late_arrival', 'letterhead_mode', 'line_total', 'new_scheduled_at', 'new_status',
        'old_scheduled_at', 'old_status', 'origin_type',
        'patient_consents_history_sharing', 'payment_method', 'priority', 'promoted_from_waitlist_id',
        'promoted_visit_id', 'reason', 'referral_type', 'refund_id', 'removed', 'retention_policy', 'revision_number', 'row_count', 'sha256', 'skipped',
        'specialty', 'status',
        'storage_path', 'target_date', 'target_tenant_id', 'template_name', 'token_number', 'total_amount', 'updated', 'urgency',
        'version', 'view_context'
    ]::TEXT[];
$$;
COMMENT ON FUNCTION private.audit_metadata_keys() IS
    'The metadata keys an audit row may carry (public.log_audit, private.log_command_audit; parity: lib/audit/audit.ts AUDIT_METADATA_KEYS). V2-10 000142: item_id, line_total, discount (the invoice line commands); 000143: amount, refund_id; 000145: date_from, date_to, row_count, filter_keys (the collections export: the range, the row count and the names of the filters, no PHI).';

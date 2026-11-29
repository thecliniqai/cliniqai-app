-- Migration: 000151_registers.sql
-- V2-11 11-01 (D-1, D-2; P2-05 paginated registers with URL filters; threat T-11-01 register reads and search).
--
-- Three register reads, each ONE STABLE SECURITY INVOKER call answering one keyset page (lib/pagination/keyset.ts, V2-10 10-05), or NULL:
--   public.patients_page(p_tenant_id, p_q, p_filters, p_cursor, p_limit)        patients:view
--   public.visits_page(p_tenant_id, p_filters, p_cursor, p_limit)               appointments:view
--   public.referrals_page(p_tenant_id, p_direction, p_filters, p_cursor, p_limit) consultations:view (the referrals table's own SELECT permission)
-- Common rules:
--   * NULL for: no session, a NULL tenant or limit, a limit below 1, p_tenant_id that is not the session's active full clinic or a role without the
--     permission there (public.has_permission), an unknown filter key or value, a malformed cursor. A limit above 100 is capped at 100 (T-11-01).
--   * Rows newest first by a keyset (at, id); next_cursor {at, id, dir 'next'} of the page's last row when an older row matches, prev_cursor
--     {at, id, dir 'prev'} of its first row when a newer one matches. Rows inserted between two page reads never repeat or skip a row already seen.
--   * total: the matching rows counted up to 1,000 (D-1: an exact count of a large table costs a scan), total_capped true when more match ("1,000+").
--   * Search (D-2, the rules of public.search_patients): LIKE wildcards and filter punctuation are spaces; a query with letters matches the patient's name
--     (substring) or ABHA id; a query of digits only (3 or more) matches the mobile number. A shorter query (under 2 letters and under 3 digits) is no
--     filter. Search never reads a clinical field (diagnoses, notes, reasons, allergies).
--   * Fields are the narrowest the screen shows; clinical parts are answered only for the roles that hold their permission (diagnoses:
--     consultations:view; prescription: prescriptions:view) and RLS applies to every table read (SECURITY INVOKER), e.g. a doctor reads only the
--     invoices of their own visits, as before.
-- 1. private.register_cursor_ok(jsonb): the cursor shape check shared by the three reads (IMMUTABLE, no table).
-- 2. private.register_query(text): the search normalisation shared by the three reads (IMMUTABLE, no table).
-- 3. public.patients_page: the patient directory (not deleted, not erased), newest registration first by (created_at, id). p_filters takes no key yet.
-- 4. public.visits_page: the clinic visits register by (created_at, id) newest first, filters as the old service read them (features/visits/service.ts,
--    getClinicVisitsRegister): preset today|yesterday|last_7_days|this_month|custom (clinic days in the clinic's zone; custom with start/end, at most
--    366 days, not reversed), doctor (uuid), status, specialty, search (the patient). metrics of the WHOLE filter: total, completed, in_consultation,
--    waiting, billed (Σ total of the visits' invoices the caller may read). versions {schedule, queue, billing, settings} in the same snapshot.
-- 5. public.referrals_page: outbound (this clinic's referrals) or inbound (sent to this clinic) by (sent_at, id) newest first; filters status, urgency,
--    q (the patient for outbound; the specialist name, facility and specialty either way). The tab counts (each capped at 1,000) and the clinic's
--    referral directory opt-in (R-35) come with the page. Inbound rows carry the sender clinic's name and phone (public.referral_source_clinics) and the
--    consented history snapshot only when the patient consented; never the sender clinic's patient record.
-- 6. Keyset indexes: patients (tenant_id, created_at, id) for live rows; visits (tenant_id, created_at, id); referrals (tenant_id, sent_at, id) and
--    (target_tenant_id, sent_at, id).
-- Per-migration checklist: three new public functions (STABLE INVOKER, search_path '', planned per call, EXECUTE for authenticated only), two private
-- IMMUTABLE helpers (EXECUTE for authenticated only; private is not exposed by the Data API), four indexes. No table, column, policy, trigger or data
-- change. Expand-safe.

-- 1. Cursor shape ------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.register_cursor_ok(p_cursor jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT p_cursor IS NULL
        OR (jsonb_typeof(p_cursor) = 'object'
            AND coalesce(p_cursor ->> 'dir', '') IN ('next', 'prev')
            AND coalesce(p_cursor ->> 'id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND coalesce(p_cursor ->> 'at', '') ~ '^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$')
$$;
REVOKE ALL ON FUNCTION private.register_cursor_ok(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.register_cursor_ok(jsonb) TO authenticated;
COMMENT ON FUNCTION private.register_cursor_ok(jsonb) IS
    'V2-11 11-01 (000151): true when p_cursor is NULL or a keyset cursor {at (timestamp with zone), id (uuid), dir next|prev} as the register reads answer it.';

-- 2. Search normalisation -----------------------------------------------------------------------------------------------------------------------------
-- q: the cleaned query when it has 2 letters or more (a name or ABHA query), else NULL; digits: the digits when the query has no letter and 3 digits or
-- more (a mobile query), else NULL. Both NULL: no search.
CREATE FUNCTION private.register_query(p_q text, OUT q text, OUT digits text)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_q text;
    v_alpha integer;
    v_digits text;
BEGIN
    IF p_q IS NULL THEN
        RETURN;
    END IF;
    v_q := btrim(regexp_replace(regexp_replace(left(p_q, 100), '[,()%_*\\]', ' ', 'g'), '\s+', ' ', 'g'));
    v_alpha := char_length(regexp_replace(v_q, '[^[:alpha:]]', '', 'g'));
    v_digits := CASE WHEN v_alpha = 0 THEN regexp_replace(v_q, '\D', '', 'g') ELSE '' END;
    IF v_alpha >= 2 THEN
        q := v_q;
    ELSIF char_length(v_digits) >= 3 THEN
        digits := v_digits;
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.register_query(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.register_query(text) TO authenticated;
COMMENT ON FUNCTION private.register_query(text) IS
    'V2-11 11-01 (000151): register search normalisation (the public.search_patients rules): q = the cleaned query when it has 2+ letters, digits = its digits when it has no letter and 3+ digits; both NULL = no search.';

-- 3. Patients ----------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.patients_page(
    p_tenant_id uuid,
    p_q text DEFAULT NULL,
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
    v_limit integer;
    v_q text;
    v_digits text;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_rows jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_newer boolean := false;
    v_older boolean := false;
    v_count integer;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'patients:view') THEN
        RETURN NULL;
    END IF;
    v_limit := least(p_limit, 100);
    IF p_filters IS NOT NULL AND (jsonb_typeof(p_filters) <> 'object' OR p_filters <> '{}'::jsonb) THEN
        RETURN NULL;
    END IF;
    IF NOT private.register_cursor_ok(p_cursor) THEN
        RETURN NULL;
    END IF;
    IF p_cursor IS NOT NULL THEN
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;
    SELECT r.q, r.digits INTO v_q, v_digits FROM private.register_query(p_q) r;

    WITH page AS (
        SELECT p.id, p.full_name, p.phone, p.age, p.sex, p.abha_id, p.created_at
          FROM public.patients p
         WHERE p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL
           AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
           AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')
           AND (v_dir IS NULL OR (v_dir = 'next' AND (p.created_at, p.id) < (v_cur_at, v_cur_id))
                              OR (v_dir = 'prev' AND (p.created_at, p.id) > (v_cur_at, v_cur_id)))
         ORDER BY CASE WHEN v_dir = 'prev' THEN p.created_at END ASC, CASE WHEN v_dir = 'prev' THEN p.id END ASC,
                  p.created_at DESC, p.id DESC
         LIMIT v_limit
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id, 'full_name', pg.full_name, 'phone', pg.phone, 'age', pg.age, 'sex', pg.sex, 'abha_id', pg.abha_id,
               'created_at', pg.created_at) ORDER BY pg.created_at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.created_at ORDER BY pg.created_at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.created_at DESC, pg.id DESC))[1],
           (array_agg(pg.created_at ORDER BY pg.created_at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.created_at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg;

    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.patients p
             WHERE p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL
               AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
               AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')
               AND (p.created_at, p.id) > (v_first_at, v_first_id));
        v_older := EXISTS (
            SELECT 1 FROM public.patients p
             WHERE p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL
               AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
               AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')
               AND (p.created_at, p.id) < (v_last_at, v_last_id));
    END IF;

    SELECT count(*)::integer INTO v_count FROM (
        SELECT 1 FROM public.patients p
         WHERE p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL
           AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
           AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')
         LIMIT 1001) c;

    RETURN jsonb_build_object(
        'rows', v_rows,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'total', least(v_count, 1000),
        'total_capped', v_count > 1000,
        'searched', v_q IS NOT NULL OR v_digits IS NOT NULL
    );
END;
$$;
REVOKE ALL ON FUNCTION public.patients_page(uuid, text, jsonb, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.patients_page(uuid, text, jsonb, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.patients_page(uuid, text, jsonb, jsonb, integer) IS
    $c$V2-11 11-01 (D-1, D-2): the patient directory in one STABLE INVOKER read. patients:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL tenant or limit, a limit below 1, any filter key, a malformed cursor. A limit above 100 is capped at 100. Returns rows (id, full_name, phone, age, sex, abha_id, created_at; not deleted, not erased; newest registration first by (created_at, id)), next_cursor / prev_cursor (keyset {at, id, dir}), total (at most 1,000) and total_capped, searched. p_q: name or ABHA (2+ letters, substring) or mobile digits (3+ digits, no letter); a shorter query is no filter. SECURITY INVOKER: RLS applies.$c$;

-- 4. Visits ------------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.visits_page(
    p_tenant_id uuid,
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
    v_limit integer;
    v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
    v_preset text;
    v_doctor uuid;
    v_status text;
    v_specialty text;
    v_q text;
    v_digits text;
    v_search boolean;
    v_tz text;
    v_zone text;
    v_today date;
    v_from date;
    v_to date;
    v_start timestamptz;
    v_end timestamptz;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_clinical boolean;
    v_rx boolean;
    v_versions jsonb;
    v_metrics jsonb;
    v_rows jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_newer boolean := false;
    v_older boolean := false;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_limit IS NULL OR p_limit < 1 THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:view') THEN
        RETURN NULL;
    END IF;
    v_limit := least(p_limit, 100);

    -- Filters: closed keys and values only (anything else is refused, never ignored).
    IF jsonb_typeof(v_filters) <> 'object' THEN
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_filters) k WHERE k NOT IN ('preset', 'start', 'end', 'doctor', 'status', 'specialty', 'search')) THEN
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_each(v_filters) e WHERE jsonb_typeof(e.value) <> 'string') THEN
        RETURN NULL;
    END IF;
    v_preset := coalesce(v_filters ->> 'preset', 'today');
    v_status := v_filters ->> 'status';
    v_specialty := v_filters ->> 'specialty';
    IF v_preset NOT IN ('today', 'yesterday', 'last_7_days', 'this_month', 'custom')
       OR (v_status IS NOT NULL AND v_status NOT IN ('booked', 'confirmed', 'waiting', 'in_consultation', 'completed', 'cancelled', 'no_show'))
       OR (v_specialty IS NOT NULL AND v_specialty NOT IN ('general_physician', 'dental', 'pediatrics')) THEN
        RETURN NULL;
    END IF;
    IF v_filters ? 'doctor' THEN
        IF (v_filters ->> 'doctor') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RETURN NULL;
        END IF;
        v_doctor := (v_filters ->> 'doctor')::uuid;
    END IF;
    IF (v_filters ? 'start' AND (v_filters ->> 'start') !~ '^\d{4}-\d{2}-\d{2}$')
       OR (v_filters ? 'end' AND (v_filters ->> 'end') !~ '^\d{4}-\d{2}-\d{2}$') THEN
        RETURN NULL;
    END IF;
    IF NOT private.register_cursor_ok(p_cursor) THEN
        RETURN NULL;
    END IF;
    IF p_cursor IS NOT NULL THEN
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;
    SELECT r.q, r.digits INTO v_q, v_digits FROM private.register_query(v_filters ->> 'search') r;
    v_search := v_q IS NOT NULL OR v_digits IS NOT NULL;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The stored zone as today_board and billing_collections resolve it (the clinic's own zone first: pg_timezone_names reads every zone file).
    v_zone := CASE WHEN v_tz IN ('Asia/Kolkata', 'Asia/Calcutta') THEN v_tz END;
    IF v_zone IS NULL THEN
        SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    END IF;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_today := (now() AT TIME ZONE v_zone)::date;
    -- Clinic days of the preset (computeDateRange, features/visits/schema.ts); a custom range without a start or an end is today (as before).
    IF v_preset = 'today' THEN
        v_from := v_today; v_to := v_today;
    ELSIF v_preset = 'yesterday' THEN
        v_from := v_today - 1; v_to := v_today - 1;
    ELSIF v_preset = 'last_7_days' THEN
        v_from := v_today - 6; v_to := v_today;
    ELSIF v_preset = 'this_month' THEN
        v_from := date_trunc('month', v_today)::date; v_to := (date_trunc('month', v_today) + interval '1 month')::date - 1;
    ELSE
        BEGIN
            v_from := coalesce((v_filters ->> 'start')::date, v_today);
            v_to := coalesce((v_filters ->> 'end')::date, v_today);
        EXCEPTION WHEN others THEN
            RETURN NULL;
        END;
    END IF;
    IF v_to < v_from OR v_to - v_from > 365 THEN
        RETURN NULL;
    END IF;
    v_start := v_from::timestamp AT TIME ZONE v_zone;
    v_end := (v_to + 1)::timestamp AT TIME ZONE v_zone;

    v_clinical := public.has_permission(p_tenant_id, 'consultations:view');
    v_rx := public.has_permission(p_tenant_id, 'prescriptions:view');

    SELECT CASE WHEN count(*) = 4 THEN jsonb_object_agg(cv.domain, cv.version) END
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id;

    -- Metrics of the whole filter (bounded by the range: at most 366 clinic days): one pass over the visits, then the bills of those visits.
    WITH f AS MATERIALIZED (
        SELECT v.id, v.status
          FROM public.visits v
         WHERE v.tenant_id = p_tenant_id AND v.created_at >= v_start AND v.created_at < v_end
           AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
           AND (v_status IS NULL OR v.status = v_status)
           AND (v_specialty IS NULL OR v.specialty = v_specialty)
           AND (NOT v_search OR v.patient_id IN (
                SELECT p.id FROM public.patients p
                 WHERE p.tenant_id = p_tenant_id
                   AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
                   AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')))
    ), counts AS (
        SELECT count(*)::integer AS total,
               (count(*) FILTER (WHERE f.status = 'completed'))::integer AS completed,
               (count(*) FILTER (WHERE f.status = 'in_consultation'))::integer AS in_consultation,
               (count(*) FILTER (WHERE f.status = 'waiting'))::integer AS waiting
          FROM f
    )
    SELECT jsonb_build_object(
               'total', c.total, 'completed', c.completed, 'in_consultation', c.in_consultation, 'waiting', c.waiting,
               'billed', (SELECT coalesce(sum(i.total_amount), 0) FROM public.invoices i
                           WHERE i.tenant_id = p_tenant_id AND i.visit_id IN (SELECT f.id FROM f)))
      INTO v_metrics
      FROM counts c;

    WITH page AS (
        SELECT v.id, v.created_at, v.scheduled_at, v.status, v.origin_type, v.specialty, v.reason_for_visit, v.patient_id, v.doctor_id
          FROM public.visits v
         WHERE v.tenant_id = p_tenant_id AND v.created_at >= v_start AND v.created_at < v_end
           AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
           AND (v_status IS NULL OR v.status = v_status)
           AND (v_specialty IS NULL OR v.specialty = v_specialty)
           AND (NOT v_search OR v.patient_id IN (
                SELECT p.id FROM public.patients p
                 WHERE p.tenant_id = p_tenant_id
                   AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
                   AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%')))
           AND (v_dir IS NULL OR (v_dir = 'next' AND (v.created_at, v.id) < (v_cur_at, v_cur_id))
                              OR (v_dir = 'prev' AND (v.created_at, v.id) > (v_cur_at, v_cur_id)))
         ORDER BY CASE WHEN v_dir = 'prev' THEN v.created_at END ASC, CASE WHEN v_dir = 'prev' THEN v.id END ASC,
                  v.created_at DESC, v.id DESC
         LIMIT v_limit
    ), inv AS (
        -- The visit's latest bill the caller may read (RLS: billing:view, or a doctor's own visit).
        SELECT DISTINCT ON (i.visit_id) i.visit_id, i.id, i.invoice_number, i.total_amount, i.status
          FROM public.invoices i
         WHERE i.tenant_id = p_tenant_id AND i.visit_id IN (SELECT pg.id FROM page pg)
         ORDER BY i.visit_id, i.created_at DESC, i.id DESC
    ), bal AS (
        -- Net paid per bill in one aggregate (the rule of private.invoice_balance: Σ payments - Σ refunds).
        SELECT m.invoice_id, sum(m.amount) AS paid
          FROM (SELECT py.invoice_id, py.amount FROM public.payments py
                 WHERE py.tenant_id = p_tenant_id AND py.invoice_id IN (SELECT inv.id FROM inv)
                UNION ALL
                SELECT rf.invoice_id, -rf.amount FROM public.invoice_refunds rf
                 WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id IN (SELECT inv.id FROM inv)) m
         GROUP BY m.invoice_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id,
               'at', pg.created_at,
               'scheduled_at', pg.scheduled_at,
               'status', pg.status,
               'origin_type', pg.origin_type,
               'specialty', pg.specialty,
               'reason', pg.reason_for_visit,
               'token', (SELECT qt.token_number FROM public.queue_tokens qt
                          WHERE qt.tenant_id = p_tenant_id AND qt.visit_id = pg.id ORDER BY qt.date DESC LIMIT 1),
               'patient', jsonb_build_object('id', pg.patient_id, 'full_name', p.full_name, 'phone', p.phone, 'age', p.age, 'sex', p.sex),
               'doctor', jsonb_build_object('id', pg.doctor_id, 'full_name', d.full_name, 'specialty', d.default_specialty),
               'diagnoses', CASE WHEN v_clinical THEN (
                   SELECT coalesce(jsonb_agg(cd.diagnosis_name ORDER BY cd.created_at, cd.id), '[]'::jsonb)
                     FROM public.consultation_diagnoses cd
                    WHERE cd.tenant_id = p_tenant_id AND cd.visit_id = pg.id) END,
               'prescription', CASE WHEN v_rx THEN (
                   SELECT jsonb_build_object('id', rx.id, 'signed', rx.signed_at IS NOT NULL,
                                             'items', (SELECT count(*)::integer FROM public.prescription_items pi
                                                        WHERE pi.tenant_id = p_tenant_id AND pi.prescription_id = rx.id))
                     FROM public.prescriptions rx
                    WHERE rx.tenant_id = p_tenant_id AND rx.visit_id = pg.id
                    ORDER BY (rx.status = 'active') DESC, rx.version DESC
                    LIMIT 1) END,
               'invoice', CASE WHEN inv.id IS NOT NULL THEN jsonb_build_object(
                   'id', inv.id, 'number', inv.invoice_number, 'status', inv.status, 'total', inv.total_amount,
                   'balance', CASE WHEN inv.status IN ('cancelled', 'void') THEN 0
                                   ELSE greatest(inv.total_amount - coalesce(bal.paid, 0), 0) END) END
           ) ORDER BY pg.created_at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.created_at ORDER BY pg.created_at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.created_at DESC, pg.id DESC))[1],
           (array_agg(pg.created_at ORDER BY pg.created_at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.created_at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      LEFT JOIN public.patients p ON p.tenant_id = p_tenant_id AND p.id = pg.patient_id
      LEFT JOIN public.memberships d ON d.tenant_id = p_tenant_id AND d.user_id = pg.doctor_id
      LEFT JOIN inv ON inv.visit_id = pg.id
      LEFT JOIN bal ON bal.invoice_id = inv.id;

    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.visits v
             WHERE v.tenant_id = p_tenant_id AND v.created_at < v_end AND (v.created_at, v.id) > (v_first_at, v_first_id)
               AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
               AND (v_status IS NULL OR v.status = v_status)
               AND (v_specialty IS NULL OR v.specialty = v_specialty)
               AND (NOT v_search OR v.patient_id IN (
                    SELECT p.id FROM public.patients p
                     WHERE p.tenant_id = p_tenant_id
                       AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
                       AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%'))));
        v_older := EXISTS (
            SELECT 1 FROM public.visits v
             WHERE v.tenant_id = p_tenant_id AND v.created_at >= v_start AND (v.created_at, v.id) < (v_last_at, v_last_id)
               AND (v_doctor IS NULL OR v.doctor_id = v_doctor)
               AND (v_status IS NULL OR v.status = v_status)
               AND (v_specialty IS NULL OR v.specialty = v_specialty)
               AND (NOT v_search OR v.patient_id IN (
                    SELECT p.id FROM public.patients p
                     WHERE p.tenant_id = p_tenant_id
                       AND (v_q IS NULL OR p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%')
                       AND (v_digits IS NULL OR p.phone LIKE '%' || v_digits || '%'))));
    END IF;

    RETURN jsonb_build_object(
        'range', jsonb_build_object('from', v_from, 'to', v_to),
        'versions', v_versions,
        'metrics', v_metrics,
        'rows', v_rows,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'total', least((v_metrics ->> 'total')::integer, 1000),
        'total_capped', (v_metrics ->> 'total')::integer > 1000
    );
END;
$$;
REVOKE ALL ON FUNCTION public.visits_page(uuid, jsonb, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.visits_page(uuid, jsonb, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.visits_page(uuid, jsonb, jsonb, integer) IS
    $c$V2-11 11-01 (D-1, D-2): the clinic visits register in one STABLE INVOKER read. appointments:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL tenant or limit, a limit below 1, an unknown filter key or value, a non-string filter value, a reversed custom range or one over 366 clinic days, a malformed cursor. A limit above 100 is capped at 100. Filters: preset today|yesterday|last_7_days|this_month|custom (clinic days; custom with start/end YYYY-MM-DD), doctor (uuid), status, specialty, search (the patient's name, ABHA or mobile digits). Returns range, versions {schedule, queue, billing, settings} (same snapshot), metrics of the whole filter (total, completed, in_consultation, waiting, billed = Σ total of the visits' invoices RLS lets the caller read), rows newest first by (created_at, id): id, at, scheduled_at, status, origin_type, specialty, reason, token, patient {id, full_name, phone, age, sex}, doctor {id, full_name, specialty}, diagnoses (names; consultations:view only, else null), prescription {id, signed, items} (prescriptions:view only, else null), invoice {id, number, status, total, balance} (RLS), next_cursor / prev_cursor, total (at most 1,000) and total_capped. SECURITY INVOKER: RLS applies.$c$;

-- 5. Referrals ---------------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.referrals_page(
    p_tenant_id uuid,
    p_direction text DEFAULT 'outbound',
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
    v_limit integer;
    v_filters jsonb := coalesce(p_filters, '{}'::jsonb);
    v_out boolean;
    v_status text;
    v_urgency text;
    v_q text;
    v_digits text;
    v_dir text;
    v_cur_at timestamptz;
    v_cur_id uuid;
    v_rows jsonb;
    v_first_at timestamptz;
    v_first_id uuid;
    v_last_at timestamptz;
    v_last_id uuid;
    v_newer boolean := false;
    v_older boolean := false;
    v_out_count integer;
    v_in_count integer;
    v_count integer;
    v_listed boolean;
BEGIN
    IF v_uid IS NULL OR p_tenant_id IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_direction IS NULL
       OR p_direction NOT IN ('outbound', 'inbound') THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'consultations:view') THEN
        RETURN NULL;
    END IF;
    v_limit := least(p_limit, 100);
    v_out := p_direction = 'outbound';
    IF jsonb_typeof(v_filters) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(v_filters) k WHERE k NOT IN ('status', 'urgency', 'q'))
       OR EXISTS (SELECT 1 FROM jsonb_each(v_filters) e WHERE jsonb_typeof(e.value) <> 'string') THEN
        RETURN NULL;
    END IF;
    v_status := v_filters ->> 'status';
    v_urgency := v_filters ->> 'urgency';
    IF (v_status IS NOT NULL AND v_status NOT IN ('sent', 'acknowledged', 'completed', 'cancelled'))
       OR (v_urgency IS NOT NULL AND v_urgency NOT IN ('routine', 'priority', 'urgent')) THEN
        RETURN NULL;
    END IF;
    IF NOT private.register_cursor_ok(p_cursor) THEN
        RETURN NULL;
    END IF;
    IF p_cursor IS NOT NULL THEN
        v_dir := p_cursor ->> 'dir';
        v_cur_at := (p_cursor ->> 'at')::timestamptz;
        v_cur_id := (p_cursor ->> 'id')::uuid;
    END IF;
    SELECT r.q, r.digits INTO v_q, v_digits FROM private.register_query(v_filters ->> 'q') r;

    SELECT r.referral_directory_listed INTO v_listed FROM public.tenants r WHERE r.id = p_tenant_id;

    WITH page AS (
        SELECT r.id, r.tenant_id, r.patient_id, r.sent_at, r.status, r.urgency, r.referred_to_name, r.referred_to_specialty, r.referred_to_facility,
               r.reason_for_referral, r.provisional_diagnosis, r.closure_notes, r.patient_consents_history_sharing, r.consented_history_snapshot
          FROM public.referrals r
         WHERE ((v_out AND r.tenant_id = p_tenant_id) OR (NOT v_out AND r.target_tenant_id = p_tenant_id))
           AND (v_status IS NULL OR r.status = v_status)
           AND (v_urgency IS NULL OR r.urgency = v_urgency)
           AND (v_q IS NULL OR r.referred_to_name ILIKE '%' || v_q || '%' OR r.referred_to_facility ILIKE '%' || v_q || '%'
                OR r.referred_to_specialty ILIKE '%' || v_q || '%'
                OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                AND (p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%'))))
           AND (v_digits IS NULL OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                                 AND p.phone LIKE '%' || v_digits || '%')))
           AND (v_dir IS NULL OR (v_dir = 'next' AND (r.sent_at, r.id) < (v_cur_at, v_cur_id))
                              OR (v_dir = 'prev' AND (r.sent_at, r.id) > (v_cur_at, v_cur_id)))
         ORDER BY CASE WHEN v_dir = 'prev' THEN r.sent_at END ASC, CASE WHEN v_dir = 'prev' THEN r.id END ASC, r.sent_at DESC, r.id DESC
         LIMIT v_limit
    ), clinics AS (
        -- The sender clinics of inbound rows: id, name and phone only (DEFINER, limited to clinics that sent the caller's clinic a referral).
        SELECT c.id, c.name, c.phone
          FROM public.referral_source_clinics(CASE WHEN v_out THEN '{}'::uuid[] ELSE ARRAY(SELECT DISTINCT pg.tenant_id FROM page pg) END) c
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', pg.id,
               'at', pg.sent_at,
               'status', pg.status,
               'urgency', pg.urgency,
               'referred_to_name', pg.referred_to_name,
               'referred_to_specialty', pg.referred_to_specialty,
               'referred_to_facility', pg.referred_to_facility,
               'reason', pg.reason_for_referral,
               'provisional_diagnosis', pg.provisional_diagnosis,
               'closure_notes', pg.closure_notes,
               'consented', pg.patient_consents_history_sharing,
               -- Outbound: this clinic's patient. Inbound: never the sender clinic's patient record (RLS hides it; the id is not answered).
               'patient', CASE WHEN v_out THEN jsonb_build_object('id', pg.patient_id, 'full_name', p.full_name, 'phone', p.phone, 'age', p.age, 'sex', p.sex) END,
               'clinic', CASE WHEN NOT v_out AND c.id IS NOT NULL THEN jsonb_build_object('name', c.name, 'phone', c.phone) END,
               'history', CASE WHEN NOT v_out AND pg.patient_consents_history_sharing THEN pg.consented_history_snapshot END
           ) ORDER BY pg.sent_at DESC, pg.id DESC), '[]'::jsonb),
           (array_agg(pg.sent_at ORDER BY pg.sent_at DESC, pg.id DESC))[1], (array_agg(pg.id ORDER BY pg.sent_at DESC, pg.id DESC))[1],
           (array_agg(pg.sent_at ORDER BY pg.sent_at ASC, pg.id ASC))[1], (array_agg(pg.id ORDER BY pg.sent_at ASC, pg.id ASC))[1]
      INTO v_rows, v_first_at, v_first_id, v_last_at, v_last_id
      FROM page pg
      LEFT JOIN public.patients p ON v_out AND p.tenant_id = p_tenant_id AND p.id = pg.patient_id
      LEFT JOIN clinics c ON c.id = pg.tenant_id;

    IF v_first_at IS NOT NULL THEN
        v_newer := EXISTS (
            SELECT 1 FROM public.referrals r
             WHERE ((v_out AND r.tenant_id = p_tenant_id) OR (NOT v_out AND r.target_tenant_id = p_tenant_id))
               AND (r.sent_at, r.id) > (v_first_at, v_first_id)
               AND (v_status IS NULL OR r.status = v_status)
               AND (v_urgency IS NULL OR r.urgency = v_urgency)
               AND (v_q IS NULL OR r.referred_to_name ILIKE '%' || v_q || '%' OR r.referred_to_facility ILIKE '%' || v_q || '%'
                    OR r.referred_to_specialty ILIKE '%' || v_q || '%'
                    OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                    AND (p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%'))))
               AND (v_digits IS NULL OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                                     AND p.phone LIKE '%' || v_digits || '%'))));
        v_older := EXISTS (
            SELECT 1 FROM public.referrals r
             WHERE ((v_out AND r.tenant_id = p_tenant_id) OR (NOT v_out AND r.target_tenant_id = p_tenant_id))
               AND (r.sent_at, r.id) < (v_last_at, v_last_id)
               AND (v_status IS NULL OR r.status = v_status)
               AND (v_urgency IS NULL OR r.urgency = v_urgency)
               AND (v_q IS NULL OR r.referred_to_name ILIKE '%' || v_q || '%' OR r.referred_to_facility ILIKE '%' || v_q || '%'
                    OR r.referred_to_specialty ILIKE '%' || v_q || '%'
                    OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                    AND (p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%'))))
               AND (v_digits IS NULL OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                                     AND p.phone LIKE '%' || v_digits || '%'))));
    END IF;

    SELECT count(*)::integer INTO v_count FROM (
        SELECT 1 FROM public.referrals r
         WHERE ((v_out AND r.tenant_id = p_tenant_id) OR (NOT v_out AND r.target_tenant_id = p_tenant_id))
           AND (v_status IS NULL OR r.status = v_status)
           AND (v_urgency IS NULL OR r.urgency = v_urgency)
           AND (v_q IS NULL OR r.referred_to_name ILIKE '%' || v_q || '%' OR r.referred_to_facility ILIKE '%' || v_q || '%'
                OR r.referred_to_specialty ILIKE '%' || v_q || '%'
                OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                AND (p.full_name ILIKE '%' || v_q || '%' OR p.abha_id ILIKE '%' || v_q || '%'))))
           AND (v_digits IS NULL OR (v_out AND r.patient_id IN (SELECT p.id FROM public.patients p WHERE p.tenant_id = p_tenant_id
                                                                 AND p.phone LIKE '%' || v_digits || '%')))
         LIMIT 1001) x;
    -- The tab counts (unfiltered), each capped.
    SELECT count(*)::integer INTO v_out_count FROM (SELECT 1 FROM public.referrals r WHERE r.tenant_id = p_tenant_id LIMIT 1001) x;
    SELECT count(*)::integer INTO v_in_count FROM (SELECT 1 FROM public.referrals r WHERE r.target_tenant_id = p_tenant_id LIMIT 1001) x;

    RETURN jsonb_build_object(
        'direction', p_direction,
        'rows', v_rows,
        'next_cursor', CASE WHEN v_older THEN jsonb_build_object('at', v_last_at, 'id', v_last_id, 'dir', 'next') END,
        'prev_cursor', CASE WHEN v_newer THEN jsonb_build_object('at', v_first_at, 'id', v_first_id, 'dir', 'prev') END,
        'total', least(v_count, 1000),
        'total_capped', v_count > 1000,
        'counts', jsonb_build_object('outbound', least(v_out_count, 1000), 'inbound', least(v_in_count, 1000),
                                     'outbound_capped', v_out_count > 1000, 'inbound_capped', v_in_count > 1000),
        'directory_listed', coalesce(v_listed, false)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.referrals_page(uuid, text, jsonb, jsonb, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.referrals_page(uuid, text, jsonb, jsonb, integer) TO authenticated;
COMMENT ON FUNCTION public.referrals_page(uuid, text, jsonb, jsonb, integer) IS
    $c$V2-11 11-01 (D-1, D-2): the referrals register in one STABLE INVOKER read. consultations:view in p_tenant_id (the session's active full clinic); NULL for another clinic, a forged tenant, no session, a NULL tenant, direction or limit, a limit below 1, a direction other than outbound|inbound, an unknown filter key or value, a malformed cursor. A limit above 100 is capped at 100. Filters: status, urgency, q (specialist name, facility, specialty; outbound also the patient's name, ABHA or mobile digits). Returns direction, rows newest first by (sent_at, id): id, at, status, urgency, referred_to_name/specialty/facility, reason, provisional_diagnosis, closure_notes, consented, patient {id, full_name, phone, age, sex} (outbound only), clinic {name, phone} (inbound only, the sender), history (inbound with consent only), next_cursor / prev_cursor, total (at most 1,000) and total_capped, counts {outbound, inbound} (unfiltered, capped), directory_listed (R-35). SECURITY INVOKER: RLS applies.$c$;

-- 6. Keyset indexes ----------------------------------------------------------------------------------------------------------------------------------
CREATE INDEX idx_patients_tenant_created_id_live ON public.patients (tenant_id, created_at, id) WHERE NOT is_deleted AND erased_at IS NULL;
CREATE INDEX idx_visits_tenant_created_id ON public.visits (tenant_id, created_at, id) INCLUDE (status, doctor_id, specialty, patient_id);
CREATE INDEX idx_referrals_tenant_sent_id ON public.referrals (tenant_id, sent_at, id);
CREATE INDEX idx_referrals_target_sent_id ON public.referrals (target_tenant_id, sent_at, id) WHERE target_tenant_id IS NOT NULL;

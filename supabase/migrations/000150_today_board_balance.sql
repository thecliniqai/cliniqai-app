-- Migration: 000150_today_board_balance.sql
-- V2-11 11-00 (V2-10 carry-over F-9): public.today_board without the per-row call of private.invoice_balance.
--
-- 000143 (10-04) made the board's invoice part read `paid` through private.invoice_balance(i.id) in a LATERAL per visit. That helper is a SQL
-- function with SET search_path, which the planner never inlines (the cause 000145 M-1 removed from billing_collections): called once per board row it
-- is planned and run as its own statement (re-reading the invoice, applying the RLS of invoices, payments and invoice_refunds again each call).
-- The command-latency read rose from p95 144-214 ms (09E evidence) to 392-503 ms (10-05, 10-06).
-- The board now computes every board invoice's net paid in the same statement: one aggregate over the board's payments (+) and refunds (-), grouped
-- by invoice and joined to the board's invoice rows. Same expression as private.invoice_balance's net_paid (Σ payments - Σ refunds of the bill;
-- 0 with none): `paid` is identical (today_board.test.sql, cancel_void_refund.test.sql, today_board_balance.test.sql's parity against the helper).
-- Per-migration checklist: one function replaced with the same signature (ACL kept by CREATE OR REPLACE), no table, column, policy, trigger,
-- index or data change. Expand-safe.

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

    -- 000150 (F-9): the board's live invoices (the visit's latest that is not cancelled or void, as before) and their net paid in one aggregate.
    WITH inv AS (
        SELECT DISTINCT ON (bv.id) bv.id AS visit_id, i0.id, i0.total_amount, i0.row_version
          FROM public.visits bv
          JOIN public.invoices i0 ON i0.visit_id = bv.id AND i0.tenant_id = p_tenant_id AND i0.status NOT IN ('cancelled', 'void')
         WHERE v_billing
           AND bv.tenant_id = p_tenant_id
           AND bv.status = 'completed'
           AND (v_doctor IS NULL OR bv.doctor_id = v_doctor)
           AND ((bv.scheduled_at >= v_start AND bv.scheduled_at < v_end)
                OR (bv.scheduled_at IS NULL AND bv.created_at >= v_start AND bv.created_at < v_end))
         ORDER BY bv.id, i0.created_at DESC, i0.id
    ), bal AS (
        -- private.invoice_balance's net_paid: Σ payments - Σ refunds of the bill.
        SELECT m.invoice_id, sum(m.amount) AS paid
          FROM (SELECT py.invoice_id, py.amount FROM public.payments py
                 WHERE py.tenant_id = p_tenant_id AND py.invoice_id IN (SELECT inv.id FROM inv)
                UNION ALL
                SELECT rf.invoice_id, -rf.amount FROM public.invoice_refunds rf
                 WHERE rf.tenant_id = p_tenant_id AND rf.invoice_id IN (SELECT inv.id FROM inv)) m
         GROUP BY m.invoice_id
    )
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
      LEFT JOIN inv i ON i.visit_id = v.id
      LEFT JOIN bal pay ON pay.invoice_id = i.id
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

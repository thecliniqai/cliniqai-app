-- Migration: 000203_security_fixes_b.sql
-- V2-14 close, integration step (PR-2): the two SQL items lane B4 routed to the lead (14-B4-NOTES.md "SQL for the lead").
-- Every function is restated from its applied body (pg_get_functiondef on a stack at 000202); only the lines marked 000203
-- change. CREATE OR REPLACE keeps the owner, the ACL (no API grant) and the comments.
--
-- 1. 06-04a: per-user limiter for client render-error reports. private.rate_limit_policies() (000192 body) gains
--    ('client_error.user', 60, 10, 'user'); features/observability/actions.ts#reportClientRenderError enforces it after the
--    session/membership check and drops the report silently when over (open on a limiter fault: an error report never blocks
--    a page). lib/rate-limit/policies.ts mirrors the row (tests/rate-limit/policies-db.spec.ts).
-- 2. 09E N7: the DST gap. private.available_slots_core and private.slot_board_core (000199 bodies) built the slot grid from
--    clinic-local wall-clock times; on a spring-forward day a shift across the missing hour made a slot whose end is before its
--    start and tstzrange raised 22000, failing the whole public.available_slots / public.schedule_range read for that clinic.
--    The grid now keeps only slots whose local start exists and whose range is not empty: the gap has no slots, the rest of the
--    day is listed. A slot that starts before the gap and ends inside it (wall clock) keeps its real length. Asia/Kolkata has no
--    daylight saving; this matters only for a clinic in a DST zone.
-- Proof: supabase/tests/database/security_fixes_b_14.test.sql; schedule_range.test.sql cases 19-19c.

-- 1. Rate-limit policies (000192 body + one row) ---------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.rate_limit_policies()
 RETURNS TABLE(bucket text, window_s integer, max_hits integer, scope text)
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO ''
AS $function$
    SELECT v.bucket, v.window_s, v.max_hits, v.scope
      FROM (VALUES
          -- API v1 (12A-05, D-14): per key and per clinic.
          ('api.key',            60,  120, 'internal'),
          ('api.tenant',         60,  600, 'internal'),
          -- AI (12B, D-14): per user and per clinic.
          ('ai.user',            60,   10, 'user'),
          ('ai.tenant',          60,   60, 'tenant'),
          -- Staff typeaheads (D-14: patient/medicine/terminology search per user 120); one bucket per surface.
          ('search.patients',    60,  120, 'user'),
          ('search.medicines',   60,  120, 'user'),
          ('search.terminology', 60,  120, 'user'),
          -- Public token routes /r, /reschedule, /reports (pages and their API routes share one bucket per address).
          ('public.token_ip',    60,   30, 'ip'),
          -- Invitation sends (invite and resend) per clinic: 20 per hour.
          ('invite.tenant',    3600,   20, 'tenant'),
          -- The installed app's session-status poll and the command palette, per user.
          ('session.status',     60,   60, 'user'),
          ('palette.user',       60,   60, 'user'),
          -- V2-11 11-07 (review MEDIUM-1): re-authentication and the email-change confirmation, per user and per session
          -- (GoTrue's own per-address limit sees the app server's address for these server-side calls).
          ('auth.reauth.user',  600,   20, 'user'),
          ('auth.reauth.session', 600, 10, 'session'),
          -- V2-11 11-07 (review MEDIUM-3): auth events per user (log_auth_event only).
          ('auth.event.user',    60,   10, 'internal'),
          -- V2-13b 13B-02 (AUTH §3.1): owner signup code checks per address (key = HMAC of the normalised address, as the ip scope).
          ('signup.verify',     900,    5, 'ip'),
          -- V2-13b 13B-06 (SUB §14.5 step 2): coupon code checks, 5 per 15 minutes per user and per address, 20 per day per
          -- clinic (internal: the onboarding clinic is not `full`, so the clinic budget is spent inside billing_internal.coupon_preview).
          ('coupon.user',       900,    5, 'user'),
          ('coupon.ip',         900,    5, 'ip'),
          ('coupon.tenant',   86400,   20, 'internal'),
          -- V2-14 000203 (06-04a): client render-error reports per user (reportClientRenderError; dropped silently when over).
          ('client_error.user',  60,   10, 'user')
      ) AS v(bucket, window_s, max_hits, scope)
$function$;

-- 2a. available_slots_core (000199 body; grid filter) ------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.available_slots_core(p_tenant_id uuid, p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(slot_start timestamp with time zone, slot_end timestamp with time zone)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_step integer;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule, greatest(coalesce(m.default_slot_duration_minutes, 15), 5)
      INTO v_sched, v_step
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    -- Not a clinician of the clinic (G-9): there are no hours to list. A stored NULL schedule is the default (G-3).
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN;
    END IF;
    v_sched := private.effective_schedule(v_sched);
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM p_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false) THEN
        RETURN;
    END IF;

    -- Back-to-back slots of the doctor's slot length inside each shift, in the clinic's zone (a 02:00 IST slot belongs to
    -- its IST date, not the UTC one), minus blocks and booked visits (the visit being moved excepted), none before now().
    RETURN QUERY
    WITH shifts AS (
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end
          FROM jsonb_array_elements(v_day -> 'shifts') s
    ),
    grid AS (
        -- 000203 (09E N7): only slots whose clinic-local start exists (none starts in the spring-forward gap) and whose range
        -- is not empty; a shift across the missing hour has no slots there instead of failing the whole read with 22000.
        SELECT DISTINCT x.g_start, x.g_end
          FROM (SELECT ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
                       ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end,
                       sh.s_start + make_interval(mins => n * v_step) AS l_start
                  FROM shifts sh
                 CROSS JOIN LATERAL generate_series(
                       0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n) x
         WHERE x.g_end > x.g_start
           AND (x.g_start AT TIME ZONE v_tz) = x.l_start
    )
    SELECT g.g_start, g.g_end
      FROM grid g
     WHERE g.g_start >= now()
       AND NOT EXISTS (SELECT 1 FROM public.schedule_blocks b
                        WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL)
                          AND b.start_time < g.g_end AND b.end_time > g.g_start)
       AND NOT EXISTS (SELECT 1 FROM public.visits v
                        WHERE v.tenant_id = p_tenant_id AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
                          AND v.scheduled_at IS NOT NULL AND NOT v.is_overbooked AND v.status NOT IN ('cancelled', 'no_show')
                          AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
                          AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes) && tstzrange(g.g_start, g.g_end, '[)'))
     ORDER BY g.g_start;
END;
$function$;

-- 2b. slot_board_core (000199 body; grid filter) -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.slot_board_core(p_tenant_id uuid, p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(slot_start timestamp with time zone, slot_end timestamp with time zone, booked integer, held boolean)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_step integer;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule, greatest(coalesce(m.default_slot_duration_minutes, 15), 5)
      INTO v_sched, v_step
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.roles_have_permission(m.roles, 'consultations:edit');
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN;
    END IF;
    v_sched := private.effective_schedule(v_sched);
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM p_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false) THEN
        RETURN;
    END IF;

    -- The grid of private.available_slots_core (the doctor's slot length inside each shift, clinic zone, minus blocks, none before
    -- now()), without its visits filter: each slot carries the count of the doctor's scheduled, not cancelled / no-show visits that
    -- overlap it (overbooked ones included; the visit being moved excepted) and whether one of them is not overbooked (held: the
    -- condition available_slots_core leaves the slot out on).
    RETURN QUERY
    WITH shifts AS (
        SELECT (p_date + (s.value ->> 'start')::time) AS s_start, (p_date + (s.value ->> 'end')::time) AS s_end
          FROM jsonb_array_elements(v_day -> 'shifts') s
    ),
    grid AS (
        -- 000203 (09E N7): only slots whose clinic-local start exists (none starts in the spring-forward gap) and whose range
        -- is not empty; a shift across the missing hour has no slots there instead of failing the whole read with 22000.
        SELECT DISTINCT x.g_start, x.g_end
          FROM (SELECT ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
                       ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end,
                       sh.s_start + make_interval(mins => n * v_step) AS l_start
                  FROM shifts sh
                 CROSS JOIN LATERAL generate_series(
                       0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n) x
         WHERE x.g_end > x.g_start
           AND (x.g_start AT TIME ZONE v_tz) = x.l_start
    ),
    -- The slot's range is built once per slot (000203: the grid holds only non-empty slots, so this never raises 22000).
    ranged AS MATERIALIZED (
        SELECT g0.g_start, g0.g_end, tstzrange(g0.g_start, g0.g_end, '[)') AS g_range FROM grid g0
    )
    SELECT g.g_start, g.g_end, ld.n_booked, ld.n_held
      FROM ranged g
     CROSS JOIN LATERAL (
           SELECT count(*)::integer AS n_booked, coalesce(bool_or(NOT v.is_overbooked), false) AS n_held
             FROM public.visits v
            WHERE v.tenant_id = p_tenant_id AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
              AND v.scheduled_at IS NOT NULL AND v.status NOT IN ('cancelled', 'no_show')
              AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
              -- 000196 (M-1): a sargable bound on idx_visits_tenant_doctor_sched before the exact overlap; visits_duration_range
              -- caps a visit at 480 minutes, so a visit that overlaps the slot starts in (g_start - 480 min, g_end).
              AND v.scheduled_at < g.g_end AND v.scheduled_at > g.g_start - interval '480 minutes'
              AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes) && g.g_range) ld
     WHERE g.g_start >= now()
       AND NOT EXISTS (SELECT 1 FROM public.schedule_blocks b
                        WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL)
                          AND b.start_time < g.g_end AND b.end_time > g.g_start)
     ORDER BY g.g_start;
END;
$function$;

-- Migration: 000196_clq9_outside_hours_overbooking.sql
-- CLQ-9: book outside the doctor's hours, overbook a taken slot, and refuse a booking on the doctor's day off.
--
-- PO decisions (2026-12-10, "CLQ-9 I approve everything"; D1-D7 as recommended in the CLQ-9 plan):
--   D1 a day off refuses a booking even when staff confirm (SLOT_DAY_OFF, never overridable; walk-ins unaffected). This reverses
--      "p_overbook skips every check" (07-03) for the day off only.
--   D2 is_overbooked means "this visit really shares its slot": set only when the slot is taken at booking time, or when a concurrent
--      booking takes it during the insert (the user confirmed overbooking). An outside-hours booking no longer sets it: it holds its
--      own time under visits_no_double_booking and carries the new booked_outside_hours marker instead (replaces the second half of
--      07-04a G-1; the first half, "each override clears only its own conflict", is kept).
--   D3 an all-day schedule block (the doctor's or the whole clinic's) counts as a day off; a partial block keeps "book into the block anyway".
--   D4 the marker is back-filled for upcoming booked/confirmed scheduled visits against the doctor's current hours; past visits stay unmarked.
--   D5 (UI) booked slots show inline as "N booked": public.slot_board gives the per-slot counts, schedule_range gains slot_load.
--   D6 the marker is fixed when the visit is booked or moved (stored, kept by a trigger); a later change of hours does not touch it.
--   D7 (UI) "9:00 am" time format.
--
-- 1. public.visits.booked_outside_hours boolean NOT NULL DEFAULT false (display only: no slot rule reads it). No grant: authenticated
--    still has no INSERT and UPDATE only on (specialty, metadata, updated_at).
-- 2. private.visit_outside_hours (invoker): the shift test of private.slot_conflicts (pgTAP proves the parity).
-- 3. private.doctor_day_off (invoker): a disabled weekday, an enabled day with no shifts, or an all-day block (D3).
-- 4. Back-fill (D4), before the trigger exists. Unsigned, upcoming booked/confirmed scheduled visits only; a restricted patient's visit
--    is skipped (the restricted-write guard would refuse it; the marker is display only). No row-version column changes, so no version
--    bump and no live signal. 4b (D2): a back-filled visit that was overbooked only for being outside the hours and overlaps no other
--    live scheduled visit of the doctor has is_overbooked cleared (it holds its own time under visits_no_double_booking; this one does
--    bump row_version). Both run in private.clq9_backfill_outside_hours (no API grant, kept for pgTAP).
-- 5b. Audit (L-2): booked_outside_hours joins private.audit_metadata_keys; private.step_create_visit (000106 body) adds is_overbooked and
--    booked_outside_hours to the visit.create row of a scheduled visit; visit.reschedule and visit.auto_promoted_from_waitlist carry them.
-- 5. private.visits_outside_hours trigger (BEFORE INSERT OR UPDATE OF the time columns and the flag): keeps the marker on every path
--    (staff commands, the patient link, api_v1, walk-ins -> false, seeds); a write of the flag alone is ignored. SECURITY DEFINER (an
--    internal trigger, no API grant) because a service-role insert must be able to run the private schedule helpers.
-- 6. register_and_book, reschedule_visit, promote_waitlist_entry: bodies replaced with the same signatures (ACLs kept, grants restated):
--    6.1 the conflicts are always computed; 6.2 SLOT_DAY_OFF first, whatever the flags; 6.3 the per-conflict refusals and overrides
--    unchanged unless p_overbook (G-1); 6.4 v_overbooked := p_overbook AND the slot is taken; 6.5 an exclusion violation under a confirmed
--    overbook retries once as overbooked (a concurrent booking took the slot after the check), otherwise SLOT_TAKEN; at most 3 attempts.
-- 7. private.api_v1_refusal: SLOT_DAY_OFF answers SLOT_UNAVAILABLE (no 500 path; nothing about the rule leaks).
-- 8. private.slot_board_core (invoker): the available_slots grid (minus blocks, none before now()) with booked (count) and held (a
--    non-overbooked overlap: exactly what available_slots_core leaves out; pgTAP proves the parity).
-- 9. public.slot_board / 10. public.slot_check: SECURITY DEFINER reads bound to the session's active full clinic (NULL when locked),
--    appointments:view; counts only, no patient or visit id.
-- 11. public.today_board, 12. public.schedule_range: the visit objects gain booked_outside_hours and created_at; schedule_range's slots
--    come from slot_board (unchanged shape and content) and it gains slot_load. slot_board reads the session's active clinic, so
--    schedule_range attaches slot data only when p_tenant_id is that clinic (otherwise slots and slot_load are []: L-3).
--    slot_board_core and slot_check bound the visit scan by scheduled_at (a visit is at most 480 minutes) so the overlap count uses
--    idx_visits_tenant_doctor_sched (M-1).
-- Per-migration checklist: 1 column, 1 trigger (definer trigger function, internal), 4 private invoker functions (3 helpers and the
-- back-fill), 2 public SECURITY DEFINER reads (authenticated only), 5 public function bodies replaced with the same signatures, 3 private
-- functions replaced with the same signatures (api_v1_refusal, audit_metadata_keys, step_create_visit), back-fill of upcoming visits.
-- No policy, index or grant change on any table.
-- Rollout order: this migration first, then the app deploy. The previous app build keeps working for every other path, but it does not
-- know SLOT_DAY_OFF: lib/db/errors.ts of that build has no mapping for it, so a day-off refusal reaches its staff as the generic
-- "something went wrong" error (INTERNAL), not a conflict text. The app deploy that ships with this migration brings the mapping
-- (SLOT_DAY_OFF -> CONFLICT) and the day-off texts, so the window is the gap between the migration and the deploy.

SET lock_timeout = '5s';

-- 1. Column ----------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.visits ADD COLUMN booked_outside_hours boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.visits.booked_outside_hours IS
    'CLQ-9 (000196): the scheduled visit''s time was outside the doctor''s weekly shifts (clinic zone) when it was booked or last moved. Kept by the visits_outside_hours trigger; never written by a caller. A display flag: no slot rule reads it.';

-- 2. private.visit_outside_hours ------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.visit_outside_hours(p_tenant_id uuid, p_doctor_id uuid, p_start timestamptz, p_duration_minutes integer)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_day jsonb;
    v_local timestamp;
    v_minute integer;
    v_shift jsonb;
    v_in_shift boolean := false;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_start IS NULL OR p_duration_minutes IS NULL THEN
        RETURN false;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule INTO v_sched
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    -- Not an active clinician: no answer to give (the commands raise DOCTOR_NOT_FOUND themselves).
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN false;
    END IF;
    v_sched := private.effective_schedule(v_sched);

    -- The shift test of private.slot_conflicts step 1, unchanged (clinic-local weekday and minutes).
    v_local := p_start AT TIME ZONE v_tz;
    v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
    v_day := v_sched -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                         )[extract(isodow FROM v_local)::integer];
    IF v_day IS NOT NULL AND coalesce((v_day ->> 'enabled')::boolean, false) THEN
        FOR v_shift IN SELECT s.value FROM jsonb_array_elements(v_day -> 'shifts') s LOOP
            IF v_minute >= (substr(v_shift ->> 'start', 1, 2)::integer * 60 + substr(v_shift ->> 'start', 4, 2)::integer)
               AND v_minute + p_duration_minutes <= (substr(v_shift ->> 'end', 1, 2)::integer * 60 + substr(v_shift ->> 'end', 4, 2)::integer) THEN
                v_in_shift := true;
                EXIT;
            END IF;
        END LOOP;
    END IF;
    RETURN NOT v_in_shift;
END;
$$;
REVOKE ALL ON FUNCTION private.visit_outside_hours(uuid, uuid, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.visit_outside_hours(uuid, uuid, timestamptz, integer) IS
    'CLQ-9 (000196): true when [start, start + duration) is outside the doctor''s weekly shifts in the clinic zone (a NULL schedule is the default hours): exactly ''off_duty'' = ANY(private.slot_conflicts(...)), proven by clq9_outside_hours_overbooking.test.sql. false for a doctor who is not an active clinician of the clinic. No API grant.';

-- 3. private.doctor_day_off -----------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.doctor_day_off(p_tenant_id uuid, p_doctor_id uuid, p_local_date date)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    v_tz text;
    v_sched jsonb;
    v_day jsonb;
BEGIN
    IF p_tenant_id IS NULL OR p_doctor_id IS NULL OR p_local_date IS NULL THEN
        RETURN false;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    SELECT m.availability_schedule INTO v_sched
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    IF NOT FOUND OR v_tz IS NULL THEN
        RETURN false;
    END IF;
    v_day := private.effective_schedule(v_sched) -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                                                     )[extract(isodow FROM p_local_date)::integer];
    IF v_day IS NULL OR NOT coalesce((v_day ->> 'enabled')::boolean, false)
       OR coalesce(jsonb_array_length(v_day -> 'shifts'), 0) = 0 THEN
        RETURN true;
    END IF;
    -- D3: an all-day block of the doctor or of the whole clinic that touches the clinic-local date.
    RETURN EXISTS (
        SELECT 1 FROM public.schedule_blocks b
         WHERE b.tenant_id = p_tenant_id AND (b.doctor_id = p_doctor_id OR b.doctor_id IS NULL) AND b.all_day
           AND b.start_time < ((p_local_date + 1)::timestamp AT TIME ZONE v_tz)
           AND b.end_time > (p_local_date::timestamp AT TIME ZONE v_tz));
END;
$$;
REVOKE ALL ON FUNCTION private.doctor_day_off(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.doctor_day_off(uuid, uuid, date) IS
    'CLQ-9 (000196, D1, D3): the doctor''s day off on a clinic-local date: a weekly day off (disabled, or no shifts; a NULL schedule is the default hours) or an all-day block of the doctor or the whole clinic. Bookings are refused on it (SLOT_DAY_OFF); walk-ins are not affected. false for a doctor who is not an active clinician. No API grant.';

-- 4. Back-fill (D4), before the trigger -----------------------------------------------------------------------------------------------
-- A private function (no API grant) so pgTAP can run the same statements on fixtures; the migration calls it once, before the
-- visits_outside_hours trigger exists (afterwards the trigger ignores a flag-only write, so a later call only clears is_overbooked).
CREATE FUNCTION private.clq9_backfill_outside_hours()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_marked integer;
    v_cleared integer;
BEGIN
    -- 4a (D4): unsigned, upcoming booked/confirmed scheduled visits against the doctor's current hours; a restricted patient's visit is
    --     skipped (the restricted-write guard would refuse it; the marker is display only).
    UPDATE public.visits v
       SET booked_outside_hours = true
     WHERE v.origin_type = 'scheduled'
       AND v.scheduled_at >= now()
       AND v.status IN ('booked', 'confirmed')
       AND v.signed_at IS NULL
       AND NOT v.booked_outside_hours
       AND NOT private.restricted_lookup(v.tenant_id, v.patient_id, NULL)
       AND private.visit_outside_hours(v.tenant_id, v.doctor_id, v.scheduled_at, coalesce(v.estimated_duration_minutes, 15));
    GET DIAGNOSTICS v_marked = ROW_COUNT;

    -- 4b (D2): a marked upcoming visit that was overbooked only for being outside the hours (07-04a G-1) and overlaps no other live
    --     scheduled visit of the doctor does not share its slot, so is_overbooked is cleared. The visit then joins visits_no_double_booking
    --     and overlaps no row that constraint covers: the NOT EXISTS reads every live scheduled visit of the doctor, overbooked or not, so
    --     two overbooked visits that overlap only each other both keep the flag. Same filters as 4a. This bumps row_version and the
    --     schedule version through their triggers (the visit really changed).
    UPDATE public.visits v
       SET is_overbooked = false
     WHERE v.booked_outside_hours
       AND v.is_overbooked
       AND v.origin_type = 'scheduled'
       AND v.scheduled_at >= now()
       AND v.status IN ('booked', 'confirmed')
       AND v.signed_at IS NULL
       AND NOT private.restricted_lookup(v.tenant_id, v.patient_id, NULL)
       AND NOT EXISTS (
           SELECT 1 FROM public.visits o
            WHERE o.tenant_id = v.tenant_id AND o.doctor_id = v.doctor_id AND o.id <> v.id
              AND o.origin_type = 'scheduled' AND o.scheduled_at IS NOT NULL AND o.status NOT IN ('cancelled', 'no_show')
              AND public.visit_slot(o.scheduled_at, o.estimated_duration_minutes)
                  && public.visit_slot(v.scheduled_at, v.estimated_duration_minutes));
    GET DIAGNOSTICS v_cleared = ROW_COUNT;
    RETURN jsonb_build_object('marked', v_marked, 'cleared', v_cleared);
END;
$$;
REVOKE ALL ON FUNCTION private.clq9_backfill_outside_hours() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.clq9_backfill_outside_hours() IS
    'CLQ-9 (000196, D4, D2): the one-off back-fill: marks booked_outside_hours on unsigned upcoming booked/confirmed scheduled visits outside the doctor''s current hours, then clears is_overbooked on those that overlap no other live scheduled visit of the doctor (restricted patients skipped). Called once by the migration before the visits_outside_hours trigger exists; kept for pgTAP (clq9_outside_hours_overbooking.test.sql). Returns {marked, cleared}. No API grant.';
SELECT private.clq9_backfill_outside_hours();

-- 5. Trigger ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.visits_outside_hours()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.origin_type IS DISTINCT FROM 'scheduled' OR NEW.scheduled_at IS NULL THEN
        NEW.booked_outside_hours := false;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.scheduled_at, NEW.doctor_id, NEW.estimated_duration_minutes, NEW.origin_type)
           IS NOT DISTINCT FROM (OLD.scheduled_at, OLD.doctor_id, OLD.estimated_duration_minutes, OLD.origin_type) THEN
        -- The visit did not move: a write of the flag alone is ignored (D6: fixed at booking).
        NEW.booked_outside_hours := OLD.booked_outside_hours;
        RETURN NEW;
    END IF;
    NEW.booked_outside_hours := private.visit_outside_hours(NEW.tenant_id, NEW.doctor_id, NEW.scheduled_at,
                                                             coalesce(NEW.estimated_duration_minutes, 15));
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.visits_outside_hours() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.visits_outside_hours() IS
    'CLQ-9 (000196, D6): BEFORE INSERT OR UPDATE OF scheduled_at, doctor_id, estimated_duration_minutes, origin_type, booked_outside_hours on public.visits: sets booked_outside_hours from private.visit_outside_hours when a scheduled visit is created or moved, false for a walk-in, and keeps the stored value when the visit did not move (a write of the flag alone is ignored). SECURITY DEFINER (internal, no API grant) so a service-role write can run the private schedule helpers.';
CREATE TRIGGER visits_outside_hours
    BEFORE INSERT OR UPDATE OF scheduled_at, doctor_id, estimated_duration_minutes, origin_type, booked_outside_hours
    ON public.visits
    FOR EACH ROW EXECUTE FUNCTION private.visits_outside_hours();

-- 5b. Audit (L-2): the booking audit rows record the outcome of the overrides ----------------------------------------------------------
-- booked_outside_hours joins the audit metadata allow-list (000145 list + this key; parity lib/audit/audit.ts AUDIT_METADATA_KEYS).
CREATE OR REPLACE FUNCTION private.audit_metadata_keys()
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT ARRAY[
        'added', 'allergies_count', 'allergy_overrides', 'amendment_reason', 'amount', 'booked_outside_hours', 'conflict_overwrite', 'coded_count',
        'consent_type', 'correlation_id',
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
    'The metadata keys an audit row may carry (public.log_audit, private.log_command_audit; parity: lib/audit/audit.ts AUDIT_METADATA_KEYS). V2-10 000142: item_id, line_total, discount (the invoice line commands); 000143: amount, refund_id; 000145: date_from, date_to, row_count, filter_keys (the collections export: the range, the row count and the names of the filters, no PHI). CLQ-9 000196: booked_outside_hours (the booking and move audit rows record an outside-hours booking).';

-- private.step_create_visit (000106 body): the visit.create audit row of a scheduled visit gains is_overbooked and booked_outside_hours
-- (the stored values after the visits_outside_hours trigger), so an outside-hours or overbooked booking is visible in the audit trail.
-- A walk-in's row is unchanged.
CREATE OR REPLACE FUNCTION private.step_create_visit(
    p_tenant_id uuid,
    p_patient_id uuid,
    p_doctor_id uuid,
    p_origin text,
    p_scheduled_at timestamptz,
    p_duration_minutes integer,
    p_reason text,
    p_overbooked boolean
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_reason text := NULLIF(btrim(p_reason), '');
    v_id uuid;
    v_overbooked boolean;
    v_outside boolean;
    v_meta jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_origin IS NULL OR p_origin NOT IN ('scheduled', 'walk_in')
       OR (p_origin = 'scheduled' AND p_scheduled_at IS NULL)
       OR p_duration_minutes IS NULL OR p_duration_minutes NOT BETWEEN 5 AND 480
       OR char_length(v_reason) > 500 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The patient and the doctor must belong to the clinic (the FKs and RLS do not check this: P0-13). A removed or
    -- suspended member cannot be given new work; a soft-deleted or erased patient gets no new visit (AR-L6).
    PERFORM 1 FROM public.patients p
     WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 000099 (G-9): the doctor is an active clinician (a role that holds consultations:edit: owner, doctor), not any member.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO public.visits (tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at,
                               estimated_duration_minutes, reason_for_visit, is_overbooked, created_by)
    VALUES (
        p_tenant_id, p_patient_id, p_doctor_id, p_origin,
        CASE WHEN p_origin = 'walk_in' THEN 'waiting' ELSE 'booked' END,
        CASE WHEN p_origin = 'walk_in' THEN NULL ELSE p_scheduled_at END,
        p_duration_minutes, v_reason, coalesce(p_overbooked, false), v_uid
    )
    RETURNING id, is_overbooked, booked_outside_hours INTO v_id, v_overbooked, v_outside;

    v_meta := jsonb_build_object('origin_type', p_origin, 'fields_changed', jsonb_build_array('created'));
    IF p_origin = 'scheduled' THEN
        -- 000196 (L-2): the override outcome of the booking.
        v_meta := v_meta || jsonb_build_object('is_overbooked', v_overbooked, 'booked_outside_hours', v_outside);
    END IF;
    PERFORM private.log_command_audit(p_tenant_id, 'visit.create', 'visit', v_id, v_meta);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION private.step_create_visit(uuid, uuid, uuid, text, timestamptz, integer, text, boolean) FROM PUBLIC, anon, authenticated, service_role;

-- 6. The staff booking commands (bodies of 000099 / 000126 / 000103, changes marked 000196) --------------------------------------------
CREATE OR REPLACE FUNCTION public.register_and_book(p_tenant_id uuid, p_patient_id uuid, p_new_patient jsonb, p_doctor_id uuid, p_scheduled_at timestamp with time zone, p_duration_minutes integer, p_overbook boolean, p_client_request_id uuid, p_reason text DEFAULT NULL::text, p_override_off_duty boolean DEFAULT false, p_override_block boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_new jsonb := CASE WHEN p_new_patient IS NULL OR jsonb_typeof(p_new_patient) = 'null' THEN NULL ELSE p_new_patient END;
    v_overbook boolean := coalesce(p_overbook, false);
    v_off_duty_ok boolean := coalesce(p_override_off_duty, false);
    v_block_ok boolean := coalesce(p_override_block, false);
    v_replay jsonb;
    v_tz text;
    v_conflicts text[] := ARRAY[]::text[];
    v_off_duty boolean := false;
    v_overbooked boolean;
    v_patient_id uuid := p_patient_id;
    v_visit_id uuid;
    v_attempt integer := 0;
    v_message jsonb;
    v_result jsonb;
BEGIN
    -- 1. Actor: a session; this command has no system path.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then appointments:edit there (plus patients:edit when a patient is registered).
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit')
       OR (v_new IS NOT NULL AND NOT public.has_permission(p_tenant_id, 'patients:edit')) THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF (p_patient_id IS NULL) = (v_new IS NULL) OR p_doctor_id IS NULL OR p_scheduled_at IS NULL
       OR p_duration_minutes IS NULL OR p_duration_minutes NOT BETWEEN 5 AND 480 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF v_new IS NOT NULL THEN
        v_new := private.patient_input_normalize(v_new);
    END IF;

    -- 3. Claim.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.register_and_book',
        private.command_request_hash(jsonb_build_object('patient', p_patient_id, 'new', v_new, 'doctor', p_doctor_id,
                               'at', extract(epoch FROM p_scheduled_at)::text, 'duration', p_duration_minutes,
                               'overbook', v_overbook, 'reason', NULLIF(btrim(p_reason), ''),
                               'off_duty_ok', v_off_duty_ok, 'block_ok', v_block_ok))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. References, then the slot (unless overbooked): a refusal here writes nothing, and no patient is registered.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_patient_id IS NOT NULL THEN
        PERFORM 1 FROM public.patients p
         WHERE p.id = p_patient_id AND p.tenant_id = p_tenant_id AND NOT p.is_deleted AND p.erased_at IS NULL;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'PATIENT_NOT_FOUND' USING ERRCODE = 'P0002';
        END IF;
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;

    -- 000196 (CLQ-9, 6.1, 6.2): the conflicts are always computed (DOCTOR_NOT_FOUND for a non-clinician), and the doctor's day off
    -- (a weekly day off or an all-day block, D1/D3) refuses the booking whatever the flags. Nothing has been written yet.
    v_conflicts := private.slot_conflicts(p_tenant_id, p_doctor_id, p_scheduled_at, p_duration_minutes, v_tz);
    IF private.doctor_day_off(p_tenant_id, p_doctor_id, (p_scheduled_at AT TIME ZONE v_tz)::date) THEN
        RAISE EXCEPTION 'SLOT_DAY_OFF' USING ERRCODE = 'P0001';
    END IF;
    -- 000099 (G-1, kept): unless p_overbook, off duty, blocked and taken are evaluated independently and each override clears
    -- only its own conflict (an override never hides a block or a taken slot).
    IF NOT v_overbook THEN
        v_off_duty := 'off_duty' = ANY (v_conflicts);
        IF v_off_duty AND NOT v_off_duty_ok THEN
            RAISE EXCEPTION 'SLOT_OFF_DUTY' USING ERRCODE = 'P0001';
        ELSIF 'blocked' = ANY (v_conflicts) AND NOT v_block_ok THEN
            RAISE EXCEPTION 'SLOT_BLOCKED' USING ERRCODE = 'P0001';
        ELSIF 'taken' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000196 (D2, 6.4): overbooked means "really shares its slot"; an outside-hours booking holds its own time (the trigger marks it).
    v_overbooked := v_overbook AND 'taken' = ANY (v_conflicts);

    -- 5. Writes: patient (when new), the scheduled visit, the booking message, in one transaction.
    IF v_new IS NOT NULL THEN
        v_patient_id := private.step_create_patient(p_tenant_id, v_new);
    END IF;

    -- Two concurrent inserts of conflicting slots can each find the other's uncommitted row while checking
    -- visits_no_double_booking; PostgreSQL then aborts one as a deadlock (40P01) instead of 23P01. The other goes on, so
    -- one retry answers definitively: 23P01 (taken) or the booking itself. Both end as SLOT_TAKEN for the loser.
    LOOP
        v_attempt := v_attempt + 1;
        BEGIN
            v_visit_id := private.step_create_visit(p_tenant_id, v_patient_id, p_doctor_id, 'scheduled', p_scheduled_at,
                                                    p_duration_minutes, p_reason, v_overbooked);
            EXIT;
        EXCEPTION
            WHEN exclusion_violation THEN
                -- 000196 (CLQ-9, 6.5): a concurrent booking took the slot after the check. The user confirmed overbooking, so the
                -- write is retried once as overbooked (outside visits_no_double_booking); otherwise the slot is taken.
                IF v_overbook AND NOT v_overbooked AND v_attempt < 3 THEN
                    v_overbooked := true;
                ELSE
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
            WHEN deadlock_detected THEN
                IF v_attempt >= 3 THEN
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
        END;
    END LOOP;

    v_message := private.step_enqueue_booking_message(p_tenant_id, v_visit_id, v_patient_id, p_doctor_id, p_scheduled_at, v_tz);

    v_result := jsonb_build_object(
        'patient_id', v_patient_id,
        'patient_created', v_new IS NOT NULL,
        'visit_id', v_visit_id,
        'message_enqueued', coalesce((v_message ->> 'enqueued')::boolean, false),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$
;
REVOKE ALL ON FUNCTION public.register_and_book(uuid, uuid, jsonb, uuid, timestamptz, integer, boolean, uuid, text, boolean, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.register_and_book(uuid, uuid, jsonb, uuid, timestamptz, integer, boolean, uuid, text, boolean, boolean) TO authenticated;
COMMENT ON FUNCTION public.register_and_book(uuid, uuid, jsonb, uuid, timestamptz, integer, boolean, uuid, text, boolean, boolean) IS
    'V2-07 07-03 (R-1, R-3, R-7), CLQ-9 (000196): books an appointment in one transaction: the patient (when p_new_patient is given instead of p_patient_id), the scheduled visit (booked), the appointment_booked message (dedupe key appointment_booked:<visit>), and the patient.create / visit.create audit rows. The doctor''s day off (a weekly day off or an all-day block) is SLOT_DAY_OFF whatever the flags (never overridable). Unless p_overbook, the slot is checked in the clinic time zone: SLOT_OFF_DUTY, SLOT_BLOCKED, SLOT_TAKEN (P0001, nothing is written; each conflict is evaluated on its own, 000099 G-1); p_override_off_duty books outside the shifts and p_override_block into a block; neither clears a taken slot. p_overbook skips off-duty, blocked and taken. is_overbooked is set only when the slot is really taken (at the check, or by a concurrent booking during the insert, retried once); booked_outside_hours is set by the visits_outside_hours trigger. Otherwise the exclusion constraint (or a deadlock that survives the retries) is SLOT_TAKEN. The doctor must be an active clinician (DOCTOR_NOT_FOUND). appointments:edit (+ patients:edit for a new patient). Idempotent by p_client_request_id. Result: patient_id, patient_created, visit_id, message_enqueued, replayed.';

CREATE OR REPLACE FUNCTION public.reschedule_visit(p_tenant_id uuid, p_visit_id uuid, p_new_scheduled_at timestamp with time zone, p_client_request_id uuid, p_doctor_id uuid DEFAULT NULL::uuid, p_duration_minutes integer DEFAULT NULL::integer, p_overbook boolean DEFAULT false, p_override_off_duty boolean DEFAULT false, p_override_block boolean DEFAULT false, p_notify boolean DEFAULT false, p_expected_version bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_row_version bigint;
    v_uid uuid := auth.uid();
    v_overbook boolean := coalesce(p_overbook, false);
    v_off_duty_ok boolean := coalesce(p_override_off_duty, false);
    v_block_ok boolean := coalesce(p_override_block, false);
    v_notify boolean := coalesce(p_notify, false);
    v_replay jsonb;
    v_visit record;
    v_tz text;
    v_doctor uuid;
    v_duration integer;
    v_conflicts text[] := ARRAY[]::text[];
    v_off_duty boolean := false;
    v_overbooked boolean;
    v_outside boolean;
    v_attempt integer := 0;
    v_message jsonb := jsonb_build_object('enqueued', false);
    v_patient record;
    v_result jsonb;
BEGIN
    -- 1. Actor.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- 2. Active clinic, then appointments:edit there.
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_visit_id IS NULL OR p_new_scheduled_at IS NULL
       OR (p_duration_minutes IS NOT NULL AND p_duration_minutes NOT BETWEEN 5 AND 480) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- 3. Claim.
    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.reschedule_visit',
        private.command_request_hash(jsonb_build_object('visit', p_visit_id, 'at', extract(epoch FROM p_new_scheduled_at)::text,
                                                        'doctor', p_doctor_id, 'duration', p_duration_minutes,
                                                        'overbook', v_overbook, 'off_duty_ok', v_off_duty_ok,
                                                        'block_ok', v_block_ok, 'notify', v_notify))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    -- 4. Lock the visit (commands on one visit run one after the other) and decide.
    SELECT v.status, v.scheduled_at, v.doctor_id, v.estimated_duration_minutes, v.patient_id, v.metadata, v.row_version
      INTO v_visit
      FROM public.visits v
     WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id
       FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'VISIT_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_version IS NOT NULL AND v_visit.row_version IS DISTINCT FROM p_expected_version THEN
        RAISE EXCEPTION 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    -- Booked, confirmed, or a no-show that is rebooked (R-7). A waiting, in-consultation, completed or cancelled visit is not moved.
    IF v_visit.status NOT IN ('booked', 'confirmed', 'no_show') THEN
        RAISE EXCEPTION 'VISIT_NOT_RESCHEDULABLE' USING ERRCODE = 'P0001';
    END IF;
    IF p_new_scheduled_at <= now() THEN
        RAISE EXCEPTION 'SLOT_IN_PAST' USING ERRCODE = 'P0001';
    END IF;
    v_doctor := coalesce(p_doctor_id, v_visit.doctor_id);
    v_duration := coalesce(p_duration_minutes, v_visit.estimated_duration_minutes, 15);
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;

    -- 5. The slot (unless overbooked): off duty, blocked and taken are evaluated independently, the visit never conflicts
    --    with itself, and each override clears only its own conflict (as register_and_book, 000099 G-1). A doctor who is not an
    --    active clinician is DOCTOR_NOT_FOUND (inside slot_conflicts; checked here too for an overbooked move).
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = v_doctor AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'DOCTOR_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- 000196 (CLQ-9, 6.1, 6.2): the conflicts are always computed (DOCTOR_NOT_FOUND for a non-clinician), and the doctor's day off
    -- (a weekly day off or an all-day block, D1/D3) refuses the booking whatever the flags. Nothing has been written yet.
    v_conflicts := private.slot_conflicts(p_tenant_id, v_doctor, p_new_scheduled_at, v_duration, v_tz, p_visit_id);
    IF private.doctor_day_off(p_tenant_id, v_doctor, (p_new_scheduled_at AT TIME ZONE v_tz)::date) THEN
        RAISE EXCEPTION 'SLOT_DAY_OFF' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_overbook THEN
        v_off_duty := 'off_duty' = ANY (v_conflicts);
        IF v_off_duty AND NOT v_off_duty_ok THEN
            RAISE EXCEPTION 'SLOT_OFF_DUTY' USING ERRCODE = 'P0001';
        ELSIF 'blocked' = ANY (v_conflicts) AND NOT v_block_ok THEN
            RAISE EXCEPTION 'SLOT_BLOCKED' USING ERRCODE = 'P0001';
        ELSIF 'taken' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000196 (D2, 6.4): overbooked means "really shares its slot"; an outside-hours move holds its own time (the trigger marks it).
    v_overbooked := v_overbook AND 'taken' = ANY (v_conflicts);

    -- 6. Write: the new time, doctor and duration, status back to booked (the confirmation is cleared; a no-show is rebooked).
    --    Two moves into one slot: the loser's UPDATE waits on the exclusion constraint, then fails with 23P01 (or a deadlock that
    --    survives one retry): SLOT_TAKEN.
    LOOP
        v_attempt := v_attempt + 1;
        BEGIN
            UPDATE public.visits
               SET scheduled_at = p_new_scheduled_at,
                   doctor_id = v_doctor,
                   estimated_duration_minutes = v_duration,
                   is_overbooked = v_overbooked,
                   status = 'booked',
                   metadata = coalesce(metadata, '{}'::jsonb) - 'clinic_confirmed' - 'confirmed_at' - 'confirmed_by'
                              - 'confirmed_via' - 'patient_confirmed',
                   updated_at = now()
             WHERE id = p_visit_id AND tenant_id = p_tenant_id
            RETURNING booked_outside_hours INTO v_outside;
            EXIT;
        EXCEPTION
            WHEN exclusion_violation THEN
                -- 000196 (CLQ-9, 6.5): a concurrent booking took the slot after the check. The user confirmed overbooking, so the
                -- write is retried once as overbooked (outside visits_no_double_booking); otherwise the slot is taken.
                IF v_overbook AND NOT v_overbooked AND v_attempt < 3 THEN
                    v_overbooked := true;
                ELSE
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
            WHEN deadlock_detected THEN
                IF v_attempt >= 3 THEN
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
        END;
    END LOOP;

    PERFORM private.log_command_audit(p_tenant_id, 'visit.reschedule', 'visit', p_visit_id,
        jsonb_build_object(
            'old_status', v_visit.status, 'new_status', 'booked', 'is_overbooked', v_overbooked,
            'booked_outside_hours', v_outside,
            'old_scheduled_at', to_char(v_visit.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'new_scheduled_at', to_char(p_new_scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));

    -- 7. The patient's message and the webhook event, in the same transaction.
    IF v_notify THEN
        SELECT p.full_name INTO v_patient FROM public.patients p WHERE p.id = v_visit.patient_id AND p.tenant_id = p_tenant_id;
        v_message := private.step_enqueue_visit_message(
            p_tenant_id, p_visit_id, v_visit.patient_id, 'appointment_rescheduled',
            jsonb_build_object(
                'patient_name', left(coalesce(NULLIF(btrim(v_patient.full_name), ''), 'Patient'), 200),
                'doctor_name', left(private.doctor_display_name(p_tenant_id, v_doctor), 200),
                'new_date_time', to_char(p_new_scheduled_at AT TIME ZONE v_tz, 'FMDD Mon YYYY, FMHH12:MI am')),
            'appointment_rescheduled:' || p_visit_id::text || ':' || extract(epoch FROM p_new_scheduled_at)::bigint::text);
    END IF;
    PERFORM public.enqueue_webhook_event(p_tenant_id, 'appointment.rescheduled', p_visit_id);

    SELECT v.row_version INTO v_row_version FROM public.visits v WHERE v.id = p_visit_id AND v.tenant_id = p_tenant_id;
    v_result := jsonb_build_object(
        'visit_id', p_visit_id,
        'row_version', v_row_version,
        'is_overbooked', v_overbooked,
        'message_enqueued', coalesce((v_message ->> 'enqueued')::boolean, false),
        'replayed', false
    );
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$
;
REVOKE ALL ON FUNCTION public.reschedule_visit(uuid, uuid, timestamp with time zone, uuid, uuid, integer, boolean, boolean, boolean, boolean, bigint) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.reschedule_visit(uuid, uuid, timestamp with time zone, uuid, uuid, integer, boolean, boolean, boolean, boolean, bigint) TO authenticated;
COMMENT ON FUNCTION public.reschedule_visit(uuid, uuid, timestamp with time zone, uuid, uuid, integer, boolean, boolean, boolean, boolean, bigint) IS
    $c$V2-08 08-04a (R-15), CLQ-9 (000196): moves a booked, confirmed or no-show visit to a new time (and optionally doctor and duration) in one transaction: the doctor's day off (a weekly day off or an all-day block) is SLOT_DAY_OFF whatever the flags; otherwise the slot is checked as register_and_book does (SLOT_OFF_DUTY, SLOT_BLOCKED, SLOT_TAKEN; the visit never conflicts with itself; p_overbook skips off-duty, blocked and taken; each override clears only its own conflict), a past time is SLOT_IN_PAST, the status goes back to booked (a no-show is rebooked, the confirmation is cleared), visit.reschedule audit row, the appointment_rescheduled message when p_notify (the patient has a mobile number) and the appointment.rescheduled webhook event. is_overbooked is set only when the new slot is really taken (D2); booked_outside_hours follows the new time through the visits_outside_hours trigger. appointments:edit. VISIT_NOT_RESCHEDULABLE (P0001) for any other status. Idempotent by p_client_request_id. Result: visit_id, is_overbooked, message_enqueued, replayed. 09E-07 (R-19): p_expected_version (DEFAULT NULL) is compared with the locked visit's row_version after the request-id replay and before any write (ROW_CHANGED, P0001); the result gains row_version.$c$;

CREATE OR REPLACE FUNCTION public.promote_waitlist_entry(p_tenant_id uuid, p_entry_id uuid, p_scheduled_at timestamp with time zone, p_client_request_id uuid, p_doctor_id uuid DEFAULT NULL::uuid, p_duration_minutes integer DEFAULT 15, p_overbook boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET lock_timeout TO '2s'
AS $function$
DECLARE
    v_uid uuid := auth.uid();
    v_overbook boolean := coalesce(p_overbook, false);
    v_duration integer := coalesce(p_duration_minutes, 15);
    v_replay jsonb;
    v_entry record;
    v_doctor uuid;
    v_tz text;
    v_conflicts text[];
    v_visit_id uuid;
    v_attempt integer := 0;
    v_overbooked boolean;
    v_result jsonb;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        RAISE EXCEPTION 'WAITLIST_ENTRY_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:edit') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_entry_id IS NULL OR p_scheduled_at IS NULL OR v_duration NOT BETWEEN 5 AND 480 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    v_replay := private.command_claim(
        p_tenant_id, p_client_request_id, 'public.promote_waitlist_entry',
        private.command_request_hash(jsonb_build_object('entry', p_entry_id, 'at', extract(epoch FROM p_scheduled_at)::text,
                                                        'doctor', p_doctor_id, 'duration', v_duration, 'overbook', v_overbook))
    );
    IF v_replay IS NOT NULL THEN
        RETURN v_replay;
    END IF;

    SELECT w.patient_id, w.doctor_id, w.status INTO v_entry
      FROM public.waitlist_entries w
     WHERE w.id = p_entry_id AND w.tenant_id = p_tenant_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'WAITLIST_ENTRY_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_entry.status <> 'waiting' THEN
        RAISE EXCEPTION 'WAITLIST_ENTRY_CLOSED' USING ERRCODE = 'P0001';
    END IF;
    IF p_scheduled_at <= now() THEN
        RAISE EXCEPTION 'SLOT_IN_PAST' USING ERRCODE = 'P0001';
    END IF;
    v_doctor := coalesce(v_entry.doctor_id, p_doctor_id);
    IF v_doctor IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;

    -- 000196 (CLQ-9, 6.1, 6.2): the conflicts are always computed (DOCTOR_NOT_FOUND for a non-clinician), and the doctor's day off
    -- (a weekly day off or an all-day block, D1/D3) refuses the booking whatever the flags. Nothing has been written yet.
    v_conflicts := private.slot_conflicts(p_tenant_id, v_doctor, p_scheduled_at, v_duration, v_tz);
    IF private.doctor_day_off(p_tenant_id, v_doctor, (p_scheduled_at AT TIME ZONE v_tz)::date) THEN
        RAISE EXCEPTION 'SLOT_DAY_OFF' USING ERRCODE = 'P0001';
    END IF;
    -- p_overbook is "staff confirmed the warning" (this command has no per-conflict overrides).
    IF NOT v_overbook THEN
        IF 'off_duty' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_OFF_DUTY' USING ERRCODE = 'P0001';
        ELSIF 'blocked' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_BLOCKED' USING ERRCODE = 'P0001';
        ELSIF 'taken' = ANY (v_conflicts) THEN
            RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 000196 (D2, 6.4): overbooked means "really shares its slot"; an outside-hours booking holds its own time (the trigger marks it).
    v_overbooked := v_overbook AND 'taken' = ANY (v_conflicts);

    LOOP
        v_attempt := v_attempt + 1;
        BEGIN
            v_visit_id := private.step_create_visit(p_tenant_id, v_entry.patient_id, v_doctor, 'scheduled', p_scheduled_at,
                                                    v_duration, 'Booked from waitlist', v_overbooked);
            EXIT;
        EXCEPTION
            WHEN exclusion_violation THEN
                -- 000196 (CLQ-9, 6.5): a concurrent booking took the slot after the check. The user confirmed overbooking, so the
                -- write is retried once as overbooked (outside visits_no_double_booking); otherwise the slot is taken.
                IF v_overbook AND NOT v_overbooked AND v_attempt < 3 THEN
                    v_overbooked := true;
                ELSE
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
            WHEN deadlock_detected THEN
                IF v_attempt >= 3 THEN
                    RAISE EXCEPTION 'SLOT_TAKEN' USING ERRCODE = 'P0001';
                END IF;
        END;
    END LOOP;

    UPDATE public.waitlist_entries SET status = 'promoted', promoted_visit_id = v_visit_id
     WHERE id = p_entry_id AND tenant_id = p_tenant_id;
    PERFORM private.log_command_audit(p_tenant_id, 'waitlist.promote', 'waitlist', p_entry_id,
                                      jsonb_build_object('promoted_visit_id', v_visit_id));
    -- 000196 (L-2): the override outcome (the stored values; visit.create carries them too).
    PERFORM private.log_command_audit(p_tenant_id, 'visit.auto_promoted_from_waitlist', 'visit', v_visit_id,
                                      jsonb_build_object('promoted_from_waitlist_id', p_entry_id, 'promoted_visit_id', v_visit_id,
                                                         'is_overbooked', v_overbooked,
                                                         'booked_outside_hours', (SELECT v.booked_outside_hours FROM public.visits v
                                                                                   WHERE v.id = v_visit_id)));

    v_result := jsonb_build_object('entry_id', p_entry_id, 'visit_id', v_visit_id, 'replayed', false);
    RETURN private.command_complete(p_tenant_id, p_client_request_id, v_result);
END;
$function$
;
REVOKE ALL ON FUNCTION public.promote_waitlist_entry(uuid, uuid, timestamptz, uuid, uuid, integer, boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.promote_waitlist_entry(uuid, uuid, timestamptz, uuid, uuid, integer, boolean) TO authenticated;
COMMENT ON FUNCTION public.promote_waitlist_entry(uuid, uuid, timestamptz, uuid, uuid, integer, boolean) IS
    'V2-08 08-04a (R-15), CLQ-9 (000196): books a waiting waitlist entry into a chosen future slot in one transaction: the doctor (the entry''s own, else p_doctor_id), the doctor''s day off (a weekly day off or an all-day block) refused as SLOT_DAY_OFF whatever p_overbook, the slot checked as register_and_book does unless p_overbook (SLOT_OFF_DUTY, SLOT_BLOCKED, SLOT_TAKEN), the booked visit ("Booked from waitlist"; is_overbooked only when the slot is really taken, booked_outside_hours by the trigger), the entry marked promoted, waitlist.promote and visit.auto_promoted_from_waitlist audit rows. appointments:edit. WAITLIST_ENTRY_NOT_FOUND (P0002); WAITLIST_ENTRY_CLOSED, SLOT_IN_PAST (P0001). Idempotent by p_client_request_id. Result: entry_id, visit_id, replayed.';

-- 7. api_v1_refusal: SLOT_DAY_OFF is SLOT_UNAVAILABLE (000178 body otherwise unchanged) ------------------------------------------
CREATE OR REPLACE FUNCTION private.api_v1_refusal(p_message text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO ''
AS $function$
    SELECT CASE
        WHEN p_message = 'SLOT_TAKEN' THEN 'SLOT_TAKEN'
        WHEN p_message IN ('SLOT_OFF_DUTY', 'SLOT_BLOCKED', 'SLOT_IN_PAST', 'SLOT_DAY_OFF') THEN 'SLOT_UNAVAILABLE'
        WHEN p_message = 'ROW_CHANGED' THEN 'ROW_CHANGED'
        WHEN p_message IN ('VISIT_NOT_FOUND', 'PATIENT_NOT_FOUND', 'DOCTOR_NOT_FOUND', 'NOT_FOUND', 'SUBJECT_MISMATCH',
                           'PATIENT_RESTRICTED') THEN 'NOT_FOUND'
        WHEN p_message = 'INPUT_INVALID' THEN 'VALIDATION_FAILED'
        WHEN p_message IN ('VISIT_NOT_RESCHEDULABLE', 'VISIT_NOT_CANCELLABLE') THEN 'INVALID_STATE'
        WHEN p_message = 'IDEMPOTENCY_MISMATCH' THEN 'IDEMPOTENCY_MISMATCH'
        WHEN p_message = 'FORBIDDEN' THEN 'SCOPE_DENIED'
        ELSE NULL
    END
$function$
;

-- 8. private.slot_board_core ----------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.slot_board_core(p_tenant_id uuid, p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL)
RETURNS TABLE (slot_start timestamptz, slot_end timestamptz, booked integer, held boolean)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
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
       AND authz.role_has_permission(m.role, 'consultations:edit');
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
        SELECT DISTINCT
               ((sh.s_start + make_interval(mins => n * v_step)) AT TIME ZONE v_tz) AS g_start,
               ((sh.s_start + make_interval(mins => (n + 1) * v_step)) AT TIME ZONE v_tz) AS g_end
          FROM shifts sh
         CROSS JOIN LATERAL generate_series(
               0, greatest(floor(extract(epoch FROM (sh.s_end - sh.s_start)) / 60 / v_step)::integer - 1, -1)) AS n
    ),
    -- The slot's range is built for every slot (not only when a visit is compared), so a slot whose end is before its start (a shift
    -- across the spring-forward gap) raises 22000 exactly as available_slots_core does (schedule_range.test.sql case 19).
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
$$;
REVOKE ALL ON FUNCTION private.slot_board_core(uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.slot_board_core(uuid, uuid, date, uuid) IS
    'CLQ-9 (000196): the slot grid of private.available_slots_core (shifts, slot length, clinic zone, minus blocks, none before now()) with, per slot, booked (count of the doctor''s overlapping scheduled visits that are not cancelled or no-show, overbooked included, p_exclude_visit_id excepted) and held (one of them is not overbooked). {slots where NOT held} = available_slots_core (pgTAP parity). The caller has authorised the clinic; no API grant.';

-- helper: the weekday's shifts of a doctor as [{start, end}] (data for the warning text, not a rule)
CREATE FUNCTION private.doctor_day_shifts(p_tenant_id uuid, p_doctor_id uuid, p_local_date date)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT coalesce((
        SELECT jsonb_agg(jsonb_build_object('start', s.value ->> 'start', 'end', s.value ->> 'end') ORDER BY s.value ->> 'start')
          FROM public.memberships m
         CROSS JOIN LATERAL (SELECT private.effective_schedule(m.availability_schedule)
                                    -> (ARRAY['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
                                       )[extract(isodow FROM p_local_date)::integer] AS d) x
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN coalesce((x.d ->> 'enabled')::boolean, false)
                                                      THEN coalesce(x.d -> 'shifts', '[]'::jsonb) ELSE '[]'::jsonb END) s
         WHERE m.tenant_id = p_tenant_id AND m.user_id = p_doctor_id AND m.status = 'active'
           AND authz.role_has_permission(m.role, 'consultations:edit')), '[]'::jsonb)
$$;
REVOKE ALL ON FUNCTION private.doctor_day_shifts(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.doctor_day_shifts(uuid, uuid, date) IS
    'CLQ-9 (000196): the doctor''s effective shifts on the weekday of a clinic-local date as [{start, end}] ("HH:MM", by start); [] on a disabled day or for a non-clinician. Data for the warning text, not a rule. No API grant.';

-- 9. public.slot_board ----------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.slot_board(p_doctor_id uuid, p_date date, p_exclude_visit_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.full_tenant_ids() LIMIT 1);
    v_day_off boolean;
BEGIN
    IF v_tenant IS NULL OR p_doctor_id IS NULL OR p_date IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(v_tenant, 'appointments:view') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- Not a clinician of the session's clinic (another clinic's doctor id included): the same answer as an empty slot list.
    PERFORM 1 FROM public.memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = p_doctor_id AND m.status = 'active'
       AND authz.role_has_permission(m.role, 'consultations:edit');
    IF NOT FOUND THEN
        RETURN jsonb_build_object('day_off', false, 'shifts', '[]'::jsonb, 'slots', '[]'::jsonb);
    END IF;
    v_day_off := private.doctor_day_off(v_tenant, p_doctor_id, p_date);
    RETURN jsonb_build_object(
        'day_off', v_day_off,
        'shifts', private.doctor_day_shifts(v_tenant, p_doctor_id, p_date),
        'slots', CASE WHEN v_day_off THEN '[]'::jsonb ELSE (
            SELECT coalesce(jsonb_agg(jsonb_build_object('start', c.slot_start, 'end', c.slot_end, 'booked', c.booked, 'held', c.held)
                                      ORDER BY c.slot_start), '[]'::jsonb)
              FROM private.slot_board_core(v_tenant, p_doctor_id, p_date, p_exclude_visit_id) c) END);
END;
$$;
REVOKE ALL ON FUNCTION public.slot_board(uuid, date, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.slot_board(uuid, date, uuid) TO authenticated;
COMMENT ON FUNCTION public.slot_board(uuid, date, uuid) IS
    'CLQ-9 (000196, D5): the doctor''s slot board on a clinic-local date for the session''s active full clinic (NULL for a locked clinic or a NULL argument), appointments:view (FORBIDDEN, 42501): {day_off, shifts: [{start, end}], slots: [{start, end, booked, held}]} from private.slot_board_core (slots is [] on a day off). Counts only: no patient or visit id. A doctor who is not a clinician of the clinic gives {day_off: false, shifts: [], slots: []}. SECURITY DEFINER wrapper (an invoker cannot call the private core); the tenant never comes from an argument.';

-- 10. public.slot_check ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.slot_check(p_doctor_id uuid, p_start timestamptz, p_duration_minutes integer, p_exclude_visit_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.full_tenant_ids() LIMIT 1);
    v_tz text;
    v_conflicts text[];
    v_local_date date;
    v_booked integer;
BEGIN
    IF v_tenant IS NULL OR p_doctor_id IS NULL OR p_start IS NULL OR p_duration_minutes IS NULL THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(v_tenant, 'appointments:view') THEN
        RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_duration_minutes NOT BETWEEN 5 AND 480 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = v_tenant;
    -- The booking command's own rule; DOCTOR_NOT_FOUND (P0002) unless the doctor is an active clinician of this clinic.
    v_conflicts := private.slot_conflicts(v_tenant, p_doctor_id, p_start, p_duration_minutes, v_tz, p_exclude_visit_id);
    v_local_date := (p_start AT TIME ZONE v_tz)::date;
    SELECT count(*)::integer INTO v_booked
      FROM public.visits v
     WHERE v.tenant_id = v_tenant AND v.doctor_id = p_doctor_id AND v.origin_type = 'scheduled'
       AND v.scheduled_at IS NOT NULL AND v.status NOT IN ('cancelled', 'no_show')
       AND (p_exclude_visit_id IS NULL OR v.id <> p_exclude_visit_id)
       -- M-1: the sargable bound (a visit is at most 480 minutes, visits_duration_range), then the exact overlap.
       AND v.scheduled_at < p_start + make_interval(mins => p_duration_minutes)
       AND v.scheduled_at > p_start - interval '480 minutes'
       AND public.visit_slot(v.scheduled_at, v.estimated_duration_minutes)
           && tstzrange(p_start, p_start + make_interval(mins => p_duration_minutes), '[)');
    RETURN jsonb_build_object(
        'day_off', private.doctor_day_off(v_tenant, p_doctor_id, v_local_date),
        'outside_hours', 'off_duty' = ANY (v_conflicts),
        'blocked', 'blocked' = ANY (v_conflicts),
        'held', 'taken' = ANY (v_conflicts),
        'booked', v_booked,
        'in_past', p_start <= now(),
        'shifts', private.doctor_day_shifts(v_tenant, p_doctor_id, v_local_date));
END;
$$;
REVOKE ALL ON FUNCTION public.slot_check(uuid, timestamptz, integer, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.slot_check(uuid, timestamptz, integer, uuid) TO authenticated;
COMMENT ON FUNCTION public.slot_check(uuid, timestamptz, integer, uuid) IS
    'CLQ-9 (000196): what booking the doctor at [p_start, p_start + duration) would conflict with, for the session''s active full clinic (NULL for a locked clinic or a NULL argument), appointments:view (FORBIDDEN, 42501): {day_off, outside_hours, blocked, held (from private.slot_conflicts, the command''s own rule), booked (overlapping scheduled visits that are not cancelled or no-show, overbooked included), in_past, shifts}. p_exclude_visit_id: the visit being moved. INPUT_INVALID for a duration outside 5-480; DOCTOR_NOT_FOUND (P0002) for a doctor who is not a clinician of the clinic. A display aid before the confirm; the commands decide. Counts only. SECURITY DEFINER; the tenant never comes from an argument.';

-- 11. public.today_board (000170 body; the visit object gains booked_outside_hours and created_at) ---------------------------------------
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

    -- 000170 (F-9): the board's live invoices (the visit's latest that is not cancelled or void, as before) and their net paid in one aggregate.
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
               'booked_outside_hours', v.booked_outside_hours,
               'created_at', v.created_at,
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
COMMENT ON FUNCTION public.today_board(uuid, text, uuid, date) IS
    'V2-09e 09E-06 (R-9, R-12): Today''s board in one read, a new INVOKER read; no table, policy or grant change beyond EXECUTE. appointments:view in p_tenant_id; NULL for another clinic, a forged tenant, no session or an unknown mode. Returns time_zone, versions (same snapshot), doctors and the clinic day''s visits with only the fields a row shows (an allergy flag, never allergen names). The invoice, vitals, allergy and follow-up parts are gated as the page gated them. SECURITY INVOKER: RLS applies to every table it reads. CLQ-9 (000196): each visit object also carries booked_outside_hours (the outside-hours marker) and created_at (the booking order).';

-- 12. public.schedule_range (000130 body; visits gain booked_outside_hours and created_at; slots via slot_board, plus slot_load) ----------
CREATE OR REPLACE FUNCTION public.schedule_range(p_tenant_id uuid, p_from date, p_to date, p_include_slots boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    c_max_days constant integer := 42;
    v_tz text;
    v_zone text;
    v_start timestamptz;
    v_end timestamptz;
    v_versions jsonb;
    v_clinicians jsonb;
    v_blocks jsonb;
    v_visits jsonb;
    v_waitlist jsonb;
    v_slots jsonb;
    v_slot_load jsonb;
    v_out jsonb;
BEGIN
    IF auth.uid() IS NULL OR p_tenant_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_include_slots IS NULL THEN
        RETURN NULL;
    END IF;
    IF p_to < p_from OR p_to - p_from + 1 > c_max_days THEN
        RETURN NULL;
    END IF;
    IF NOT public.has_permission(p_tenant_id, 'appointments:view') THEN
        RETURN NULL;
    END IF;

    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = p_tenant_id;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- The database's own resolution of the stored zone (case-insensitive IANA name, else Asia/Kolkata), as today_board reads it.
    SELECT z.name INTO v_zone FROM pg_catalog.pg_timezone_names z WHERE lower(z.name) = lower(v_tz) ORDER BY z.name LIMIT 1;
    v_zone := coalesce(v_zone, 'Asia/Kolkata');
    v_start := p_from::timestamp AT TIME ZONE v_zone;
    v_end := (p_to + 1)::timestamp AT TIME ZONE v_zone;

    SELECT jsonb_build_object('schedule', max(cv.version) FILTER (WHERE cv.domain = 'schedule'),
                              'queue', max(cv.version) FILTER (WHERE cv.domain = 'queue'))
      INTO v_versions
      FROM public.clinic_versions cv
     WHERE cv.tenant_id = p_tenant_id AND cv.domain IN ('schedule', 'queue');

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', m.user_id,
               'full_name', m.full_name,
               'specialty', m.default_specialty,
               'slot_minutes', greatest(coalesce(m.default_slot_duration_minutes, 15), 5),
               'schedule', coalesce(m.availability_schedule, '{
      "monday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "tuesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "wednesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "thursday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "friday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "saturday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
      "sunday": {"enabled": false, "shifts": []}
    }'::jsonb)
           ) ORDER BY m.created_at, m.user_id), '[]'::jsonb)
      INTO v_clinicians
      FROM public.memberships m
     WHERE m.tenant_id = p_tenant_id
       AND m.status = 'active'
       AND (m.role = 'doctor' OR (m.role = 'owner' AND coalesce((SELECT t.owner_is_practicing_doctor FROM public.tenants t WHERE t.id = p_tenant_id), true)));

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', b.id, 'doctor_id', b.doctor_id, 'start_time', b.start_time, 'end_time', b.end_time, 'all_day', b.all_day, 'reason', b.reason
           ) ORDER BY b.start_time, b.id), '[]'::jsonb)
      INTO v_blocks
      FROM public.schedule_blocks b
     WHERE b.tenant_id = p_tenant_id AND b.start_time < v_end AND b.end_time >= v_start;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', v.id,
               'patient_id', v.patient_id,
               'doctor_id', v.doctor_id,
               'status', v.status,
               'scheduled_at', v.scheduled_at,
               'estimated_duration_minutes', v.estimated_duration_minutes,
               'is_overbooked', v.is_overbooked,
               'booked_outside_hours', v.booked_outside_hours,
               'created_at', v.created_at,
               'signed_at', v.signed_at,
               'row_version', v.row_version,
               'clinic_confirmed', v.metadata ->> 'clinic_confirmed',
               'patient_confirmed', v.metadata ->> 'patient_confirmed',
               'patient_name', p.full_name
           ) ORDER BY v.scheduled_at, v.id), '[]'::jsonb)
      INTO v_visits
      FROM public.visits v
      LEFT JOIN public.patients p ON p.id = v.patient_id AND p.tenant_id = p_tenant_id
     WHERE v.tenant_id = p_tenant_id
       AND v.scheduled_at >= v_start AND v.scheduled_at < v_end
       AND v.status <> 'cancelled';

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', w.id, 'target_date', w.target_date, 'doctor_id', w.doctor_id, 'priority', w.priority, 'time_window', w.time_window,
               'created_at', w.created_at, 'patient_name', p.full_name
           ) ORDER BY w.priority DESC, w.created_at, w.id), '[]'::jsonb)
      INTO v_waitlist
      FROM public.waitlist_entries w
      LEFT JOIN public.patients p ON p.id = w.patient_id AND p.tenant_id = p_tenant_id
     WHERE w.tenant_id = p_tenant_id AND w.status = 'waiting' AND w.target_date BETWEEN p_from AND p_to;

    v_out := jsonb_build_object('zone', v_tz, 'server_now', now(), 'versions', v_versions, 'clinicians', v_clinicians, 'blocks', v_blocks,
                                'visits', v_visits, 'waitlist', v_waitlist);

    IF p_include_slots AND p_tenant_id IS DISTINCT FROM (SELECT authz.full_tenant_ids() LIMIT 1) THEN
        -- 000196 (L-3): public.slot_board reads the session's active full clinic, not p_tenant_id. For any other clinic (a member's
        -- second clinic, a locked clinic) no slot data is attached rather than another clinic's grid.
        v_out := v_out || jsonb_build_object('slots', '[]'::jsonb, 'slot_load', '[]'::jsonb);
    ELSIF p_include_slots THEN
        -- 000196 (CLQ-9): one public.slot_board per clinician and date (the definer read of the same grid; an INVOKER function cannot
        -- call the private core). `slots` keeps its shape and content: the entries that are not held, which equal
        -- public.available_slots (pgTAP parity). `slot_load` adds every grid slot with its booked count and held flag, and the day off.
        WITH c AS (
            SELECT (e ->> 'id')::uuid AS doctor_id, o AS ord FROM jsonb_array_elements(v_clinicians) WITH ORDINALITY x(e, o)
        ), b AS (
            SELECT c.doctor_id, c.ord, d.day::date AS day, public.slot_board(c.doctor_id, d.day::date) AS board
              FROM c CROSS JOIN generate_series(p_from, p_to, interval '1 day') d(day)
        ), g AS (
            SELECT b.doctor_id, b.ord, b.day, coalesce((b.board ->> 'day_off')::boolean, false) AS day_off,
                   (SELECT coalesce(jsonb_agg(jsonb_build_array(
                               (extract(hour FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)) * 60
                                + extract(minute FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)))::integer,
                               round(extract(epoch FROM ((s ->> 'end')::timestamptz - (s ->> 'start')::timestamptz)) / 60)::integer
                           ) ORDER BY (s ->> 'start')::timestamptz) FILTER (WHERE NOT (s ->> 'held')::boolean), '[]'::jsonb)
                      FROM jsonb_array_elements(coalesce(b.board -> 'slots', '[]'::jsonb)) s) AS free_slots,
                   (SELECT coalesce(jsonb_agg(jsonb_build_array(
                               (extract(hour FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)) * 60
                                + extract(minute FROM ((s ->> 'start')::timestamptz AT TIME ZONE v_zone)))::integer,
                               round(extract(epoch FROM ((s ->> 'end')::timestamptz - (s ->> 'start')::timestamptz)) / 60)::integer,
                               (s ->> 'booked')::integer,
                               CASE WHEN (s ->> 'held')::boolean THEN 1 ELSE 0 END
                           ) ORDER BY (s ->> 'start')::timestamptz), '[]'::jsonb)
                      FROM jsonb_array_elements(coalesce(b.board -> 'slots', '[]'::jsonb)) s) AS load_slots
              FROM b
        )
        SELECT coalesce(jsonb_agg(jsonb_build_object('doctor_id', g.doctor_id, 'date', g.day, 'slots', g.free_slots) ORDER BY g.ord, g.day)
                            FILTER (WHERE jsonb_array_length(g.free_slots) > 0), '[]'::jsonb),
               coalesce(jsonb_agg(jsonb_build_object('doctor_id', g.doctor_id, 'date', g.day, 'day_off', g.day_off, 'slots', g.load_slots)
                                  ORDER BY g.ord, g.day)
                            FILTER (WHERE g.day_off OR jsonb_array_length(g.load_slots) > 0), '[]'::jsonb)
          INTO v_slots, v_slot_load
          FROM g;
        v_out := v_out || jsonb_build_object('slots', v_slots, 'slot_load', v_slot_load);
    END IF;

    RETURN v_out;
END;
$function$
;
COMMENT ON FUNCTION public.schedule_range(uuid, date, date, boolean) IS
    'V2-09e 09E-12 (R-10), CLQ-9 (000196): the Schedule of a range of clinic dates (at most 42) in one read, INVOKER. appointments:view in p_tenant_id; NULL for another clinic, a forged tenant, no session, a NULL argument, a reversed range or more than 42 days. Returns zone, server_now, versions {schedule, queue} (same snapshot), clinicians (id, full_name, specialty, slot_minutes, effective weekly schedule), blocks, the range''s non-cancelled scheduled visits with the fields the cards and sheets use plus row_version, booked_outside_hours and created_at, the waiting waitlist entries, and (unless p_include_slots is false) from one public.slot_board per clinician and date: slots, the free slots as [start minute from local midnight, length] (unchanged: equal to public.available_slots), and slot_load, [{doctor_id, date, day_off, slots: [[start minute, length, booked, held 1/0], ...]}] for the dates with a grid or a day off. slots and slot_load are [] when p_tenant_id is not the session''s active full clinic (slot_board reads only that clinic). SECURITY INVOKER: RLS applies to every table it reads.';

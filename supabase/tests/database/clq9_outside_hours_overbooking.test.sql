-- clq9_outside_hours_overbooking.test.sql — CLQ-9 (migration 000196; PO decisions D1-D7, 2026-12-10).
--   1. visits.booked_outside_hours: type, default, no grant to authenticated; the visits_outside_hours trigger on insert, move, walk-in,
--      a status-only update and a write of the flag alone (ignored); a flag-only write does not bump row_version.
--   2. private.visit_outside_hours = ('off_duty' = ANY(private.slot_conflicts(...))) for 96 quarter-hours x 7 weekdays, for a doctor with
--      two shifts and one with a NULL schedule, in Asia/Kolkata and America/New_York.
--   3. private.doctor_day_off: a disabled weekday, an enabled day with no shifts, the NULL schedule's Sunday, all-day blocks (D3), a
--      partial block, a working day, a non-clinician.
--   4. A day off refuses register_and_book, reschedule_visit and promote_waitlist_entry with every flag combination (SLOT_DAY_OFF); nothing
--      is written and the claim is released (the same request id books a working day afterwards).
--   5. api_v1_book / api_v1_reschedule stay strict: a day off and outside hours are SLOT_UNAVAILABLE, a taken slot SLOT_TAKEN (no 500).
--   6. The patient link stays strict (outside hours, day off: slot_unavailable; taken: slot_taken) and clears the marker when it moves
--      an outside-hours visit into the shifts.
--   7. public.slot_board: counts (overbooked counted; cancelled, no-show and the excluded visit not), held, parity with available_slots
--      for five fixtures, day off, another clinic's doctor, grants, a locked clinic.
--   8. public.slot_check: each cause, a non-clinician, a bad duration.
--   9. The staff commands (D2): an outside-hours override is not overbooked and holds its time; an overbook into a taken slot is.
-- The file rolls back. Synthetic data only.
begin;
select plan(85);
-- V2-14 000201 (D-9, SEC-14-019): the sensitive commands refuse a JWT whose session is not live. Every user this file creates gets a
-- live auth.sessions row with id = user id, and the claims below carry it as session_id (rolled back with the file).
create function pg_temp.b3_live_session() returns trigger language plpgsql as $b3$
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (new.id, new.id, now(), now()) on conflict do nothing;
  return new;
end
$b3$;
create trigger b3_live_session after insert on auth.users for each row execute function pg_temp.b3_live_session();

-- Fixtures -----------------------------------------------------------------------------------------------------------------------------
-- Clinic A (Asia/Kolkata): owner 101; D1 102 works Mon-Fri 10:00-13:00 and 17:00-21:00, Saturday enabled with no shifts, Sunday off;
-- D2 103 the NULL (default) schedule; D3 104 Thursday 00:30-02:00 only (the night shift: the previous UTC day); receptionist 105, nurse 106.
-- Clinic B: owner 201, doctor 202. Clinic N (America/New_York): owner 301; N1 302 = D1's schedule; N2 303 NULL. Clinic L (locked): owner 401.
insert into auth.users (id, email) values
  ('c1960000-0000-4000-8000-000000000101', 'c196-owner-a@example.test'),
  ('c1960000-0000-4000-8000-000000000102', 'c196-d1-a@example.test'),
  ('c1960000-0000-4000-8000-000000000103', 'c196-d2-a@example.test'),
  ('c1960000-0000-4000-8000-000000000104', 'c196-d3-a@example.test'),
  ('c1960000-0000-4000-8000-000000000105', 'c196-receptionist-a@example.test'),
  ('c1960000-0000-4000-8000-000000000106', 'c196-nurse-a@example.test'),
  ('c1960000-0000-4000-8000-000000000201', 'c196-owner-b@example.test'),
  ('c1960000-0000-4000-8000-000000000202', 'c196-doctor-b@example.test'),
  ('c1960000-0000-4000-8000-000000000301', 'c196-owner-n@example.test'),
  ('c1960000-0000-4000-8000-000000000302', 'c196-n1@example.test'),
  ('c1960000-0000-4000-8000-000000000303', 'c196-n2@example.test'),
  ('c1960000-0000-4000-8000-000000000401', 'c196-owner-l@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1960000-0000-4000-8000-00000000000a', 'Synthetic CLQ-9 Clinic A', 'Asia/Kolkata'),
  ('c1960000-0000-4000-8000-00000000000b', 'Synthetic CLQ-9 Clinic B', 'Asia/Kolkata'),
  ('c1960000-0000-4000-8000-00000000000e', 'Synthetic CLQ-9 Clinic N', 'America/New_York'),
  ('c1960000-0000-4000-8000-00000000000c', 'Synthetic CLQ-9 Clinic L', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id::text like 'c1960000-%' and s.status = 'incomplete';
update public.tenant_subscriptions set status = 'expired', access_ends_at = now() - interval '1 day'
 where tenant_id = 'c1960000-0000-4000-8000-00000000000c';
create temp table sched(k text primary key, v jsonb) on commit drop;
insert into sched values
  ('two', '{
     "monday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
     "tuesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
     "wednesday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
     "thursday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
     "friday": {"enabled": true, "shifts": [{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]},
     "saturday": {"enabled": true, "shifts": []},
     "sunday": {"enabled": false, "shifts": []}}'),
  ('night', '{
     "monday": {"enabled": false, "shifts": []}, "tuesday": {"enabled": false, "shifts": []}, "wednesday": {"enabled": false, "shifts": []},
     "thursday": {"enabled": true, "shifts": [{"start": "00:30", "end": "02:00"}]}, "friday": {"enabled": false, "shifts": []},
     "saturday": {"enabled": false, "shifts": []}, "sunday": {"enabled": false, "shifts": []}}');
insert into public.memberships (user_id, tenant_id, role, full_name, availability_schedule, default_slot_duration_minutes) values
  ('c1960000-0000-4000-8000-000000000101', 'c1960000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A', null, null),
  ('c1960000-0000-4000-8000-000000000102', 'c1960000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor One', (select v from sched where k = 'two'), 15),
  ('c1960000-0000-4000-8000-000000000103', 'c1960000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Two', null, 15),
  ('c1960000-0000-4000-8000-000000000104', 'c1960000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Three', (select v from sched where k = 'night'), 15),
  ('c1960000-0000-4000-8000-000000000105', 'c1960000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist', null, null),
  ('c1960000-0000-4000-8000-000000000106', 'c1960000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse', null, null),
  ('c1960000-0000-4000-8000-000000000201', 'c1960000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B', null, null),
  ('c1960000-0000-4000-8000-000000000202', 'c1960000-0000-4000-8000-00000000000b', 'doctor', 'Synthetic Doctor B', (select v from sched where k = 'two'), 15),
  ('c1960000-0000-4000-8000-000000000301', 'c1960000-0000-4000-8000-00000000000e', 'owner', 'Synthetic Owner N', null, null),
  ('c1960000-0000-4000-8000-000000000302', 'c1960000-0000-4000-8000-00000000000e', 'doctor', 'Synthetic Doctor N1', (select v from sched where k = 'two'), 15),
  ('c1960000-0000-4000-8000-000000000303', 'c1960000-0000-4000-8000-00000000000e', 'doctor', 'Synthetic Doctor N2', null, 15),
  ('c1960000-0000-4000-8000-000000000401', 'c1960000-0000-4000-8000-00000000000c', 'owner', 'Synthetic Owner L', null, null);
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1960000-0000-4000-8000-000000001001', 'c1960000-0000-4000-8000-00000000000a', 'Synthetic CLQ9 Patient One', '+919000019601', 'c1960000-0000-4000-8000-000000000101'),
  ('c1960000-0000-4000-8000-000000001002', 'c1960000-0000-4000-8000-00000000000a', 'Synthetic CLQ9 Patient Two', '+919000019602', 'c1960000-0000-4000-8000-000000000101');

-- M = a Monday at least four weeks ahead (every time below is in the future and inside the patient link's 90 days); d(n) = M + n.
create function pg_temp.d(n integer) returns date language sql stable as $f$
  select ((current_date + 28) - extract(isodow from current_date + 28)::integer + 1) + n
$f$;
create function pg_temp.at(p_day date, p_time text, p_zone text default 'Asia/Kolkata') returns timestamptz language sql stable as $f$
  select (p_day + p_time::time) at time zone p_zone
$f$;
create function pg_temp.uid(p text) returns uuid language sql immutable as $f$ select ('c1960000-0000-4000-8000-000000000' || p)::uuid $f$;
create function pg_temp.vid(p text) returns uuid language sql immutable as $f$ select ('c1960000-0000-4000-8000-00000000' || p)::uuid $f$;
-- The first column of p_sql as a signed-in member acting in p_tenant (default A); 'error:<sqlstate>:<message>' on an error; rolled back.
-- p_probe (as the superuser, after p_sql, in the same rolled-back transaction) replaces the answer when given.
create function pg_temp.val_as(p_user text, p_sql text, p_probe text default null, p_tenant text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(p_user), 'session_id', pg_temp.uid(p_user), 'role', 'authenticated', 'aal', 'aal1',
      'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1960000-0000-4000-8000-00000000000' || p_tenant)::uuid)::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
    if p_probe is not null then
      execute p_probe into v_out;
    end if;
    raise exception 'c196 sentinel' using errcode = 'P0S03';
  exception
    when sqlstate 'P0S03' then null;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
-- Runs p_sql and answers its error message ('-' when none): lets a probe look at the database after a refused command.
create function pg_temp.swallow(p_sql text) returns text language plpgsql as $f$
begin
  execute p_sql;
  return '-';
exception when others then
  return sqlerrm;
end;
$f$;
-- p_first (its error swallowed), then the first column of p_then: '<first error>|<then>'.
create function pg_temp.then2(p_first text, p_then text) returns text language plpgsql as $f$
declare v_out text;
begin
  v_out := pg_temp.swallow(p_first);
  execute p_then into strict v_out using v_out;
  return v_out;
end;
$f$;
grant execute on function pg_temp.swallow(text), pg_temp.then2(text, text) to authenticated, anon;
create function pg_temp.api(p_sql text) returns jsonb language plpgsql as $f$
declare v_out jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  execute p_sql into v_out;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
exception when others then
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return jsonb_build_object('error', sqlstate || ':' || sqlerrm);
end $f$;
create function pg_temp.h(p text) returns text language sql as $f$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $f$;
create function pg_temp.s(p text) returns text language sql as $f$ select pg_temp.h(pg_temp.h(p)) $f$;
create function pg_temp.code(p jsonb) returns text language sql as $f$ select coalesce(p ->> 'code', case when (p ->> 'ok')::boolean then 'ok' end, p ->> 'error') $f$;
grant execute on function pg_temp.h(text) to anon;
-- The board of (doctor, date) as the receptionist of A (optional excluded visit).
create function pg_temp.board(p_doctor text, p_day date, p_exclude uuid default null, p_user text default '105', p_tenant text default 'a') returns text language sql as $f$
  select pg_temp.val_as(p_user, format('select public.slot_board(%L, %L, %L)::text', pg_temp.uid(p_doctor), p_day, p_exclude), null, p_tenant)
$f$;
-- The free slots of the board ([[start, end], ...] where not held) and of public.available_slots, in the same form, as the receptionist.
create function pg_temp.board_free(p_doctor text, p_day date, p_exclude uuid default null) returns jsonb language sql as $f$
  select coalesce((select jsonb_agg(jsonb_build_array((s ->> 'start')::timestamptz, (s ->> 'end')::timestamptz) order by (s ->> 'start')::timestamptz)
                     from jsonb_array_elements(pg_temp.board(p_doctor, p_day, p_exclude)::jsonb -> 'slots') s where not (s ->> 'held')::boolean), '[]'::jsonb)
$f$;
create function pg_temp.avail(p_doctor text, p_day date, p_exclude uuid default null) returns jsonb language sql as $f$
  select pg_temp.val_as('105', format($q$select coalesce(jsonb_agg(jsonb_build_array(a.slot_start, a.slot_end) order by a.slot_start), '[]'::jsonb)::text
                                          from public.available_slots(%L, %L, %L) a$q$, pg_temp.uid(p_doctor), p_day, p_exclude))::jsonb
$f$;
create function pg_temp.check(p_doctor text, p_at timestamptz, p_minutes integer default 15, p_exclude uuid default null) returns text language sql as $f$
  select pg_temp.val_as('105', format('select public.slot_check(%L, %L, %s, %L)::text', pg_temp.uid(p_doctor), p_at, p_minutes, p_exclude))
$f$;

-- Visits of D1 on M (Monday): 2001 booked 10:00, 2002 overbooked 10:00, 2003 overbooked 10:15, 2004 cancelled 10:30, 2005 no-show 10:45,
-- 2006 booked 15:00 (outside the shifts: the patient link's visit).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by, scheduled_at, is_overbooked, estimated_duration_minutes)
select pg_temp.vid(v.id), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('102'), 'scheduled', v.st,
       pg_temp.uid('101'), pg_temp.at(pg_temp.d(0), v.t), v.ob, 15
  from (values ('2001', '10:00', false, 'booked'), ('2002', '10:00', true, 'booked'), ('2003', '10:15', true, 'booked'),
               ('2004', '10:30', false, 'cancelled'), ('2005', '10:45', false, 'booked'), ('2006', '15:00', false, 'booked')) v(id, t, ob, st);
update public.visits set status = 'no_show' where id = pg_temp.vid('2005');
-- Blocks: D1 all day on M+1 (Tuesday); the whole clinic all day on M+2 (Wednesday); the whole clinic 10:00-11:00 on M+3 (Thursday).
insert into public.schedule_blocks (id, tenant_id, doctor_id, start_time, end_time, all_day, reason, created_by) values
  (pg_temp.vid('5001'), 'c1960000-0000-4000-8000-00000000000a', pg_temp.uid('102'), pg_temp.at(pg_temp.d(1), '00:00'), pg_temp.at(pg_temp.d(2), '00:00'), true, null, pg_temp.uid('101')),
  (pg_temp.vid('5002'), 'c1960000-0000-4000-8000-00000000000a', null, pg_temp.at(pg_temp.d(2), '00:00'), pg_temp.at(pg_temp.d(3), '00:00'), true, null, pg_temp.uid('101')),
  (pg_temp.vid('5003'), 'c1960000-0000-4000-8000-00000000000a', null, pg_temp.at(pg_temp.d(3), '10:00'), pg_temp.at(pg_temp.d(3), '11:00'), false, null, pg_temp.uid('101'));
-- A waiting entry for D1 on the Sunday M+6.
insert into public.waitlist_entries (id, tenant_id, patient_id, doctor_id, target_date, status, priority, created_by) values
  (pg_temp.vid('6001'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.d(6), 'waiting', 0, pg_temp.uid('101'));
-- The patient link of 2006.
insert into public.document_share_tokens (id, tenant_id, resource_type, resource_id, token_hash, created_by) values
  (pg_temp.vid('4001'), 'c1960000-0000-4000-8000-00000000000a', 'appointment', pg_temp.vid('2006'),
   public.share_token_hash('c196-synthetic-reschedule-token-for-clinic-a-0001'), pg_temp.uid('101'));

-- 1. Column, privileges and trigger ----------------------------------------------------------------------------------------------------
select col_type_is('public', 'visits', 'booked_outside_hours', 'boolean', 'booked_outside_hours is a boolean');
select col_not_null('public', 'visits', 'booked_outside_hours', 'booked_outside_hours is NOT NULL');
select col_default_is('public', 'visits', 'booked_outside_hours', 'false', 'booked_outside_hours defaults to false');
select ok(not has_column_privilege('authenticated', 'public.visits', 'booked_outside_hours', 'UPDATE')
          and not has_column_privilege('authenticated', 'public.visits', 'booked_outside_hours', 'INSERT'),
  'authenticated can neither insert nor update booked_outside_hours');
select is((select p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'private.visits_outside_hours()'::regprocedure),
  'true:search_path=""', 'the trigger function is SECURITY DEFINER with search_path pinned (internal: no API grant)');
select ok(not has_function_privilege('authenticated', 'private.visits_outside_hours()', 'EXECUTE')
          and not has_function_privilege('service_role', 'private.visits_outside_hours()', 'EXECUTE')
          and not has_function_privilege('anon', 'private.visits_outside_hours()', 'EXECUTE'),
  'no API role may execute the trigger function');
-- Trigger cases on D2 (the NULL schedule: the default 10:00-13:00, 17:00-21:00, Monday-Saturday).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by, scheduled_at, estimated_duration_minutes) values
  (pg_temp.vid('3001'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('103'), 'scheduled', 'booked', pg_temp.uid('101'), pg_temp.at(pg_temp.d(0), '11:00'), 15),
  (pg_temp.vid('3002'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('103'), 'scheduled', 'booked', pg_temp.uid('101'), pg_temp.at(pg_temp.d(0), '15:00'), 15),
  (pg_temp.vid('3004'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('103'), 'scheduled', 'booked', pg_temp.uid('101'), pg_temp.at(pg_temp.d(0), '12:50'), 15);
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by, estimated_duration_minutes, booked_outside_hours) values
  (pg_temp.vid('3003'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('103'), 'walk_in', 'waiting', pg_temp.uid('101'), 15, true);
select is((select string_agg(right(id::text, 4) || ':' || booked_outside_hours, ',' order by id) from public.visits where id in (pg_temp.vid('3001'), pg_temp.vid('3002'), pg_temp.vid('3003'), pg_temp.vid('3004'))),
  '3001:false,3002:true,3003:false,3004:true',
  'insert: in the shift false, 15:00 true, a walk-in false (even when the insert says true), 12:50 for 15 min (ends after 13:00) true');
select is((select string_agg(right(id::text, 4) || ':' || booked_outside_hours, ',' order by id) from public.visits where tenant_id = 'c1960000-0000-4000-8000-00000000000a' and doctor_id = pg_temp.uid('102')),
  '2001:false,2002:false,2003:false,2004:false,2005:false,2006:true', 'the D1 fixtures: only the 15:00 visit is outside the shifts');
update public.visits set scheduled_at = pg_temp.at(pg_temp.d(0), '11:30') where id = pg_temp.vid('3002');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3002')), false, 'a move into the shift clears the marker');
update public.visits set scheduled_at = pg_temp.at(pg_temp.d(0), '15:30') where id = pg_temp.vid('3002');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3002')), true, 'a move out of the shift sets it');
update public.visits set estimated_duration_minutes = 30 where id = pg_temp.vid('3001');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3001')), false, 'a longer duration that still fits keeps it false');
update public.visits set status = 'confirmed' where id = pg_temp.vid('3002');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3002')), true, 'a status-only update leaves the marker as it was');
create temp table rv on commit drop as select row_version from public.visits where id = pg_temp.vid('3001');
update public.visits set booked_outside_hours = true where id = pg_temp.vid('3001');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3001')), false, 'a direct write of the flag alone (as the owner) is ignored');
select is((select row_version from public.visits where id = pg_temp.vid('3001')), (select row_version from rv), 'a flag-only write does not bump row_version');
update public.visits set doctor_id = pg_temp.uid('104') where id = pg_temp.vid('3001');
select is((select booked_outside_hours from public.visits where id = pg_temp.vid('3001')), true, 'a change of doctor re-evaluates it (D3 does not work Mondays)');

-- 2. Parity with private.slot_conflicts ------------------------------------------------------------------------------------------------
create function pg_temp.parity_mismatches(p_tenant uuid, p_doctor uuid, p_zone text, p_minutes integer) returns integer language sql as $f$
  select count(*)::integer
    from generate_series(0, 6) wd, generate_series(0, 95) q,
         lateral (select ((pg_temp.d(wd) + make_interval(mins => q * 15)) at time zone p_zone) as t) x
   where private.visit_outside_hours(p_tenant, p_doctor, x.t, p_minutes)
         is distinct from ('off_duty' = any (private.slot_conflicts(p_tenant, p_doctor, x.t, p_minutes, p_zone)))
$f$;
select is(pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('102'), 'Asia/Kolkata', 15)
          + pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('102'), 'Asia/Kolkata', 45), 0,
  'parity: two shifts, Asia/Kolkata, 96 quarter-hours x 7 weekdays (15 and 45 minutes)');
select is(pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('103'), 'Asia/Kolkata', 15), 0, 'parity: the NULL schedule (G-3 default), Asia/Kolkata');
select is(pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000e', pg_temp.uid('302'), 'America/New_York', 15)
          + pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000e', pg_temp.uid('302'), 'America/New_York', 45), 0,
  'parity: two shifts, America/New_York');
select is(pg_temp.parity_mismatches('c1960000-0000-4000-8000-00000000000e', pg_temp.uid('303'), 'America/New_York', 15), 0, 'parity: the NULL schedule, America/New_York');
select is((select count(*)::int from generate_series(0, 6) wd, generate_series(0, 95) q
            where private.visit_outside_hours('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('102'), pg_temp.at(pg_temp.d(wd), '00:00') + q * interval '15 minutes', 15)),
  672 - 5 * 28, 'the two-shift doctor is inside the shifts for exactly 5 days x 28 quarter-hours (the parity is not vacuous)');
select is(private.visit_outside_hours('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('106'), pg_temp.at(pg_temp.d(0), '03:00'), 15), false,
  'a non-clinician (the nurse) is never "outside hours" (the commands raise DOCTOR_NOT_FOUND themselves)');

-- 3. private.doctor_day_off ------------------------------------------------------------------------------------------------------------
select is((select string_agg(n::text || ':' || private.doctor_day_off('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('102'), pg_temp.d(n)), ',' order by n)
             from generate_series(0, 6) n),
  '0:false,1:true,2:true,3:false,4:false,5:true,6:true',
  'D1: Monday works; Tuesday (own all-day block) and Wednesday (clinic all-day block) are days off (D3); Thursday (partial block) and Friday work; Saturday (enabled, no shifts) and Sunday (disabled) are days off');
select is((select string_agg(n::text || ':' || private.doctor_day_off('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('103'), pg_temp.d(n)), ',' order by n)
             from generate_series(0, 6) n),
  '0:false,1:false,2:true,3:false,4:false,5:false,6:true',
  'D2 (NULL schedule): the default Sunday and the clinic all-day block are days off; the other doctor''s block is not D2''s');
select is(private.doctor_day_off('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('106'), pg_temp.d(6)), false, 'a non-clinician has no day off');
select is(private.doctor_day_off('c1960000-0000-4000-8000-00000000000b', pg_temp.uid('102'), pg_temp.d(6)), false, 'a doctor of another clinic has no day off there');

-- 4. A day off refuses the three staff commands whatever the flags ---------------------------------------------------------------------
create temp table flags on commit drop as
select o, f, b from (values (false), (true)) x(o), (values (false), (true)) y(f), (values (false), (true)) z(b);
select is((select string_agg(distinct pg_temp.val_as('105', format(
             'select public.register_and_book(%L, %L, null, %L, %L, 15, %L, gen_random_uuid(), null, %L, %L)::text',
             'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('102'), pg_temp.at(d.day, '11:00'), o, f, b)), ',')
             from flags, (values (pg_temp.d(1)), (pg_temp.d(5)), (pg_temp.d(6))) d(day)),
  'error:P0001:SLOT_DAY_OFF', 'register_and_book: an all-day block, an enabled day with no shifts and a disabled day refuse with all 8 flag combinations');
select is((select string_agg(distinct pg_temp.val_as('105', format(
             'select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), null, null, %L, %L, %L)::text',
             'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('2001'), pg_temp.at(pg_temp.d(6), '11:00'), o, f, b)), ',') from flags),
  'error:P0001:SLOT_DAY_OFF', 'reschedule_visit: moving onto a day off is refused with all 8 flag combinations');
select is(pg_temp.val_as('105', format(
             'select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), %L, null, true, true, true)::text',
             'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('3002'), pg_temp.at(pg_temp.d(2), '11:00'), pg_temp.uid('102'))),
  'error:P0001:SLOT_DAY_OFF', 'reschedule_visit: moving to another doctor''s day off (a clinic all-day block) is refused');
select is((select string_agg(distinct pg_temp.val_as('105', format(
             'select public.promote_waitlist_entry(%L, %L, %L, gen_random_uuid(), null, 15, %L)::text',
             'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('6001'), pg_temp.at(pg_temp.d(6), '11:00'), o)), ',')
             from (values (false), (true)) x(o)),
  'error:P0001:SLOT_DAY_OFF', 'promote_waitlist_entry: a day off is refused with and without p_overbook');
create temp table cnt on commit drop as
select (select count(*) from public.visits where tenant_id = 'c1960000-0000-4000-8000-00000000000a') as visits,
       (select count(*) from public.patients where tenant_id = 'c1960000-0000-4000-8000-00000000000a') as patients,
       (select count(*) from public.communication_queue where tenant_id = 'c1960000-0000-4000-8000-00000000000a') as messages,
       (select count(*) from private.command_results where tenant_id = 'c1960000-0000-4000-8000-00000000000a') as claims,
       (select scheduled_at from public.visits where id = 'c1960000-0000-4000-8000-000000002001') as at2001,
       (select status from public.waitlist_entries where id = 'c1960000-0000-4000-8000-000000006001') as w6001;
grant select on cnt to authenticated;
create function pg_temp.counts() returns text language sql as $f$
  select concat_ws('|', (select count(*) from public.visits where tenant_id = 'c1960000-0000-4000-8000-00000000000a'),
                        (select count(*) from public.patients where tenant_id = 'c1960000-0000-4000-8000-00000000000a'),
                        (select count(*) from public.communication_queue where tenant_id = 'c1960000-0000-4000-8000-00000000000a'),
                        (select count(*) from private.command_results where tenant_id = 'c1960000-0000-4000-8000-00000000000a'),
                        (select scheduled_at from public.visits where id = 'c1960000-0000-4000-8000-000000002001'),
                        (select status from public.waitlist_entries where id = 'c1960000-0000-4000-8000-000000006001'))
$f$;
select is(pg_temp.val_as('105', format($q$select pg_temp.swallow(%L) || pg_temp.swallow(%L) || pg_temp.swallow(%L)$q$,
            format('select public.register_and_book(%L, null, %L::jsonb, %L, %L, 15, true, gen_random_uuid(), null, true, true)',
                   'c1960000-0000-4000-8000-00000000000a', '{"full_name": "Synthetic CLQ9 New Patient", "phone": "+919000019699", "sex": "female", "age": 30}',
                   pg_temp.uid('102'), pg_temp.at(pg_temp.d(6), '11:00')),
            format('select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), null, null, true, true, true)',
                   'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('2001'), pg_temp.at(pg_temp.d(6), '11:00')),
            format('select public.promote_waitlist_entry(%L, %L, %L, gen_random_uuid(), null, 15, true)',
                   'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('6001'), pg_temp.at(pg_temp.d(6), '11:00'))),
          'select pg_temp.counts()'),
  (select concat_ws('|', visits, patients, messages, claims, at2001, w6001) from cnt),
  'after the three refusals nothing is written: no visit, no new patient, no message, no claim; the visit keeps its time; the entry still waits');
select is(pg_temp.val_as('105', format('select pg_temp.then2(%L, %L)',
            format('select public.register_and_book(%L, %L, null, %L, %L, 15, true, %L, null, true, true)',
                   'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(6), '11:00'),
                   'c1960000-0000-4000-8000-0000000c0001'),
            format('select $1 || ''|'' || (public.register_and_book(%L, %L, null, %L, %L, 15, false, %L) ->> ''replayed'')',
                   'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '11:00'),
                   'c1960000-0000-4000-8000-0000000c0001'))),
  'SLOT_DAY_OFF|false', 'the refusal leaves no claim: the same request id then books a working day (a new booking, not IDEMPOTENCY_MISMATCH)');
-- D3 is off today: an all-day block of today (clinic zone).
insert into public.schedule_blocks (id, tenant_id, doctor_id, start_time, end_time, all_day, reason, created_by) values
  (pg_temp.vid('5004'), 'c1960000-0000-4000-8000-00000000000a', pg_temp.uid('104'), pg_temp.at((now() at time zone 'Asia/Kolkata')::date, '00:00'),
   pg_temp.at((now() at time zone 'Asia/Kolkata')::date + 1, '00:00'), true, null, pg_temp.uid('101'));
select is(private.doctor_day_off('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('104'), (now() at time zone 'Asia/Kolkata')::date), true, 'fixture: D3 is off today');
select is(pg_temp.val_as('105', format('select public.enqueue_walk_in(%L, %L, null, %L, %L, gen_random_uuid()) ->> %L',
            'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('104'), 'normal', 'replayed')),
  'false', 'a walk-in for the doctor on their day off is registered: enqueue_walk_in has no day-off rule (D1)');

-- 5. api_v1 stays strict ---------------------------------------------------------------------------------------------------------------
update public.platform_settings set api_v1_enabled = true where id;
insert into public.tenant_api_settings (tenant_id, api_enabled) values ('c1960000-0000-4000-8000-00000000000a', true)
  on conflict (tenant_id) do update set api_enabled = true;
-- The voice-bot key, created as the owner (recent password authentication; the definer command derives the principal).
do $do$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid('101'), 'session_id', pg_temp.uid('101'), 'role', 'authenticated', 'aal', 'aal1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1960000-0000-4000-8000-00000000000a')::text, true);
  perform public.api_key_create('c1960000-0000-4000-8000-00000000000a', 'Voice bot', array['slots:read','appointments:read','appointments:write','patients:lookup'],
                                'clq_live_c196aaa', pg_temp.s('c196-voice'), 'c196');
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
end
$do$;
select is((select string_agg(pg_temp.code(pg_temp.api(format('select public.api_v1_book(%L, %L, %L, %L, 15, %L)',
             pg_temp.h('c196-voice'), 'c196-book-' || k, pg_temp.uid('102'), t, 'c1960000-0000-4000-8000-000000001002'))), ',' order by k)
             from (values (1, pg_temp.at(pg_temp.d(6), '11:00')), (2, pg_temp.at(pg_temp.d(1), '11:00')), (3, pg_temp.at(pg_temp.d(0), '15:00')),
                          (4, pg_temp.at(pg_temp.d(0), '10:00'))) v(k, t)),
  'SLOT_UNAVAILABLE,SLOT_UNAVAILABLE,SLOT_UNAVAILABLE,SLOT_TAKEN',
  'api_v1_book: a disabled day, an all-day block and outside hours are SLOT_UNAVAILABLE, a taken slot SLOT_TAKEN (no 500, no override)');
select is((select string_agg(pg_temp.code(pg_temp.api(format('select public.api_v1_reschedule(%L, %L, %L, %L, %s)',
             pg_temp.h('c196-voice'), 'c196-rs-' || k, pg_temp.vid('2006'), t, (select row_version from public.visits where id = pg_temp.vid('2006'))))), ',' order by k)
             from (values (1, pg_temp.at(pg_temp.d(6), '11:00')), (2, pg_temp.at(pg_temp.d(0), '15:30')), (3, pg_temp.at(pg_temp.d(0), '10:00'))) v(k, t)),
  'SLOT_UNAVAILABLE,SLOT_UNAVAILABLE,SLOT_TAKEN', 'api_v1_reschedule: a day off and outside hours are SLOT_UNAVAILABLE, a taken slot SLOT_TAKEN');
select is(private.api_v1_refusal('SLOT_DAY_OFF'), 'SLOT_UNAVAILABLE', 'api_v1_refusal maps SLOT_DAY_OFF to the public SLOT_UNAVAILABLE');

-- 6. The patient link stays strict and keeps the marker ---------------------------------------------------------------------------------
select is((select string_agg(public.consume_reschedule_token('c196-synthetic-reschedule-token-for-clinic-a-0001', t) ->> 'status', ',' order by k)
             from (values (1, pg_temp.at(pg_temp.d(0), '15:30')), (2, pg_temp.at(pg_temp.d(6), '11:00')), (3, pg_temp.at(pg_temp.d(1), '11:00')),
                          (4, pg_temp.at(pg_temp.d(0), '10:00'))) v(k, t)),
  'slot_unavailable,slot_unavailable,slot_unavailable,slot_taken',
  'consume_reschedule_token: outside hours, a disabled day and an all-day block are slot_unavailable; a taken slot is slot_taken');
select is(public.consume_reschedule_token('c196-synthetic-reschedule-token-for-clinic-a-0001', pg_temp.at(pg_temp.d(0), '11:00')) ->> 'status', 'ok',
  'the link moves the outside-hours visit to 11:00');
select is((select booked_outside_hours::text || ':' || is_overbooked::text from public.visits where id = pg_temp.vid('2006')), 'false:false',
  'the moved visit is no longer marked outside hours (the trigger follows every path, not only the staff commands)');

-- 7. public.slot_board -----------------------------------------------------------------------------------------------------------------
select is((select string_agg(to_char((s ->> 'start')::timestamptz at time zone 'Asia/Kolkata', 'HH24:MI') || ':' || (s ->> 'booked') || ':' || (s ->> 'held'), ',' order by s ->> 'start')
             from jsonb_array_elements(pg_temp.board('102', pg_temp.d(0))::jsonb -> 'slots') s
            where (s ->> 'start')::timestamptz < pg_temp.at(pg_temp.d(0), '11:15')),
  '10:00:2:true,10:15:1:false,10:30:0:false,10:45:0:false,11:00:1:true',
  'D1 on M: 10:00 has the booked and the overbooked visit (held), 10:15 only an overbooked one (not held), the cancelled and the no-show count nothing, 11:00 holds the moved visit');
select is((select (s ->> 'booked') || ':' || (s ->> 'held') from jsonb_array_elements(pg_temp.board('102', pg_temp.d(0), pg_temp.vid('2001'))::jsonb -> 'slots') s
            where (s ->> 'start')::timestamptz = pg_temp.at(pg_temp.d(0), '10:00')),
  '1:false', 'p_exclude_visit_id leaves the visit being moved out of the count and the hold');
select is(pg_temp.board_free('102', pg_temp.d(0)), pg_temp.avail('102', pg_temp.d(0)), 'parity 1: the slots that are not held = available_slots (bookings, overbookings, cancelled, no-show)');
select is(pg_temp.board_free('102', pg_temp.d(0), pg_temp.vid('2001')), pg_temp.avail('102', pg_temp.d(0), pg_temp.vid('2001')), 'parity 2: with the excluded visit');
select is(pg_temp.board_free('103', pg_temp.d(3)), pg_temp.avail('103', pg_temp.d(3)), 'parity 3: the NULL schedule under a partial clinic block');
select is(pg_temp.board_free('104', pg_temp.d(3)), pg_temp.avail('104', pg_temp.d(3)), 'parity 4: the IST night shift (the previous UTC day)');
select is(pg_temp.board_free('102', pg_temp.d(1)), pg_temp.avail('102', pg_temp.d(1)), 'parity 5: an all-day block (both empty)');
select is(jsonb_array_length(pg_temp.board('104', pg_temp.d(3))::jsonb -> 'slots'), 6, 'the night shift has six 15-minute slots (the parity is not vacuous)');
select is(pg_temp.board('102', pg_temp.d(6))::jsonb, '{"day_off": true, "shifts": [], "slots": []}'::jsonb, 'a disabled day: day_off, no shift, no slot');
select is(pg_temp.board('102', pg_temp.d(1))::jsonb - 'shifts', '{"day_off": true, "slots": []}'::jsonb, 'an all-day block: day_off and no slot (D3)');
select is(pg_temp.board('102', pg_temp.d(0))::jsonb -> 'shifts', '[{"start": "10:00", "end": "13:00"}, {"start": "17:00", "end": "21:00"}]'::jsonb,
  'the weekday''s shifts (data for the warning text)');
select is(pg_temp.board('202', pg_temp.d(0)), '{"slots": [], "shifts": [], "day_off": false}', 'another clinic''s doctor gives an empty board');
select is(pg_temp.board('106', pg_temp.d(0)), '{"slots": [], "shifts": [], "day_off": false}', 'a non-clinician gives an empty board');
select is(pg_temp.val_as('401', format('select coalesce(public.slot_board(%L, %L)::text, ''NULL'')', pg_temp.uid('401'), pg_temp.d(0)), null, 'c'), 'NULL',
  'a locked clinic gets NULL');
select ok(not has_function_privilege('anon', 'public.slot_board(uuid, date, uuid)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.slot_board(uuid, date, uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.slot_board(uuid, date, uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.slot_check(uuid, timestamptz, integer, uuid)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.slot_check(uuid, timestamptz, integer, uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.slot_check(uuid, timestamptz, integer, uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'private.slot_board_core(uuid, uuid, date, uuid)', 'EXECUTE'),
  'slot_board and slot_check: EXECUTE for authenticated only; the private core has no API grant');
select is((select string_agg(distinct k, ',' order by k) from jsonb_array_elements(pg_temp.board('102', pg_temp.d(0))::jsonb -> 'slots') s, jsonb_object_keys(s) k),
  'booked,end,held,start', 'a board slot carries counts only (no patient or visit id)');

-- 8. public.slot_check -----------------------------------------------------------------------------------------------------------------
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(0), '15:00'))::jsonb - 'shifts',
  '{"day_off": false, "outside_hours": true, "blocked": false, "held": false, "booked": 0, "in_past": false}'::jsonb, 'outside hours on a working day');
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(0), '10:00'))::jsonb - 'shifts',
  '{"day_off": false, "outside_hours": false, "blocked": false, "held": true, "booked": 2, "in_past": false}'::jsonb, 'a held slot: the booked and the overbooked visit counted');
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(0), '10:15'))::jsonb - 'shifts',
  '{"day_off": false, "outside_hours": false, "blocked": false, "held": false, "booked": 1, "in_past": false}'::jsonb, 'a slot with only an overbooked visit: booked 1, not held');
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(0), '10:00'), 15, pg_temp.vid('2001'))::jsonb ->> 'booked', '1', 'the excluded visit is not counted');
select is(pg_temp.check('103', pg_temp.at(pg_temp.d(3), '10:15'))::jsonb - 'shifts',
  '{"day_off": false, "outside_hours": false, "blocked": true, "held": false, "booked": 0, "in_past": false}'::jsonb, 'inside a partial block');
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(6), '11:00'))::jsonb ->> 'day_off', 'true', 'a day off');
select is(pg_temp.check('102', now() - interval '1 hour')::jsonb ->> 'in_past', 'true', 'a time that has passed');
select is(pg_temp.check('106', pg_temp.at(pg_temp.d(0), '11:00')), 'error:P0002:DOCTOR_NOT_FOUND', 'a non-clinician is DOCTOR_NOT_FOUND');
select is(pg_temp.check('202', pg_temp.at(pg_temp.d(0), '11:00')), 'error:P0002:DOCTOR_NOT_FOUND', 'another clinic''s doctor is DOCTOR_NOT_FOUND (the tenant comes from the session)');
select is(pg_temp.check('102', pg_temp.at(pg_temp.d(0), '11:00'), 4), 'error:P0001:INPUT_INVALID', 'a 4-minute duration is INPUT_INVALID');

-- 9. The staff commands under D2 ------------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('105', format('select public.register_and_book(%L, %L, null, %L, %L, 15, false, gen_random_uuid(), null, true, false) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '15:00')),
          format($q$select v.booked_outside_hours || ':' || v.is_overbooked || ':' || (select count(*) from public.communication_queue q where q.appointment_id = v.id and q.template_id = 'appointment_booked')
                      from public.visits v where v.doctor_id = %L and v.scheduled_at = %L$q$, pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '15:00'))),
  'true:false:1', 'register_and_book with the off-duty override: marked outside hours, not overbooked, and the booking message is queued as for any booking');
select is(pg_temp.val_as('105', format($q$select pg_temp.swallow(%L) || pg_temp.swallow(%L)$q$,
            format('select public.register_and_book(%L, %L, null, %L, %L, 15, false, gen_random_uuid(), null, true, false)',
                   'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '15:00')),
            format('select public.register_and_book(%L, %L, null, %L, %L, 15, false, gen_random_uuid(), null, true, false)',
                   'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '15:00')))),
  '-SLOT_TAKEN', 'the outside-hours visit holds its time: a second booking with only the off-duty override is SLOT_TAKEN');
-- V2-15 (flake root cause, evidence run 3): the whole file is one transaction, so both visits share created_at (= now()); the
-- tie made the order arbitrary ('false,true' about half the time). is_overbooked desc breaks the tie: the earlier overbooked visit first.
select is(pg_temp.val_as('105', format('select public.register_and_book(%L, %L, null, %L, %L, 15, true, gen_random_uuid()) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(0), '10:15')),
          format('select string_agg(is_overbooked::text, '','' order by created_at, is_overbooked desc) from public.visits where doctor_id = %L and scheduled_at = %L',
                 pg_temp.uid('102'), pg_temp.at(pg_temp.d(0), '10:15'))),
  'true,false', 'p_overbook into a slot held only by an overbooked visit: nobody holds it (no ''taken'' conflict, 6.4), so the new visit takes the hold and is not flagged');
select is(pg_temp.val_as('105', format('select public.register_and_book(%L, %L, null, %L, %L, 15, true, gen_random_uuid()) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '11:00')),
          format('select is_overbooked::text from public.visits where doctor_id = %L and scheduled_at = %L', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '11:00'))),
  'false', 'p_overbook into a free slot: not overbooked (it holds the slot)');
select is(pg_temp.val_as('105', format('select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), %L, null, true, false, false) ->> ''is_overbooked''',
            'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('3004'), pg_temp.at(pg_temp.d(0), '10:00'), pg_temp.uid('102')),
          format('select is_overbooked || '':'' || booked_outside_hours from public.visits where id = %L', pg_temp.vid('3004'))),
  'true:false', 'reschedule_visit with p_overbook onto D1''s held 10:00: overbooked, and no longer outside hours (the trigger follows the move)');
select is(pg_temp.val_as('105', format('select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), null, null, false, true, false) ->> ''is_overbooked''',
            'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('3001'), pg_temp.at(pg_temp.d(3), '05:00')),
          format('select is_overbooked || '':'' || booked_outside_hours from public.visits where id = %L', pg_temp.vid('3001'))),
  'false:true', 'reschedule_visit with the off-duty override: not overbooked, marked outside hours');

-- 10. The back-fill (D4 + D2 clear, 000196 section 4) --------------------------------------------------------------------------------
-- Legacy rows as 07-04a wrote them: an outside-hours override was stored overbooked and unmarked. The trigger is disabled while the
-- fixtures are written and the back-fill runs (as in the migration, where it runs before the trigger exists); all rolled back.
alter table public.visits disable trigger visits_outside_hours;
-- D2 (NULL schedule) on Friday M+4: 7001 15:00 alone (clear); 7002 + 7003 16:00 overlapping each other only (both keep the flag);
-- 7004 12:50 overbooked overlapping the held in-hours 7005 12:45 (keeps the flag); 7006 15:30 overlapping only a cancelled 7007
-- (clear); 7008 in the shift, overbooked with a held 7009 (not marked, keeps the flag); 7010 a past outside-hours visit (untouched).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by, scheduled_at, is_overbooked, estimated_duration_minutes)
select pg_temp.vid(v.id), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('103'), 'scheduled', v.st,
       pg_temp.uid('101'), v.t, v.ob, 15
  from (values ('7001', pg_temp.at(pg_temp.d(4), '15:00'), true, 'booked'), ('7002', pg_temp.at(pg_temp.d(4), '16:00'), true, 'confirmed'),
               ('7003', pg_temp.at(pg_temp.d(4), '16:05'), true, 'booked'), ('7004', pg_temp.at(pg_temp.d(4), '12:50'), true, 'booked'),
               ('7005', pg_temp.at(pg_temp.d(4), '12:45'), false, 'booked'), ('7006', pg_temp.at(pg_temp.d(4), '15:30'), true, 'booked'),
               ('7007', pg_temp.at(pg_temp.d(4), '15:35'), false, 'cancelled'), ('7008', pg_temp.at(pg_temp.d(4), '11:00'), true, 'booked'),
               ('7009', pg_temp.at(pg_temp.d(4), '11:00'), false, 'booked'),
               ('7010', now() - interval '3 days', true, 'booked')) v(id, t, ob, st);
update public.visits set booked_outside_hours = false where id::text like 'c1960000-0000-4000-8000-0000000070%';
select is((select (r ->> 'marked')::int >= 5 and (r ->> 'cleared')::int >= 2 from (select private.clq9_backfill_outside_hours() r) x), true,
  'the back-fill reports what it marked and cleared');
select is((select string_agg(right(id::text, 4) || ':' || booked_outside_hours || ':' || is_overbooked, ',' order by id)
             from public.visits where id::text like 'c1960000-0000-4000-8000-0000000070%'),
  '7001:true:false,7002:true:true,7003:true:true,7004:true:true,7005:false:false,7006:true:false,7007:false:false,7008:false:true,7009:false:false,7010:false:true',
  'back-fill: marks upcoming outside-hours visits; clears is_overbooked only where the visit overlaps no other live scheduled visit (a cancelled one does not count); a past visit is untouched');
select is((select string_agg(right(v.id::text, 4), ',' order by v.id) from public.visits v
            where v.id::text like 'c1960000-0000-4000-8000-0000000070%' and not v.is_overbooked and v.status not in ('cancelled', 'no_show')
              and exists (select 1 from public.visits o where o.tenant_id = v.tenant_id and o.doctor_id = v.doctor_id and o.id <> v.id
                            and not o.is_overbooked and o.status not in ('cancelled', 'no_show') and o.origin_type = 'scheduled'
                            and public.visit_slot(o.scheduled_at, o.estimated_duration_minutes) && public.visit_slot(v.scheduled_at, v.estimated_duration_minutes))),
  null, 'after the clear no two non-overbooked live visits overlap (visits_no_double_booking holds)');
alter table public.visits enable trigger visits_outside_hours;
select ok(not has_function_privilege('authenticated', 'private.clq9_backfill_outside_hours()', 'EXECUTE')
          and not has_function_privilege('service_role', 'private.clq9_backfill_outside_hours()', 'EXECUTE'),
  'the back-fill function has no API grant');

-- 11. Audit (L-2): the booking rows record the override outcome ------------------------------------------------------------------------
select is(pg_temp.val_as('105', format('select public.register_and_book(%L, %L, null, %L, %L, 15, false, gen_random_uuid(), null, true, false) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '18:00') + interval '3 hours'),
          format($q$select a.metadata ->> 'booked_outside_hours' || ':' || (a.metadata ->> 'is_overbooked') from public.audit_logs a
                     join public.visits v on v.id = a.entity_id
                    where a.action = 'visit.create' and v.doctor_id = %L and v.scheduled_at = %L$q$,
                 pg_temp.uid('102'), pg_temp.at(pg_temp.d(4), '18:00') + interval '3 hours')),
  'true:false', 'register_and_book with the off-duty override: the visit.create audit row carries booked_outside_hours and is_overbooked');
select is(pg_temp.val_as('105', format('select public.reschedule_visit(%L, %L, %L, gen_random_uuid(), null, null, false, true, false) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('3001'), pg_temp.at(pg_temp.d(3), '06:00')),
          format($q$select string_agg(a.metadata ->> 'booked_outside_hours', ',') from public.audit_logs a
                    where a.action = 'visit.reschedule' and a.entity_id = %L$q$, pg_temp.vid('3001'))),
  'true', 'reschedule_visit with the off-duty override: the visit.reschedule audit row carries booked_outside_hours');
insert into public.waitlist_entries (id, tenant_id, patient_id, doctor_id, target_date, status, priority, created_by) values
  (pg_temp.vid('6002'), 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001002', pg_temp.uid('102'), pg_temp.d(4), 'waiting', 0, pg_temp.uid('101'));
select is(pg_temp.val_as('105', format('select public.promote_waitlist_entry(%L, %L, %L, gen_random_uuid(), null, 15, true) ->> ''visit_id''',
            'c1960000-0000-4000-8000-00000000000a', pg_temp.vid('6002'), pg_temp.at(pg_temp.d(4), '14:00')),
          format($q$select a.metadata ->> 'booked_outside_hours' || ':' || (a.metadata ->> 'is_overbooked') from public.audit_logs a
                    where a.action = 'visit.auto_promoted_from_waitlist' and a.metadata ->> 'promoted_from_waitlist_id' = %L$q$, pg_temp.vid('6002'))),
  'true:false', 'promote_waitlist_entry with p_overbook outside the hours: the audit row carries booked_outside_hours (true) and is_overbooked (false)');
select ok('booked_outside_hours' = any (private.audit_metadata_keys()), 'booked_outside_hours is an allowed audit metadata key');

-- 12. schedule_range attaches slot data only for the session's active clinic (L-3) ------------------------------------------------------
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1960000-0000-4000-8000-000000000201', 'c1960000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Owner B at A');
select is(pg_temp.val_as('201', format($q$select coalesce((public.schedule_range(%L, %L, %L) -> 'slot_load')::text, 'none')$q$,
            'c1960000-0000-4000-8000-00000000000a', pg_temp.d(0), pg_temp.d(0)), null, 'b'), 'none',
  'schedule_range for a clinic that is not the session''s active clinic carries no slot data (the active clinic B''s board is never attached)');
select ok(pg_temp.val_as('201', format($q$select jsonb_array_length(public.schedule_range(%L, %L, %L) -> 'slot_load')::text$q$,
            'c1960000-0000-4000-8000-00000000000a', pg_temp.d(0), pg_temp.d(0)), null, 'a')::int > 0,
  'the same member with A active gets A''s slot data');

-- 13. M-1: the overlap counts read only the visits near the slot (idx_visits_tenant_doctor_sched range), not the doctor's whole history
-- 3000 contiguous 15-minute visits of D2 from M+7 (a month of them); the board of M+8 and one slot check are measured with the
-- transaction's own table counters (heap tuples fetched by index scans + read by sequential scans on public.visits).
insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, status, created_by, scheduled_at, estimated_duration_minutes)
select 'c1960000-0000-4000-8000-00000000000a', 'c1960000-0000-4000-8000-000000001001', pg_temp.uid('103'), 'scheduled', 'booked', pg_temp.uid('101'),
       pg_temp.at(pg_temp.d(7), '00:00') + n * interval '15 minutes', 15
  from generate_series(0, 2999) n;
analyze public.visits;
create function pg_temp.visits_read() returns bigint language sql volatile as $f$
  select coalesce(t.idx_tup_fetch, 0) + coalesce(t.seq_tup_read, 0) from pg_stat_xact_user_tables t where t.relid = 'public.visits'::regclass
$f$;
create temp table m1 (k text primary key, n bigint) on commit drop;
insert into m1 values ('board0', pg_temp.visits_read());
select is((select count(*)::int from private.slot_board_core('c1960000-0000-4000-8000-00000000000a', pg_temp.uid('103'), pg_temp.d(8)) c where c.booked = 1), 28,
  'fixture: every one of D2''s 28 slots on M+8 overlaps one visit');
insert into m1 values ('board1', pg_temp.visits_read());
select cmp_ok((select (select n from m1 where k = 'board1') - (select n from m1 where k = 'board0')), '<', 3000::bigint,
  'slot_board_core reads fewer visit rows for a day than the doctor has visits (unbounded: 28 slots x 3000 rows)');
insert into m1 values ('check0', pg_temp.visits_read());
select is(pg_temp.check('103', pg_temp.at(pg_temp.d(8), '11:00'))::jsonb ->> 'booked', '1', 'fixture: the slot check counts the one overlapping visit');
insert into m1 values ('check1', pg_temp.visits_read());
select cmp_ok((select (select n from m1 where k = 'check1') - (select n from m1 where k = 'check0')), '<', 300::bigint,
  'slot_check reads only the visits near the slot (unbounded: the 3000-row history of the doctor)');

select * from finish();
rollback;

-- V2-14 close (PR-2 integration): proof for migration 000203_security_fixes_b.sql.
--   1. 06-04a: the `client_error.user` rate-limit policy (60 s, 10 hits, per user) exists and refuses the 11th hit of one user,
--      keyed by that user only.
--   2. 09E N7: on a spring-forward day a shift across the missing hour lists the slots around the gap (none in it) instead of
--      failing with 22000, in both private.available_slots_core and private.slot_board_core (the range read's grid); ordinary and
--      fall-back days are unchanged.
-- Synthetic data only; everything runs inside one transaction that is rolled back.
begin;
select plan(14);

insert into auth.users (id, email) values
  ('c2030000-0000-4000-8000-000000000101', 'c203-owner-ny@example.test'),
  ('c2030000-0000-4000-8000-000000000102', 'c203-other-user@example.test');
insert into public.tenants (id, name, timezone) values
  ('c2030000-0000-4000-8000-00000000000d', 'Synthetic 000203 Clinic (New York)', 'America/New_York');
-- The owner practises on Sundays 01:00-04:00, 30-minute slots (the 09E N7 reproduction of schedule_range.test.sql case 19).
insert into public.memberships (user_id, tenant_id, role, full_name, availability_schedule, default_slot_duration_minutes) values
  ('c2030000-0000-4000-8000-000000000101', 'c2030000-0000-4000-8000-00000000000d', 'owner', 'Synthetic Owner NY', '{
     "monday": {"enabled": false, "shifts": []}, "tuesday": {"enabled": false, "shifts": []}, "wednesday": {"enabled": false, "shifts": []},
     "thursday": {"enabled": false, "shifts": []}, "friday": {"enabled": false, "shifts": []}, "saturday": {"enabled": false, "shifts": []},
     "sunday": {"enabled": true, "shifts": [{"start": "01:00", "end": "04:00"}]}}'::jsonb, 30);

-- 1. client_error.user ---------------------------------------------------------------------------------------------------------
select is((select row(p.window_s, p.max_hits, p.scope)::text from private.rate_limit_policies() p where p.bucket = 'client_error.user'),
  '(60,10,user)', 'rate limit 1: client_error.user is 10 hits a minute per user');

-- n hits of client_error.user as p_user (authenticated, the real public.rate_limit_hit); returns the allowed flags as 't'/'f'.
create function pg_temp.hits(p_user uuid, p_n integer) returns text language plpgsql as $f$
declare v_out text := ''; v_ok boolean;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', p_user)::text, true);
  set local role authenticated;
  for i in 1..p_n loop
    select h.allowed into v_ok from public.rate_limit_hit('client_error.user') h;
    v_out := v_out || case when v_ok then 't' else 'f' end;
  end loop;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
exception when others then
  reset role;
  return 'error:' || sqlstate;
end;
$f$;

select is(pg_temp.hits('c2030000-0000-4000-8000-000000000101', 10), 'tttttttttt', 'rate limit 2: a user''s first 10 reports in a minute are allowed');
select is(pg_temp.hits('c2030000-0000-4000-8000-000000000101', 2), 'ff', 'rate limit 3: the 11th and 12th are refused');
select is(pg_temp.hits('c2030000-0000-4000-8000-000000000102', 1), 't', 'rate limit 4: another user''s bucket is their own');

-- 2. 09E N7 DST gap -------------------------------------------------------------------------------------------------------------
-- The slots of the owner on p_day as [[local minute, length], ...] (America/New_York), or 'error:<sqlstate>'.
create function pg_temp.core(p_fn text, p_day date) returns text language plpgsql as $f$
declare v_out text;
begin
  execute format($q$
    select coalesce(jsonb_agg(jsonb_build_array(
             (extract(hour from (s.slot_start at time zone 'America/New_York')) * 60
              + extract(minute from (s.slot_start at time zone 'America/New_York')))::integer,
             round(extract(epoch from (s.slot_end - s.slot_start)) / 60)::integer) order by s.slot_start), '[]'::jsonb)::text
      from private.%I('c2030000-0000-4000-8000-00000000000d', 'c2030000-0000-4000-8000-000000000101', %L) s $q$, p_fn, p_day)
    into v_out;
  return v_out;
exception when others then
  return 'error:' || sqlstate;
end;
$f$;

-- 2031-03-09 is the spring-forward Sunday in New York (02:00 EST -> 03:00 EDT).
select is(pg_temp.core('available_slots_core', date '2031-03-09'), '[[60, 30], [90, 30], [180, 30], [210, 30]]',
  'dst 1: available_slots_core on the spring-forward Sunday: 01:00, 01:30, 03:00, 03:30 (no error; nothing in the missing hour)');
select is(pg_temp.core('slot_board_core', date '2031-03-09'), '[[60, 30], [90, 30], [180, 30], [210, 30]]',
  'dst 2: slot_board_core (the range read''s grid) lists the same slots');
select is((select count(*)::integer from private.available_slots_core('c2030000-0000-4000-8000-00000000000d', 'c2030000-0000-4000-8000-000000000101', date '2031-03-09') s
            where (s.slot_start at time zone 'America/New_York')::time >= time '02:00' and (s.slot_start at time zone 'America/New_York')::time < time '03:00'),
  0, 'dst 3: no slot starts between 02:00 and 02:59 local');
select is((select bool_and(s.slot_end > s.slot_start) from private.slot_board_core('c2030000-0000-4000-8000-00000000000d', 'c2030000-0000-4000-8000-000000000101', date '2031-03-09') s),
  true, 'dst 4: every slot of the day has a non-empty range');
select is((select count(*)::integer from private.slot_board_core('c2030000-0000-4000-8000-00000000000d', 'c2030000-0000-4000-8000-000000000101', date '2031-03-09') s
            where s.booked <> 0 or s.held), 0, 'dst 5: the board marks none of them booked or held');
-- The slot before the gap is a real 30 minutes (01:30 EST .. 03:00 EDT = 06:30 .. 07:00 UTC).
select is((select s.slot_end - s.slot_start from private.available_slots_core('c2030000-0000-4000-8000-00000000000d', 'c2030000-0000-4000-8000-000000000101', date '2031-03-09') s
            where s.slot_start = timestamptz '2031-03-09 06:30+00'), interval '30 minutes', 'dst 6: the 01:30 slot ends at 03:00 EDT (07:00 UTC)');
-- Controls: an ordinary Sunday and the fall-back Sunday are unchanged.
select is(pg_temp.core('available_slots_core', date '2031-03-16'), '[[60, 30], [90, 30], [120, 30], [150, 30], [180, 30], [210, 30]]',
  'dst 7: an ordinary Sunday is six 30-minute slots from 01:00');
select is(pg_temp.core('slot_board_core', date '2031-03-16'), pg_temp.core('available_slots_core', date '2031-03-16'), 'dst 8: the board agrees on an ordinary Sunday');
select is(pg_temp.core('slot_board_core', date '2031-11-02'), pg_temp.core('available_slots_core', date '2031-11-02'),
  'dst 9: the fall-back Sunday: the board and the free list agree');
select is(pg_temp.core('available_slots_core', date '2031-11-02') like 'error:%', false, 'dst 10: the fall-back Sunday lists without an error');

select * from finish();
rollback;

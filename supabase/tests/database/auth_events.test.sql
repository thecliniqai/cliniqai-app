-- auth_events.test.sql — V2-11 11-04 (D-10, FT-07, AUTH §4.5; T-11-08; migration 000154).
--   1. objects and grants: RLS on both ops tables with no policy, no API role reads or writes them or uses `ops`;
--      log_auth_event / my_account_security / my_totp_enrolled are pinned definer functions executable by `authenticated` only;
--      the caps and the cleanup by nobody;
--   2. log_auth_event: writes the caller's event (actor auth.uid()), refuses another user's id, no session, an unknown event,
--      method, aal or a UA class that is not coarse; keeps a clinic only for an active membership;
--   3. caps: past the table cap or the per-user daily cap the event is not stored and counted in the overflow;
--   4. retention: ops.cleanup() removes events older than 180 days and keeps 179 days;
--   5. my_account_security and my_totp_enrolled answer the caller's own account only.
-- Synthetic data only; the file rolls back.
begin;
select plan(34);

insert into auth.users (id, email, last_sign_in_at) values
  ('c1540000-0000-4000-8000-000000000101', 'c154-owner@example.test', now() - interval '2 hours'),
  ('c1540000-0000-4000-8000-000000000102', 'c154-other@example.test', now() - interval '9 days');
insert into public.tenants (id, name) values
  ('c1540000-0000-4000-8000-00000000010a', 'Synthetic 000154 Clinic A'),
  ('c1540000-0000-4000-8000-00000000010b', 'Synthetic 000154 Clinic B');
insert into public.memberships (user_id, tenant_id, role) values
  ('c1540000-0000-4000-8000-000000000101', 'c1540000-0000-4000-8000-00000000010a', 'owner'),
  ('c1540000-0000-4000-8000-000000000102', 'c1540000-0000-4000-8000-00000000010b', 'owner');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) values
  ('c1540000-0000-4000-8000-0000000001f1', 'c1540000-0000-4000-8000-000000000102', 'phone', 'totp', 'verified', now(), now(), 'JBSWY3DPEHPK3PXP'),
  ('c1540000-0000-4000-8000-0000000001f2', 'c1540000-0000-4000-8000-000000000101', 'pending', 'totp', 'unverified', now(), now(), 'JBSWY3DPEHPK3PXP');

delete from ops.auth_events;
delete from ops.auth_events_overflow;

-- Calls a function as `authenticated` with the given user (or no user); returns its text answer or the error message.
create function pg_temp.as_user(p_uid text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  if p_uid is null then
    perform set_config('request.jwt.claims', json_build_object('role', 'authenticated')::text, true);
  else
    perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  end if;
  begin
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;

-- 1. Objects and grants -------------------------------------------------------------------------------------------------
select is(
  (select string_agg(c.relname || ':' || c.relrowsecurity::text, ',' order by c.relname) from pg_class c
    where c.relnamespace = 'ops'::regnamespace and c.relname in ('auth_events', 'auth_events_overflow')),
  'auth_events:true,auth_events_overflow:true', 'RLS is on for both tables');
select is((select count(*)::int from pg_policy where polrelid in ('ops.auth_events'::regclass, 'ops.auth_events_overflow'::regclass)),
  0, 'no policy on either table');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r,
          unnest(array['ops.auth_events', 'ops.auth_events_overflow']) t
    where has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE')),
  0, 'no API role holds any privilege on the tables');
select is((select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r where has_schema_privilege(r, 'ops', 'USAGE')),
  0, 'no API role has USAGE on schema ops');
select is(
  (select string_agg(p.proname || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, ','), ' ' order by p.proname) from pg_proc p
    where p.oid in ('public.log_auth_event(uuid, text, text, text, text, uuid)'::regprocedure, 'public.my_account_security()'::regprocedure,
                    'public.my_totp_enrolled()'::regprocedure)),
  'log_auth_event:true:search_path="" my_account_security:true:search_path="" my_totp_enrolled:true:search_path=""',
  'the three functions are definer functions with search_path pinned');
select is(
  (select string_agg(distinct a.grantee::regrole::text, ',')
     from pg_proc p cross join lateral aclexplode(p.proacl) a
    where p.oid in ('public.log_auth_event(uuid, text, text, text, text, uuid)'::regprocedure, 'public.my_account_security()'::regprocedure,
                    'public.my_totp_enrolled()'::regprocedure)
      and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  'authenticated', 'EXECUTE on the three functions: authenticated only');
select is(
  (select count(*)::int from unnest(array['ops.auth_events_cap()', 'ops.auth_events_user_daily_cap()', 'ops.cleanup()']) f,
          unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, f::regprocedure, 'EXECUTE')),
  0, 'the caps and the cleanup are executable by no API role');
select is(ops.auth_events_cap(), 200000, 'the table budget is 200,000 rows');

-- 2. log_auth_event ------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.sign_in', 'password', 'aal1', 'Chrome on Android', 'c1540000-0000-4000-8000-00000000010a')::text$$),
  'true', 'the owner logs a sign-in');
select is(
  (select user_id::text || '|' || tenant_id::text || '|' || event || '|' || method || '|' || aal || '|' || ua_class from ops.auth_events),
  'c1540000-0000-4000-8000-000000000101|c1540000-0000-4000-8000-00000000010a|auth.sign_in|password|aal1|Chrome on Android',
  'one row: the caller, the clinic, the event, method, aal and coarse UA class');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000102', 'auth.sign_in')::text$$),
  'error:FORBIDDEN', 'another user''s id is refused');
select is(pg_temp.as_user(null, $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.sign_in')::text$$),
  'error:UNAUTHENTICATED', 'no session is refused');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.made_up')::text$$),
  'error:INPUT_INVALID', 'an unknown event is refused');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.sign_in', 'sms')::text$$),
  'error:INPUT_INVALID', 'an unknown method is refused');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.sign_in', 'password', 'aal3')::text$$),
  'error:INPUT_INVALID', 'an unknown aal is refused');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.sign_in', 'password', 'aal1', 'Mozilla/5.0 (Linux; Android 14) 10.0.0.1')::text$$),
  'error:INPUT_INVALID', 'a raw user agent (not a coarse class) is refused');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.mfa_enrolled', 'totp', 'aal2', null, 'c1540000-0000-4000-8000-00000000010b')::text$$),
  'true', 'an event naming a clinic the caller is not a member of is stored...');
select is((select tenant_id from ops.auth_events where event = 'auth.mfa_enrolled'), null::uuid, '...without the clinic');
select is((select count(*)::int from ops.auth_events), 2, 'refused calls wrote nothing');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101', $$select count(*)::text from ops.auth_events$$),
  'error:permission denied for schema ops', 'a signed-in user cannot read the events');

-- 3. Caps ---------------------------------------------------------------------------------------------------------------
-- The per-user daily cap (50): 48 more events today fill it; the 51st is overflow.
insert into ops.auth_events (user_id, event, at)
select 'c1540000-0000-4000-8000-000000000101', 'auth.reauthenticated', now() - interval '1 hour' from generate_series(1, 48);
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000101', 'auth.reauthenticated', 'password', 'aal1')::text$$),
  'false', 'past 50 events in a day the user''s event is not stored');
select is((select dropped from ops.auth_events_overflow where day = (now() at time zone 'utc')::date), 1::bigint, 'it is counted in the overflow');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000102',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000102', 'auth.sign_in', 'password', 'aal1')::text$$),
  'true', 'another user is not held back by the first user''s cap');
-- The table cap: replaced by 51 inside this transaction (the table holds 51 rows now).
create or replace function ops.auth_events_cap() returns integer language sql immutable set search_path = '' as $$ select 51; $$;
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000102',
  $$select public.log_auth_event('c1540000-0000-4000-8000-000000000102', 'auth.sign_out_all')::text$$),
  'false', 'at the table cap nothing more is stored');
select is((select dropped from ops.auth_events_overflow where day = (now() at time zone 'utc')::date), 2::bigint, 'the overflow counter keeps adding');
select is((select count(*)::int from ops.auth_events), 51, 'the table holds exactly the cap');
create or replace function ops.auth_events_cap() returns integer language sql immutable set search_path = '' as $$ select 200000; $$;

-- 4. Retention ---------------------------------------------------------------------------------------------------------
insert into ops.auth_events (user_id, event, at) values
  ('c1540000-0000-4000-8000-000000000102', 'auth.sign_in', now() - interval '181 days'),
  ('c1540000-0000-4000-8000-000000000102', 'auth.sign_in', now() - interval '179 days');
insert into ops.auth_events_overflow (day, dropped) values ((now() at time zone 'utc')::date - 181, 5);
select is((ops.cleanup() ->> 'auth_events')::int, 1, 'the cleanup removes the event older than 180 days');
select is((select count(*)::int from ops.auth_events where at < now() - interval '170 days'), 1, 'and keeps the one 179 days old');
select is((select count(*)::int from ops.auth_events_overflow where day < (now() at time zone 'utc')::date - 180), 0, 'old overflow rows go too');

-- 5. The caller's own account facts ------------------------------------------------------------------------------------
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101', $$select ((public.my_account_security() ->> 'last_sign_in_at')::timestamptz = now() - interval '2 hours')::text || '|' || coalesce(public.my_account_security() ->> 'totp', 'null')$$),
  'true|null', 'my_account_security answers the caller''s own last sign-in, and no factor (an unverified one does not count)');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000102', $$select ((public.my_account_security() ->> 'last_sign_in_at')::timestamptz = now() - interval '9 days')::text || '|' || (public.my_account_security() -> 'totp' ->> 'factor_id')$$),
  'true|c1540000-0000-4000-8000-0000000001f1', 'and the other user''s their own, with their verified factor');
select is(pg_temp.as_user(null, $$select coalesce(public.my_account_security()::text, 'null')$$), 'null', 'no session: nothing');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000101', $$select public.my_totp_enrolled()::text$$),
  'false', 'an unverified factor does not count');
select is(pg_temp.as_user('c1540000-0000-4000-8000-000000000102', $$select public.my_totp_enrolled()::text$$),
  'true', 'a verified TOTP factor counts (the caller''s own)');

select * from finish();
rollback;

-- session_policy.test.sql — V2-11 11-04 (D-8, AUTH-09, FT-06; T-11-04; migration 000174).
-- The Custom Access Token hook `private.session_age_token_hook` enforces the session policy on Supabase Free:
--   1. objects: the two constants (14 days, 7 days), the hook still SECURITY INVOKER with search_path '' and executable by
--      supabase_auth_admin alone;
--   2. time-box: a session created 14 days - 1 s ago gets a token (with `sess_iat` = its creation), 14 days + 1 s is refused;
--   3. inactivity: a previous refresh 7 days - 1 s ago gets a token, 7 days + 1 s is refused; a never-refreshed session counts
--      from its creation;
--   4. the 03-13e rules still hold (an emailed-code session past 600 s refused; a later password sign-in supersedes it; an
--      unreadable amr refused) and a session row the hook cannot find gets the event back unchanged (no claim);
--   5. supabase_auth_admin (the role GoTrue calls the hook as) may execute it and read auth.sessions.
-- Synthetic data only; the file rolls back.
begin;
select plan(24);

insert into auth.users (id, email) values ('c1540000-0000-4000-8000-000000000001', 'c154-session@example.test');
insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at, aal) values
  -- time-box
  ('c1540000-0000-4000-8000-0000000000a1', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '14 days' + interval '1 second', now(), (now() - interval '1 hour') at time zone 'UTC', 'aal1'),
  ('c1540000-0000-4000-8000-0000000000a2', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '14 days' - interval '1 second', now(), (now() - interval '1 hour') at time zone 'UTC', 'aal1'),
  -- inactivity (previous refresh)
  ('c1540000-0000-4000-8000-0000000000b1', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '10 days', now(), (now() - interval '7 days' + interval '1 second') at time zone 'UTC', 'aal1'),
  ('c1540000-0000-4000-8000-0000000000b2', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '10 days', now(), (now() - interval '7 days' - interval '1 second') at time zone 'UTC', 'aal1'),
  -- never refreshed: counts from the creation
  ('c1540000-0000-4000-8000-0000000000c1', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '7 days' + interval '1 second', now(), null, 'aal1'),
  ('c1540000-0000-4000-8000-0000000000c2', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '7 days' - interval '1 second', now(), null, 'aal1'),
  -- a fresh session
  ('c1540000-0000-4000-8000-0000000000d1', 'c1540000-0000-4000-8000-000000000001',
     now() - interval '5 minutes', now(), null, 'aal1');

-- The hook's input as GoTrue builds it: a session id and an amr (password now unless given).
create function pg_temp.event(p_session text, p_amr jsonb default null) returns jsonb language sql as $f$
  select jsonb_build_object(
    'user_id', 'c1540000-0000-4000-8000-000000000001',
    'authentication_method', 'password',
    'claims', jsonb_build_object(
      'sub', 'c1540000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session,
      'amr', coalesce(p_amr, jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))));
$f$;

create function pg_temp.verdict(p_out jsonb) returns text language sql as $f$
  select case when p_out ? 'error' then 'refused:' || (p_out -> 'error' ->> 'http_code') else 'issued' end;
$f$;

-- 1. Objects ------------------------------------------------------------------------------------------------------------
select is(private.session_policy_max_age_seconds(), 1209600, 'the time-box is 14 days');
select is(private.session_policy_idle_seconds(), 604800, 'the inactivity limit is 7 days');
select is(
  (select p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'private.session_age_token_hook(jsonb)'::regprocedure),
  'false:search_path=""', 'the hook stays SECURITY INVOKER with search_path pinned to the empty string');
select is(
  (select string_agg(a.grantee::regrole::text, ',' order by a.grantee::regrole::text)
     from pg_proc p cross join lateral aclexplode(p.proacl) a
    where p.oid = 'private.session_age_token_hook(jsonb)'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  'supabase_auth_admin', 'EXECUTE on the hook: supabase_auth_admin only');
select is(
  (select count(*)::int from unnest(array['private.session_policy_max_age_seconds()', 'private.session_policy_idle_seconds()', 'private.session_age_token_hook(jsonb)']) f,
          unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, f::regprocedure, 'EXECUTE')),
  0, 'no API role may execute the hook or its constants');

-- 2. Time-box -----------------------------------------------------------------------------------------------------------
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000a1'))), 'issued',
  'a session created 14 days - 1 s ago gets a token');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000a2'))), 'refused:403',
  'a session created 14 days + 1 s ago is refused (403)');
select is(
  (private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000a1')) -> 'claims' ->> 'sess_iat')::bigint,
  (select floor(extract(epoch from s.created_at))::bigint from auth.sessions s where s.id = 'c1540000-0000-4000-8000-0000000000a1'),
  'the issued token carries sess_iat = the session''s creation (epoch seconds)');
select is(
  private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000a1')) #- '{claims,sess_iat}',
  pg_temp.event('c1540000-0000-4000-8000-0000000000a1'),
  'nothing else in the event changes');

-- 3. Inactivity ---------------------------------------------------------------------------------------------------------
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000b1'))), 'issued',
  'a previous refresh 7 days - 1 s ago: issued');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000b2'))), 'refused:403',
  'a previous refresh 7 days + 1 s ago: refused');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000c1'))), 'issued',
  'never refreshed, created 7 days - 1 s ago: issued');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000c2'))), 'refused:403',
  'never refreshed, created 7 days + 1 s ago: refused (counted from the creation)');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000d1'))), 'issued',
  'a fresh session: issued');

-- 4. The 03-13e rules, unknown sessions --------------------------------------------------------------------------------
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000d1',
    jsonb_build_array(jsonb_build_object('method', 'otp', 'timestamp', floor(extract(epoch from now())) - 601))))), 'refused:403',
  'an emailed-code session 601 s after the code is still refused');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000d1',
    jsonb_build_array(jsonb_build_object('method', 'otp', 'timestamp', floor(extract(epoch from now())) - 900),
                      jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60))))), 'issued',
  'a later password sign-in still supersedes an old emailed code');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000d1', '[]'::jsonb))), 'refused:403',
  'an empty amr is still refused');
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000a2',
    jsonb_build_array(jsonb_build_object('method', 'otp', 'timestamp', floor(extract(epoch from now())) - 60))))), 'refused:403',
  'a fresh emailed code does not rescue a 14-day session');
select is(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000ff')),
  pg_temp.event('c1540000-0000-4000-8000-0000000000ff'), 'a session the hook cannot find: the event comes back unchanged (no claim)');
select is(private.session_age_token_hook(pg_temp.event('not-a-uuid')), pg_temp.event('not-a-uuid'),
  'a malformed session id: unchanged (the amr rule alone)');

-- 5. As supabase_auth_admin --------------------------------------------------------------------------------------------
-- pg_prove's role may not SET ROLE supabase_auth_admin; its privileges are checked instead (the local stack's GoTrue
-- calls the hook as that role on every sign-in and refresh: tests/e2e/auth/session-policy.spec.ts).
select ok(has_function_privilege('supabase_auth_admin', 'private.session_age_token_hook(jsonb)', 'EXECUTE')
          and has_function_privilege('supabase_auth_admin', 'private.session_policy_max_age_seconds()', 'EXECUTE')
          and has_function_privilege('supabase_auth_admin', 'private.session_policy_idle_seconds()', 'EXECUTE'),
  'supabase_auth_admin may execute the hook and both constants');
select ok(has_table_privilege('supabase_auth_admin', 'auth.sessions', 'SELECT'), 'supabase_auth_admin may read auth.sessions (the invoker hook reads it)');
select ok(has_schema_privilege('supabase_auth_admin', 'private', 'USAGE'), 'supabase_auth_admin has USAGE on private');

-- A session that becomes too old between two refreshes is refused on the next one (same row, moved back).
update auth.sessions set created_at = now() - interval '15 days' where id = 'c1540000-0000-4000-8000-0000000000d1';
select is(pg_temp.verdict(private.session_age_token_hook(pg_temp.event('c1540000-0000-4000-8000-0000000000d1'))), 'refused:403',
  'the same session moved 15 days back is refused');

select * from finish();
rollback;

-- rate_limits.test.sql — V2-12A 12A-02 (migration 000160; D-14, P1-26).
--   1. the closed policy list (bucket, window, limit, scope) and nothing else; an unknown or internal policy is refused by public.rate_limit_hit;
--   2. counts: an ip policy admits exactly its limit per window, then refuses (remaining and reset_at answered); a key that is not 64 hex
--      (an address in clear, 12A-06a M-2) is refused;
--   3. user and tenant keys come from the session: none without a session, a caller key is refused, another user's budget is untouched,
--      a user with no clinic is refused on a tenant policy;
--   4. window rollover: a full bucket of the previous window does not count in the current one;
--   5. the key is never stored in clear (only sha256(bucket || LF || key)); no API role holds any privilege on the table or the private helpers;
--      EXECUTE on public.rate_limit_hit is anon + authenticated only;
--   6. private.rate_limit_hit_key serves the internal API policies; public.session_status_check counts the caller's session.status hit and
--      answers my_tenant_access; ops.cleanup() purges buckets older than 1 day.
-- Every call runs under the real role (anon / authenticated with JWT claims). The file rolls back. Synthetic data only.
begin;
select plan(33);

-- 12A-06a (M-2): an ip key as the app sends it (64 lower-case hex; a stand-in for its HMAC of the address).
create function pg_temp.k(p text) returns text language sql as $f$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $f$;

insert into auth.users (id, email) values
  ('c1600000-0000-4000-8000-000000000101', 'c160-owner-a@example.test'),
  ('c1600000-0000-4000-8000-000000000102', 'c160-doctor-a@example.test'),
  ('c1600000-0000-4000-8000-000000000103', 'c160-outsider@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1600000-0000-4000-8000-00000000000a', 'Synthetic 000160 Clinic A', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'c1600000-0000-4000-8000-00000000000a' and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1600000-0000-4000-8000-000000000101', 'c1600000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1600000-0000-4000-8000-000000000102', 'c1600000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A');

-- One hit as anon (p_user null) or as a signed-in user: 'true:29', 'false:0' or 'error:<sqlstate>:<message>'. The hit persists.
create function pg_temp.hit(p_user uuid, p_policy text, p_key text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', 'authenticated')::text end, true);
    perform set_config('request.headers', '', true);
    if p_user is null then set local role anon; else set local role authenticated; end if;
    select h.allowed::text || ':' || h.remaining into v_out from public.rate_limit_hit(p_policy, p_key) h;
    reset role;
  exception
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;

-- p_n hits: 'allowed=<n>,denied=<n>'.
create function pg_temp.hits(p_user uuid, p_policy text, p_key text, p_n integer) returns text language plpgsql as $f$
declare
  v_allowed integer := 0;
  v_denied integer := 0;
  v_r text;
begin
  for i in 1..p_n loop
    v_r := pg_temp.hit(p_user, p_policy, p_key);
    if v_r like 'true:%' then v_allowed := v_allowed + 1;
    elsif v_r like 'false:%' then v_denied := v_denied + 1;
    else return v_r;
    end if;
  end loop;
  return 'allowed=' || v_allowed || ',denied=' || v_denied;
end;
$f$;

-- 1. The closed list -----------------------------------------------------------------------------------------------------------------------------
select set_eq(
  $$ select bucket || ':' || window_s || ':' || max_hits || ':' || scope from private.rate_limit_policies() $$,
  array['api.key:60:120:internal', 'api.tenant:60:600:internal', 'ai.user:60:10:user', 'ai.tenant:60:60:tenant',
        'search.patients:60:120:user', 'search.medicines:60:120:user', 'search.terminology:60:120:user',
        'public.token_ip:60:30:ip', 'invite.tenant:3600:20:tenant', 'session.status:60:60:user', 'palette.user:60:60:user',
        'auth.reauth.user:600:20:user', 'auth.reauth.session:600:10:session', 'auth.event.user:60:10:internal',
        'signup.verify:900:5:ip', 'coupon.user:900:5:user', 'coupon.ip:900:5:ip', 'coupon.tenant:86400:20:internal',
        'client_error.user:60:10:user'],
  'the closed policy list is exactly the D-14 policies'
);
select is(pg_temp.hit(null, 'search.anything', pg_temp.k('198.51.100.1')), 'error:P0001:INPUT_INVALID', 'an unknown policy is refused (no bucket can be invented)');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000101', 'api.key', 'some-key'), 'error:P0001:INPUT_INVALID',
  'an internal policy (api.key) is refused through the public function');
-- 12A-05: scoped to the refused calls' own keys (the API RPCs write real api.key buckets on a stack that also ran other tests).
select is((select count(*)::int from private.rate_limit_buckets
            where bucket = 'search.anything'
               or (bucket = 'api.key' and key_hash = private.rate_limit_key_hash('api.key', 'some-key'))), 0, 'the refused calls wrote nothing');

-- 2. Counts on an ip policy --------------------------------------------------------------------------------------------------------------------
select is(pg_temp.hit(null, 'public.token_ip', pg_temp.k('198.51.100.7')), 'true:29', 'the first hit is allowed with 29 remaining');
select is(pg_temp.hits(null, 'public.token_ip', pg_temp.k('198.51.100.7'), 29), 'allowed=29,denied=0', 'hits 2..30 are allowed');
select is(pg_temp.hit(null, 'public.token_ip', pg_temp.k('198.51.100.7')), 'false:0', 'the 31st hit in the window is refused');
select is(pg_temp.hit(null, 'public.token_ip', pg_temp.k('198.51.100.8')), 'true:29', 'another address has its own bucket');
select is(pg_temp.hit(null, 'public.token_ip', '2001:db8::1'), 'error:P0001:INPUT_INVALID',
  '12A-06a M-2: an address in clear is refused (only the app''s 64-hex HMAC of it)');
select is(pg_temp.hit(null, 'public.token_ip', upper(pg_temp.k('198.51.100.8'))), 'error:P0001:INPUT_INVALID',
  'an upper-case hex key is refused (one form per address)');
select ok(
  (select h.reset_at = to_timestamp((floor(extract(epoch from now()) / 60) + 1) * 60) and h.reset_at > now()
     from public.rate_limit_hit('public.token_ip', pg_temp.k('198.51.100.9')) h),
  'reset_at is the end of the current 60 s window'
);
select is(pg_temp.hit(null, 'public.token_ip', 'not-an-ip'), 'error:P0001:INPUT_INVALID', 'a key that is not an address is refused');
select is(pg_temp.hit(null, 'public.token_ip', null), 'error:P0001:INPUT_INVALID', 'an ip policy without a key is refused');
select is(pg_temp.hit(null, 'public.token_ip', repeat('1', 65)), 'error:P0001:INPUT_INVALID', 'an over-long address is refused');

-- 3. User and tenant keys come from the session ------------------------------------------------------------------------------------------------
select is(pg_temp.hit(null, 'search.patients', null), 'error:42501:UNAUTHENTICATED', 'a user policy without a session is refused');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000101', 'search.patients', 'c1600000-0000-4000-8000-000000000102'),
  'error:P0001:INPUT_INVALID', 'a caller cannot name the key of a user policy (no spending another user''s budget)');
select is(pg_temp.hits('c1600000-0000-4000-8000-000000000101', 'search.patients', null, 121), 'allowed=120,denied=1',
  'search.patients: 120 allowed per user per minute, the 121st refused');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000102', 'search.patients', null), 'true:119', 'another user''s budget is untouched');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000101', 'search.medicines', null), 'true:119', 'each search surface has its own bucket');
select is(pg_temp.hits('c1600000-0000-4000-8000-000000000101', 'invite.tenant', null, 21), 'allowed=20,denied=1',
  'invite.tenant: 20 per clinic per hour, the 21st refused');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000102', 'invite.tenant', null), 'error:42501:FORBIDDEN',
  '12A-06a L-1: a member without staff:invite cannot spend the clinic''s invite budget');
select is(pg_temp.hit('c1600000-0000-4000-8000-000000000103', 'invite.tenant', null), 'error:42501:FORBIDDEN',
  'a user with no clinic is refused on a tenant policy');

-- 4. Window rollover ---------------------------------------------------------------------------------------------------------------------------
insert into private.rate_limit_buckets (bucket, key_hash, window_start, count)
values ('public.token_ip', private.rate_limit_key_hash('public.token_ip', pg_temp.k('198.51.100.20')),
        to_timestamp((floor(extract(epoch from now()) / 60) - 1) * 60), 30);
select is(pg_temp.hit(null, 'public.token_ip', pg_temp.k('198.51.100.20')), 'true:29', 'a full bucket of the previous window does not count in this one');
select is((select count from private.rate_limit_buckets
            where bucket = 'public.token_ip' and key_hash = private.rate_limit_key_hash('public.token_ip', pg_temp.k('198.51.100.20'))
              and window_start < to_timestamp(floor(extract(epoch from now()) / 60) * 60)), 30,
  'the previous window''s row is left as it was');

-- 5. Stored form and privileges ----------------------------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from private.rate_limit_buckets b
    where position(convert_to('198.51.100.7', 'UTF8') in b.key_hash) > 0
       or position(convert_to('c1600000-0000-4000-8000-000000000101', 'UTF8') in b.key_hash) > 0
       or position(convert_to('c1600000-0000-4000-8000-00000000000a', 'UTF8') in b.key_hash) > 0),
  0, 'no address, user id or clinic id is stored in clear'
);
select ok(
  exists (select 1 from private.rate_limit_buckets b
           where b.bucket = 'public.token_ip' and b.key_hash = sha256(convert_to('public.token_ip' || E'\n' || pg_temp.k('198.51.100.7'), 'UTF8'))),
  'the key is stored as sha256(bucket || LF || key)'
);
select is(
  (select array_agg(attname::text order by attnum) from pg_attribute
    where attrelid = 'private.rate_limit_buckets'::regclass and attnum > 0 and not attisdropped),
  array['bucket', 'key_hash', 'window_start', 'count'], 'the bucket table has no other column'
);
select is_empty(
  $$ select r || ':' || t || ':' || p
       from unnest(array['anon', 'authenticated', 'service_role']) r,
            unnest(array['private.rate_limit_buckets']) t,
            unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
      where has_table_privilege(r, t, p) $$,
  'no API role holds any privilege on private.rate_limit_buckets'
);
select set_eq(
  $$ select p.oid::regprocedure::text || ':' || r
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
            unnest(array['anon', 'authenticated', 'service_role']) r
      where n.nspname || '.' || p.proname in ('public.rate_limit_hit', 'private.rate_limit_hit_key', 'private.rate_limit_policies',
                                             'private.rate_limit_key_hash', 'public.session_status_check')
        and has_function_privilege(r, p.oid, 'EXECUTE') $$,
  array['rate_limit_hit(text,text):anon', 'rate_limit_hit(text,text):authenticated', 'session_status_check(uuid):authenticated'],
  'EXECUTE: public.rate_limit_hit for anon and authenticated, session_status_check for authenticated; the private helpers for no API role'
);

-- 6. The internal path and retention -----------------------------------------------------------------------------------------------------------
select is((select h.allowed::text || ':' || h.remaining from private.rate_limit_hit_key('api.key', 'c1600000-key-hash') h), 'true:119',
  'private.rate_limit_hit_key serves the internal API policy (api.key, 120 a minute)');
create function pg_temp.status_as(p_user uuid, p_tenant uuid) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', 'authenticated')::text end, true);
    if p_user is null then set local role anon; else set local role authenticated; end if;
    select public.session_status_check(p_tenant)::text into v_out;
    reset role;
  exception
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;
select set_config('c160.status', pg_temp.status_as('c1600000-0000-4000-8000-000000000102', 'c1600000-0000-4000-8000-00000000000a'), true);
-- (a separate statement: a sibling subquery would read the snapshot taken before the function's hit)
select is(
  (current_setting('c160.status')::jsonb ->> 'access') || ':' || (current_setting('c160.status')::jsonb ->> 'allowed')
  || ':' || (select count::text from private.rate_limit_buckets
              where bucket = 'session.status' and key_hash = private.rate_limit_key_hash('session.status', 'c1600000-0000-4000-8000-000000000102')),
  'full:true:1', 'session_status_check answers the access level and counts one session.status hit of the caller'
);
select is(pg_temp.status_as(null, 'c1600000-0000-4000-8000-00000000000a'), 'error:42501:permission denied for function session_status_check',
  'session_status_check is refused without a session');

insert into private.rate_limit_buckets (bucket, key_hash, window_start, count)
values ('public.token_ip', private.rate_limit_key_hash('public.token_ip', pg_temp.k('198.51.100.30')), now() - interval '25 hours', 3);
-- V2-13 (000177): the retention rule rate_limit_buckets_1d replaces the ops.cleanup() step; approved here for this transaction.
insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, finished_at)
values ('c1600000-0000-4000-8000-0000000009f1', 'rate_limit_buckets_1d', 'dry_run', 'manual', current_date, now(), 'done', now());
update private.retention_rules set mode = 'live', approved_run_id = 'c1600000-0000-4000-8000-0000000009f1',
       approved_by = gen_random_uuid(), approved_at = now() where key = 'rate_limit_buckets_1d';
select set_config('c160.cleanup', jsonb_build_object('rate_limit_buckets', (private.retention_execute('rate_limit_buckets_1d', 'live', now(), 1000) ->> 'rows')::int)::text, true);
select ok(
  (current_setting('c160.cleanup')::jsonb ->> 'rate_limit_buckets')::int >= 1
    and not exists (select 1 from private.rate_limit_buckets where window_start < now() - interval '1 day')
    and exists (select 1 from private.rate_limit_buckets
                 where key_hash = private.rate_limit_key_hash('public.token_ip', pg_temp.k('198.51.100.7'))),
  'the rate_limit_buckets_1d retention rule purges buckets older than 1 day and keeps the current ones'
);

select * from finish();
rollback;

-- platform_portal.test.sql — V2-13c plan 13C-01 (SUB-09 portal shell, AUTH-08 platform side; SUB §9.2, AUTH §4.6;
-- decisions D-2, D-3, D-15; threats T-13C-01, T-13C-02). Tracer: an aal2 platform admin reads one seeded clinic's status
-- through platform.tenant_list() (and the public portal entry); an aal1 admin, a clinic owner and anon are refused.
--   1. catalogue: whoami / tenant_list are SECURITY DEFINER with search_path ''; whoami is EXECUTE for authenticated only,
--      tenant_list for authenticated and service_role; the public entries are SECURITY INVOKER, EXECUTE for authenticated
--      only; no platform.* function's result column is a clinical one (key allow-list over the whole schema);
--   2. whoami: {admin:false} for a non-admin and a revoked admin; {admin:true, aal, verified_factors} for an admin at any aal;
--   3. tenant_list (tracer): aal2 admin sees the clinic with its status, plan, owner and counts; aal1 admin, owner, revoked
--      admin refused (PLATFORM_ADMIN_REQUIRED), anon cannot reach it; the closed filter; one audit row per call;
--   4. D-15: owners keep reading subscription_events but not its actor_id column.
-- Synthetic data only; the file rolls back.
begin;
select plan(31);

insert into auth.users (id, email) values
  ('13c01000-0000-4000-8000-000000000001', 'c13c01-admin@example.test'),
  ('13c01000-0000-4000-8000-000000000002', 'c13c01-owner@example.test'),
  ('13c01000-0000-4000-8000-000000000003', 'c13c01-revoked@example.test');
insert into public.platform_admins (user_id) values
  ('13c01000-0000-4000-8000-000000000001'), ('13c01000-0000-4000-8000-000000000003');
update public.platform_admins set revoked_at = now() where user_id = '13c01000-0000-4000-8000-000000000003';
-- Two verified TOTP factors and one unverified for the admin (only verified ones count).
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) values
  (gen_random_uuid(), '13c01000-0000-4000-8000-000000000001', 'Phone', 'totp', 'verified', now(), now(), 'SYNTHETICSECRETA'),
  (gen_random_uuid(), '13c01000-0000-4000-8000-000000000001', 'Backup', 'totp', 'verified', now(), now(), 'SYNTHETICSECRETB'),
  (gen_random_uuid(), '13c01000-0000-4000-8000-000000000001', 'Spare', 'totp', 'unverified', now(), now(), 'SYNTHETICSECRETC');

insert into public.tenants (id, name) values ('13c01000-0000-4000-8000-00000000000a', 'Synthetic 13C-01 Trial Clinic');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('13c01000-0000-4000-8000-000000000002', '13c01000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner 13C');
update public.tenant_subscriptions s
   set status = 'trialing',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1),
       trial_start = now() - interval '1 day', trial_end = now() + interval '13 days',
       access_ends_at = now() + interval '14 days', trial_consumed = true
 where tenant_id = '13c01000-0000-4000-8000-00000000000a';
insert into public.patients (tenant_id, full_name, phone, created_by)
select '13c01000-0000-4000-8000-00000000000a', 'Synthetic Patient ' || g, '+91999990000' || g, '13c01000-0000-4000-8000-000000000002'
  from generate_series(1, 3) g;

-- Run p_sql as p_role with a JWT for p_user (aal p_aal); 'ok' or 'error:<sqlstate>:<message>'; always rolled back.
create function pg_temp.try_as(p_role text, p_user uuid, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', p_role, 'aal', p_aal)::text end, true);
    if p_role <> 'postgres' then execute format('set local role %I', p_role); end if;
    execute p_sql;
    v_out := 'ok';
    raise exception 'sentinel' using errcode = 'P0S13';
  exception
    when sqlstate 'P0S13' then null;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
-- The single text value p_sql returns as (p_role, p_user, p_aal), rolled back.
create function pg_temp.val_as(p_role text, p_user uuid, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', p_role, 'aal', p_aal)::text end, true);
    if p_role <> 'postgres' then execute format('set local role %I', p_role); end if;
    execute p_sql into v_out;
    raise exception 'sentinel' using errcode = 'P0S13';
  exception
    when sqlstate 'P0S13' then null;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;

-- 1. Catalogue ---------------------------------------------------------------------------------------------------------
select is(
  (select string_agg(p.proname || ':' || p.prosecdef || ':' || coalesce('search_path=""' = any(p.proconfig), false) || ':' ||
            coalesce((select string_agg(a.grantee::regrole::text, ',' order by 1)
                        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner), ''), ' ' order by p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'platform' and p.proname in ('whoami', 'tenant_list')),
  'tenant_list:true:true:authenticated,service_role whoami:true:true:authenticated',
  'whoami and tenant_list: SECURITY DEFINER, search_path '''', whoami authenticated only');
select is(
  (select string_agg(p.proname || ':' || p.prosecdef || ':' ||
            coalesce((select string_agg(a.grantee::regrole::text, ',' order by 1)
                        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner), ''), ' ' order by p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('platform_whoami', 'platform_tenant_list')),
  'platform_tenant_list:false:authenticated platform_whoami:false:authenticated',
  'the portal entries are SECURITY INVOKER and EXECUTE for authenticated only (no anon, no service_role)');
-- D-2 key allow-list: no result column of any platform.* function names clinical content.
select is_empty(
  $$ select p.proname || '.' || a.name
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join lateral unnest(p.proargnames, p.proargmodes) as a(name, mode)
      where n.nspname = 'platform' and a.mode in ('o', 't')
        and a.name ~* '(diagnos|prescri|medic|drug|complaint|symptom|vital|allerg|clinical|note|history|exam|lab_|result|dose|icd|visit_|consult|phone_number|dob|birth|address|aadhaar|abha)' $$,
  'no platform.* result column names clinical or patient-identifying content (D-2 key allow-list)');
select is(
  (select string_agg(a.name, ',' order by a.ord)
     from pg_proc p cross join lateral unnest(p.proargnames, p.proargmodes) with ordinality as a(name, mode, ord)
    where p.oid = 'platform.tenant_list(jsonb, uuid)'::regprocedure and a.mode = 't'),
  'tenant_id,clinic_name,created_at,status,plan_code,trial_end,current_period_end,access_ends_at,grace_until,cancel_at_period_end,expired_at,archive_at,archived_at,purge_at,purged_at,comp_until,owner_name,owner_email,member_count,patient_count',
  'tenant_list returns exactly the closed column list');

-- 2. whoami ------------------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal1', 'select public.platform_whoami()::text'),
  '{"aal": "aal1", "admin": true, "verified_factors": 2}', 'an admin at aal1 learns aal1 and two verified factors (the unverified one does not count)');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2', 'select public.platform_whoami()::text'),
  '{"aal": "aal2", "admin": true, "verified_factors": 2}', 'the same admin at aal2');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000002', 'aal2', 'select public.platform_whoami()::text'),
  '{"admin": false}', 'a clinic owner (not an admin) learns only admin:false');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000003', 'aal2', 'select public.platform_whoami()::text'),
  '{"admin": false}', 'a revoked admin learns only admin:false');
select alike(pg_temp.try_as('anon', null, null, 'select public.platform_whoami()'), 'error:42501:%', 'anon cannot call the whoami entry');
select alike(pg_temp.try_as('service_role', null, null, 'select platform.whoami()'), 'error:42501:%', 'the service role cannot call whoami');

-- 3. tenant_list (tracer) ----------------------------------------------------------------------------------------------
create temp table c13_audit_before on commit drop as select count(*)::int as n from public.platform_audit_log;
select is(
  pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2',
    $$select r ->> 'status' || ':' || (r ->> 'plan_code') || ':' || (r ->> 'owner_name') || ':' || (r ->> 'owner_email') || ':' ||
             (r ->> 'member_count') || ':' || (r ->> 'patient_count')
        from public.platform_tenant_list('{}'::jsonb) r where r ->> 'tenant_id' = '13c01000-0000-4000-8000-00000000000a'$$),
  'trialing:standard:Synthetic Owner 13C:c13c01-owner@example.test:1:3',
  'tracer: an aal2 admin reads the clinic''s status, plan, owner and counts through the portal entry');
select is(pg_temp.try_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal1', $$select public.platform_tenant_list('{}'::jsonb)$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'tracer: the same admin at aal1 is refused');
select is(pg_temp.try_as('authenticated', '13c01000-0000-4000-8000-000000000002', 'aal2', $$select public.platform_tenant_list('{}'::jsonb)$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'tracer: a clinic owner at aal2 is refused');
select is(pg_temp.try_as('authenticated', '13c01000-0000-4000-8000-000000000003', 'aal2', $$select public.platform_tenant_list('{}'::jsonb)$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a revoked admin at aal2 is refused');
select alike(pg_temp.try_as('anon', null, null, $$select public.platform_tenant_list('{}'::jsonb)$$), 'error:42501:%',
  'tracer: anon cannot call the portal entry');
select is(pg_temp.try_as('authenticated', '13c01000-0000-4000-8000-000000000002', 'aal2',
    $$select platform.tenant_list('{}'::jsonb, '13c01000-0000-4000-8000-000000000001')$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'naming the admin in p_actor does not help a JWT caller');
select is(pg_temp.try_as('service_role', null, null, $$select platform.tenant_list('{}'::jsonb)$$),
  'error:42501:PLATFORM_ACTOR_INVALID', 'the service role without an admin p_actor is refused');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2',
    $$select count(*)::text from public.platform_tenant_list('{"status": "trialing", "q": "13C-01 Trial"}'::jsonb)$$),
  '1', 'the filter by status and clinic name finds the clinic');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2',
    $$select count(*)::text from public.platform_tenant_list('{"status": "expired", "q": "13C-01 Trial"}'::jsonb)$$),
  '0', 'another status excludes it');
select is(pg_temp.val_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2',
    $$select count(*)::text from public.platform_tenant_list('{"q": "13C-01%Trial"}'::jsonb)$$),
  '0', 'the name filter treats % literally (no wildcard injection)');
select is_empty(
  $$ select f from unnest(array['{"status": "nope"}', '{"tenant_id": "x"}', '[]', '{"q": "' || repeat('x', 101) || '"}']) f
      where pg_temp.try_as('authenticated', '13c01000-0000-4000-8000-000000000001', 'aal2',
              format('select public.platform_tenant_list(%L::jsonb)', f)) <> 'error:P0001:INPUT_INVALID' $$,
  'the filter is closed: an unknown status, an unknown key, a non-object and a long name are INPUT_INVALID');
select is((select count(*)::int from public.platform_audit_log) - (select n from c13_audit_before), 0,
  'refused and rolled-back calls left no audit row');
select is(
  (select pg_temp.try_as('postgres', null, null,
     $$select platform.tenant_list('{"status": "trialing"}'::jsonb, '13c01000-0000-4000-8000-000000000001')$$)), 'ok',
  'postgres with an admin p_actor may list (SQL channel)');
-- A kept call: as postgres outside the rollback helper.
select ok((select count(*) > 0 from platform.tenant_list('{"status": "trialing"}'::jsonb, '13c01000-0000-4000-8000-000000000001')),
  'a kept call returns rows');
select is(
  (select actor_id::text || ':' || channel || ':' || (payload -> 'filter' ->> 'status') from public.platform_audit_log
    where action = 'tenant.list' order by occurred_at desc, id limit 1),
  '13c01000-0000-4000-8000-000000000001:sql:trialing', 'the list call wrote one tenant.list audit row (actor, channel, filter)');

-- 4. D-15 --------------------------------------------------------------------------------------------------------------
select is(
  has_column_privilege('authenticated', 'public.subscription_events', 'actor_id', 'SELECT')::text || ':' ||
  has_column_privilege('authenticated', 'public.subscription_events', 'type', 'SELECT')::text || ':' ||
  has_table_privilege('authenticated', 'public.subscription_events', 'SELECT')::text,
  'false:true:false', 'D-15: authenticated reads subscription_events columns except actor_id (no table-wide SELECT)');
select is(has_any_column_privilege('authenticated', 'public.tenant_entitlement_overrides', 'SELECT'), false,
  'D-15: authenticated reads no column of tenant_entitlement_overrides (granted_by stays private)');

-- 5. 13C-06a (adv M3): the server-side idle rule ----------------------------------------------------------------------
create function pg_temp.touch_as(p_user uuid, p_session uuid) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal2', 'session_id', p_session)::text, true);
  set local role authenticated;
  begin
    select public.platform_touch_session() into v_out;
  exception when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  return v_out;
end;
$f$;
select is(pg_temp.touch_as('13c01000-0000-4000-8000-000000000001', '13c01000-0000-4000-8000-0000000005e1'), 'ok', 'a fresh admin session is recorded');
update private.platform_session_activity set last_seen = now() - interval '31 minutes' where session_id = '13c01000-0000-4000-8000-0000000005e1';
select is(pg_temp.touch_as('13c01000-0000-4000-8000-000000000001', '13c01000-0000-4000-8000-0000000005e1'), 'idle',
  'a session last seen 31 minutes ago is idle (the portal signs it out)');
select is(pg_temp.touch_as('13c01000-0000-4000-8000-000000000001', '13c01000-0000-4000-8000-0000000005e1'), 'idle',
  'and stays idle (an idle touch does not refresh it)');
select is(pg_temp.touch_as('13c01000-0000-4000-8000-000000000002', '13c01000-0000-4000-8000-0000000005e2'), 'error:42501:PLATFORM_ADMIN_REQUIRED',
  'a clinic owner cannot record a platform session');

select * from finish();
rollback;

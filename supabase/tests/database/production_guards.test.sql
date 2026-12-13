-- production_guards.test.sql — V2-15 plan 15-01, migration 000205_production_guards.
--   1. catalogue: platform_settings.environment (text, default 'local', checked values); platform.set_environment is
--      SECURITY DEFINER, the guard trigger functions invoker, all with search_path ''; set_environment is executable by
--      authenticated and service_role only; the private helpers by no API role;
--   2. the predicate: our seed / fixture / placeholder ids are test-looking; a live-shaped Razorpay id is not;
--   3. outside production a test-looking provider plan id is accepted (local stacks, CI, staging keep working);
--   4. set_environment: actor rule (non-admin JWT, aal1 admin, anon refused; aal2 admin recorded as themselves, channel ui;
--      postgres needs an admin p_actor, channel sql), input checks, the same value is a no-op without an audit row;
--   5. becoming production is refused while a test-looking plan id exists (RPC and direct UPDATE);
--   6. in production a test-looking provider plan id is refused on INSERT, UPDATE and through create_plan_price; a
--      live-shaped id is accepted;
--   7. production is one-way (RPC and direct UPDATE), and a refused call writes no audit row.
-- Synthetic data only; the file rolls back.
begin;
select plan(41);

-- Fixtures (synthetic) ---------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c1500000-0000-4000-8000-000000000001', 'c15-admin@example.test'),
  ('c1500000-0000-4000-8000-000000000002', 'c15-user@example.test');
insert into public.platform_admins (user_id, granted_by) values ('c1500000-0000-4000-8000-000000000001', null);

-- Runs p_sql as p_role with a JWT for p_user (aal p_aal); 'ok' or 'error:<sqlstate>:<message>'. Kept on success unless
-- p_keep is false; a failure rolls back its subtransaction.
create function pg_temp.do_as(p_role text, p_user uuid, p_aal text, p_sql text, p_keep boolean default true)
returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', p_role, 'aal', p_aal)::text end, true);
    if p_role <> 'postgres' then execute format('set local role %I', p_role); end if;
    execute p_sql;
    v_out := 'ok';
    if not p_keep then raise exception 'c15 sentinel' using errcode = 'P0S15'; end if;
    reset role;
    perform set_config('request.jwt.claims', '', true);
  exception
    when sqlstate 'P0S15' then null;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;

create temp table c15_std on commit drop as select p.id from public.plans p where p.code = 'standard';
create function pg_temp.insert_price(p_provider_plan_id text) returns text language plpgsql as $f$
begin
  insert into public.plan_prices (plan_id, billing_model, base_amount_paise, tax_rate_bp, "interval", interval_count,
                                  provider_plan_id, active_from)
  values ((select id from c15_std), 'flat_recurring', 149900, 1800, 'month', 1, p_provider_plan_id, now() + interval '400 days');
  return 'ok';
exception when others then return 'error:' || sqlstate || ':' || sqlerrm;
end;
$f$;
create temp table c15_audit on commit drop as select count(*)::int as n from public.platform_audit_log;
create function pg_temp.audit_rows() returns int language sql as $f$
  select count(*)::int - (select n from c15_audit) from public.platform_audit_log
$f$;

-- 1. Catalogue -------------------------------------------------------------------------------------------------------------
select has_column('public', 'platform_settings', 'environment', 'platform_settings has an environment column');
select col_type_is('public', 'platform_settings', 'environment', 'text', 'environment is text');
select col_not_null('public', 'platform_settings', 'environment', 'environment is NOT NULL');
select col_default_is('public', 'platform_settings', 'environment', 'local', 'environment defaults to local (local, CI and staging keep working)');
select is((select environment from public.platform_settings where id), 'local', 'a freshly migrated database is local');
select throws_ok($$ update public.platform_settings set environment = 'prod' where id $$, '23514', null,
  'environment accepts only local, staging or production');
select is(
  (select array_agg(p.proname::text || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '') order by p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname, p.proname) in (('private', 'plan_prices_production_guard'), ('private', 'platform_settings_environment_guard'),
                                     ('platform', 'set_environment'))),
  array['plan_prices_production_guard:false:search_path=""', 'platform_settings_environment_guard:false:search_path=""',
        'set_environment:true:search_path=""'],
  'set_environment is SECURITY DEFINER; the guard trigger functions run as the writer (invoker); all pin search_path empty');
select is(
  array[has_function_privilege('anon', 'platform.set_environment(text, text, uuid)', 'EXECUTE'),
        has_function_privilege('authenticated', 'platform.set_environment(text, text, uuid)', 'EXECUTE'),
        has_function_privilege('service_role', 'platform.set_environment(text, text, uuid)', 'EXECUTE')],
  array[false, true, true], 'set_environment: no anon; authenticated and service_role (gated inside by the actor rule)');
select is(
  (select bool_or(has_function_privilege(r, f, 'EXECUTE'))
     from unnest(array['anon', 'authenticated', 'service_role']) r
    cross join unnest(array['private.provider_plan_id_looks_test(text)', 'private.plan_prices_production_guard()',
                            'private.platform_settings_environment_guard()']) f),
  false, 'no API role may execute the private predicate or the trigger functions');
select is(
  (select array_agg(t.tgname::text order by t.tgname) from pg_trigger t
    where t.tgrelid in ('public.plan_prices'::regclass, 'public.platform_settings'::regclass)
      and t.tgname in ('plan_prices_production_guard', 'platform_settings_environment_guard') and t.tgenabled = 'O'),
  array['plan_prices_production_guard', 'platform_settings_environment_guard'], 'both guard triggers exist and are enabled');

-- 2. The predicate -----------------------------------------------------------------------------------------------------------
select is(
  (select array_agg(private.provider_plan_id_looks_test(v) order by o)
     from unnest(array['plan_FakeStandard', 'plan_SyntheticStd01', 'plan_fake_standard', 'plan_TESTabc12345', 'plan_abc',
                       'rzp_live_Ab12Cd34Ef56Gh', 'plan_Ab12Cd34Ef56Gh', 'plan_00000000000001']) with ordinality u(v, o)),
  array[true, true, true, true, true, true, false, false],
  'fixture / marker / short / non-plan ids are test-looking; live-shaped plan ids are not');
select is(private.provider_plan_id_looks_test(null), false, 'a missing provider plan id is not test-looking (unlinked price)');

-- 3. Outside production a test-looking id is accepted -------------------------------------------------------------------------
select is(pg_temp.insert_price('plan_FakeLocalC15'), 'ok', 'local: a test-looking provider plan id is accepted');

-- 4. set_environment: actor rule, input, no-op ------------------------------------------------------------------------------
select is(pg_temp.do_as('anon', null, null, $$select platform.set_environment('staging', 'synthetic', null)$$),
  'error:42501:permission denied for schema platform', 'anon cannot reach set_environment (no USAGE on schema platform)');
select is(pg_temp.do_as('authenticated', 'c1500000-0000-4000-8000-000000000002', 'aal2',
  $$select platform.set_environment('staging', 'synthetic', 'c1500000-0000-4000-8000-000000000001')$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a non-admin JWT caller is refused, even naming an admin in p_actor');
select is(pg_temp.do_as('authenticated', 'c1500000-0000-4000-8000-000000000001', 'aal1',
  $$select platform.set_environment('staging', 'synthetic', null)$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'an aal1 admin session is refused (aal2 required)');
select is(pg_temp.do_as('postgres', null, null, $$select platform.set_environment('staging', 'synthetic', null)$$),
  'error:42501:PLATFORM_ACTOR_INVALID', 'postgres without an admin p_actor is refused');
select is(pg_temp.do_as('service_role', null, null,
  $$select platform.set_environment('staging', 'synthetic', 'c1500000-0000-4000-8000-000000000002')$$),
  'error:42501:PLATFORM_ACTOR_INVALID', 'service_role naming a non-admin p_actor is refused');
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('local', 'synthetic', 'c1500000-0000-4000-8000-000000000001')$$),
  'error:P0001:INPUT_INVALID', 'there is no path back to local through the RPC');
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('staging', '  ', 'c1500000-0000-4000-8000-000000000001')$$),
  'error:P0001:INPUT_INVALID', 'a reason is required');
select is(pg_temp.audit_rows(), 0, 'refused calls wrote no audit row');
select is(pg_temp.do_as('authenticated', 'c1500000-0000-4000-8000-000000000001', 'aal2',
  $$select platform.set_environment('staging', 'synthetic staging mark', null)$$),
  'ok', 'an aal2 platform admin may mark the database staging');
select is((select environment from public.platform_settings where id), 'staging', 'the database is now staging');
select is(
  (select actor_id::text || '|' || channel || '|' || (payload ->> 'before') || '|' || (payload ->> 'after') || '|' || (payload ->> 'reason')
     from public.platform_audit_log where action = 'settings.set_environment' and payload ->> 'after' = 'staging'),
  'c1500000-0000-4000-8000-000000000001|ui|local|staging|synthetic staging mark',
  'one audit row: the admin, channel ui, before, after, reason');
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('staging', 'again', 'c1500000-0000-4000-8000-000000000001')$$),
  'ok', 'the same value again succeeds');
select is(pg_temp.audit_rows(), 1, 'the same value again is a no-op that writes no audit row');

-- 5. Becoming production with a test-looking plan id is refused ----------------------------------------------------------------
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('production', 'synthetic', 'c1500000-0000-4000-8000-000000000001')$$),
  'error:P0001:PROVIDER_PLAN_ID_NOT_LIVE', 'set_environment(production) is refused while a test-looking plan id exists');
select throws_ok($$ update public.platform_settings set environment = 'production' where id $$, 'P0001', 'PROVIDER_PLAN_ID_NOT_LIVE',
  'a direct UPDATE to production is refused while a test-looking plan id exists');
select is((select environment from public.platform_settings where id), 'staging', 'the refused calls left the database staging');
delete from public.plan_prices where provider_plan_id = 'plan_FakeLocalC15';
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('production', 'synthetic go-live mark', 'c1500000-0000-4000-8000-000000000001')$$),
  'ok', 'with no test-looking plan id the admin (channel sql) marks the database production');
select is(
  (select channel || '|' || (payload ->> 'before') || '|' || (payload ->> 'after')
     from public.platform_audit_log where action = 'settings.set_environment' and payload ->> 'after' = 'production'),
  'sql|staging|production', 'the production mark is audited (channel sql)');

-- 6. In production a test-looking provider plan id is refused ---------------------------------------------------------------
select is(pg_temp.insert_price('plan_FakeStandard'), 'error:P0001:PROVIDER_PLAN_ID_NOT_LIVE',
  'production: a direct INSERT of a fixture plan id is refused');
select is(pg_temp.insert_price('plan_SyntheticStd01'), 'error:P0001:PROVIDER_PLAN_ID_NOT_LIVE',
  'production: a synthetic plan id is refused');
select is(pg_temp.insert_price('<live plan id>'), 'error:P0001:PROVIDER_PLAN_ID_NOT_LIVE',
  'production: an unchanged runbook placeholder is refused (the shape check)');
select is(pg_temp.insert_price('plan_Ab12Cd34Ef56Gh'), 'ok', 'production: a live-shaped plan id is accepted');
select throws_ok($$ update public.plan_prices set provider_plan_id = 'plan_TestSwap0001' where provider_plan_id = 'plan_Ab12Cd34Ef56Gh' $$,
  'P0001', 'PROVIDER_PLAN_ID_NOT_LIVE', 'production: an UPDATE to a test-looking plan id is refused');
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.create_plan_price('standard', 'flat_recurring', 149900, 1800, false, 'plan_FakeViaRpc01', now() + interval '500 days',
                                       'c1500000-0000-4000-8000-000000000001')$$),
  'error:P0001:PROVIDER_PLAN_ID_NOT_LIVE', 'production: platform.create_plan_price with a test-looking id is refused');
select is(pg_temp.insert_price(null), 'ok', 'production: a price without a provider plan id is still accepted');

-- 7. Production is one-way -----------------------------------------------------------------------------------------------------
select is(pg_temp.do_as('postgres', null, null,
  $$select platform.set_environment('staging', 'synthetic', 'c1500000-0000-4000-8000-000000000001')$$),
  'error:P0001:ENVIRONMENT_ONE_WAY', 'set_environment cannot move a production database back to staging');
select throws_ok($$ update public.platform_settings set environment = 'local' where id $$, 'P0001', 'ENVIRONMENT_ONE_WAY',
  'a direct UPDATE cannot move a production database back to local');
select is(pg_temp.audit_rows(), 2, 'the refused one-way calls wrote no audit row (two rows in total: staging, production)');

select * from finish();
rollback;

-- clq18_specialties.test.sql — CLQ-18 Parts 1-2 (migration 000197; plan CLQ-15-17-18 §3.3; PO decisions 2026-12-11 D1-D5).
--   1. platform_settings.enabled_specialties: default {general_physician}; CHECK refuses an unknown key and a list without general_physician;
--   2. tenants.specialties CHECK: catalogue keys only (a display label or unknown text is refused);
--   3. the gate trigger: a speciality ADDED that is not released raises SPECIALTY_NOT_AVAILABLE for every writer (an owner's PATCH through RLS,
--      service role, the table owner, an INSERT); a stored one is kept (other columns, re-saving it, removing it); after release it can be added;
--   4. RLS is unchanged: a receptionist's or another clinic's owner's PATCH writes nothing;
--   5. enabled_specialties(): signed in only (anon refused), the definer read has search_path '' and the trigger function no API grant;
--   6. session_bootstrap clinic.specialties: none stored = {general_physician}; stored ∩ released (released order); a stored but unreleased one is
--      not answered; another clinic gets NULL;
--   7. the label -> key rename (private.clq18_specialty_keys) on synthetic values: the six labels map to keys, keys stay, unknown text and duplicates
--      are dropped, the first position is kept (existing non-GP rows keep their choice, D2).
-- Synthetic data only; everything rolls back.
begin;
select plan(37);

-- The released list starts as the platform default for every run (rolled back with the file).
update public.platform_settings set enabled_specialties = '{general_physician}' where id;

insert into auth.users (id, email) values
  ('c1970000-0000-4000-8000-000000000101', 'c197-owner-a@example.test'),
  ('c1970000-0000-4000-8000-000000000102', 'c197-receptionist-a@example.test'),
  ('c1970000-0000-4000-8000-000000000103', 'c197-admin-a@example.test'),
  ('c1970000-0000-4000-8000-000000000201', 'c197-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c1970000-0000-4000-8000-00000000000a', 'Synthetic 000197 Clinic A'),
  ('c1970000-0000-4000-8000-00000000000b', 'Synthetic 000197 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1970000-0000-4000-8000-00000000000a', 'c1970000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1970000-0000-4000-8000-000000000101', 'c1970000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1970000-0000-4000-8000-000000000102', 'c1970000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1970000-0000-4000-8000-000000000103', 'c1970000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('c1970000-0000-4000-8000-000000000201', 'c1970000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');

-- Runs p_sql as a signed-in user whose session's active clinic is p_active (the x-clinicos-tenant header): its text result, or 'error:<sqlstate>:<message>'.
create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1970000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1970000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
  begin
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;
-- A PATCH of clinic p_tenant's specialities (as PostgREST sends it): the number of rows written.
create function pg_temp.patch(p_user text, p_tenant text, p_specialties text) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ with u as (update public.tenants set specialties = %L::text[] where id = %L returning 1) select count(*)::text from u $q$,
                                        p_specialties, ('c1970000-0000-4000-8000-00000000000' || p_tenant)::uuid), p_tenant)
$f$;
create function pg_temp.stored(p_tenant text) returns text language sql as $f$
  select t.specialties::text from public.tenants t where t.id = ('c1970000-0000-4000-8000-00000000000' || p_tenant)::uuid
$f$;
create function pg_temp.boot(p_user text, p_tenant text default 'a') returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select coalesce(public.session_bootstrap(%L) #>> '{clinic,specialties}', 'NULL') $q$,
                                        ('c1970000-0000-4000-8000-00000000000' || p_tenant)::uuid), p_tenant)
$f$;

-- 1. The released list ------------------------------------------------------------------------------------------------------------------------
select is((select column_default from information_schema.columns where table_schema = 'public' and table_name = 'platform_settings' and column_name = 'enabled_specialties'),
  '''{general_physician}''::text[]', 'enabled_specialties defaults to {general_physician} (D1)');
select throws_ok($$ update public.platform_settings set enabled_specialties = '{general_physician,cardiology}' where id $$,
  '23514', null, 'the released list refuses a key outside the catalogue');
select throws_ok($$ update public.platform_settings set enabled_specialties = '{dental}' where id $$,
  '23514', null, 'the released list always keeps general_physician');

-- 2. The clinic's stored keys (the gate is set aside here so the CHECK itself answers; the trigger would refuse these first) -----------------------
alter table public.tenants disable trigger tenants_specialties_gate;
select throws_ok($$ update public.tenants set specialties = '{"General Physician"}' where id = 'c1970000-0000-4000-8000-00000000000a' $$,
  '23514', null, 'tenants.specialties refuses a display label (keys only since 000197)');
select throws_ok($$ update public.tenants set specialties = '{general_physician,cardiology}' where id = 'c1970000-0000-4000-8000-00000000000a' $$,
  '23514', null, 'tenants.specialties refuses an unknown key');
alter table public.tenants enable trigger tenants_specialties_gate;

-- 3. The gate -------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.patch('101', 'a', '{general_physician}'), '1', 'the owner saves general_physician (released)');
select is(pg_temp.patch('101', 'a', '{general_physician,dental}'), 'error:P0001:SPECIALTY_NOT_AVAILABLE',
  'the owner''s PATCH adding dental while it is not released is refused (SPECIALTY_NOT_AVAILABLE)');
select is(pg_temp.stored('a'), '{general_physician}', '... and nothing was written');
select is(pg_temp.patch('103', 'a', '{obgyn}'), 'error:P0001:SPECIALTY_NOT_AVAILABLE', 'an admin adding obgyn is refused too');
set local role service_role;
select throws_ok($$ update public.tenants set specialties = '{general_physician,pediatrics}' where id = 'c1970000-0000-4000-8000-00000000000a' $$,
  'P0001', 'SPECIALTY_NOT_AVAILABLE', 'a service-role write adding pediatrics is refused (the gate is not an API check)');
reset role;
select throws_ok($$ update public.tenants set specialties = '{dermatology}' where id = 'c1970000-0000-4000-8000-00000000000a' $$,
  'P0001', 'SPECIALTY_NOT_AVAILABLE', 'a direct table write by the table owner adding dermatology is refused');
select throws_ok($$ insert into public.tenants (id, name, specialties) values ('c1970000-0000-4000-8000-00000000000c', 'Synthetic 000197 Clinic C', '{orthopedics}') $$,
  'P0001', 'SPECIALTY_NOT_AVAILABLE', 'an INSERT with an unreleased speciality is refused');
select lives_ok($$ insert into public.tenants (id, name) values ('c1970000-0000-4000-8000-00000000000d', 'Synthetic 000197 Clinic D') $$,
  'an INSERT with no speciality (every new clinic, D5) passes');

-- Release dental: it can be added; then withdraw the release: the stored dental is kept (D2).
update public.platform_settings set enabled_specialties = '{general_physician,dental}' where id;
select is(pg_temp.patch('101', 'a', '{general_physician,dental}'), '1', 'once dental is released the owner can add it');
select is(pg_temp.stored('a'), '{general_physician,dental}', '... and it is stored');
select is(pg_temp.boot('102'), '["general_physician", "dental"]', 'bootstrap: stored ∩ released, in the released order');
update public.platform_settings set enabled_specialties = '{general_physician}' where id;
select is(pg_temp.as_user('101', $q$ with u as (update public.tenants set name = 'Synthetic 000197 Clinic A Renamed' where id = 'c1970000-0000-4000-8000-00000000000a' returning 1) select count(*)::text from u $q$),
  '1', 'with dental no longer released, a save of another column passes (the stored dental is not re-checked)');
select is(pg_temp.patch('101', 'a', '{dental,general_physician}'), '1', 're-saving the stored dental (reordered) passes: it is kept, not added');
select is(pg_temp.stored('a'), '{dental,general_physician}', '... and it is still stored (D2: existing non-GP choices are left as they are)');
select is(pg_temp.boot('102'), '["general_physician"]', 'bootstrap: a stored speciality that is not released is not answered');
select is(pg_temp.patch('101', 'a', '{dental,general_physician,pediatrics}'), 'error:P0001:SPECIALTY_NOT_AVAILABLE',
  'adding pediatrics next to the kept dental is refused');
select is(pg_temp.patch('101', 'a', '{general_physician}'), '1', 'removing the stored dental passes');
select is(pg_temp.patch('101', 'a', '{general_physician,dental}'), 'error:P0001:SPECIALTY_NOT_AVAILABLE', '... and once removed it cannot be added back while unreleased');

-- 4. RLS is unchanged -------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.patch('102', 'a', '{general_physician}'), '0', 'a receptionist''s PATCH writes nothing (tenants_update: clinic:manage)');
select is(pg_temp.patch('201', 'a', '{general_physician}'), '0', 'another clinic''s owner writes nothing in A');

-- 5. Grants -------------------------------------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.enabled_specialties()', 'EXECUTE'), 'anon cannot execute public.enabled_specialties()');
select ok(has_function_privilege('authenticated', 'public.enabled_specialties()', 'EXECUTE'), 'authenticated can execute public.enabled_specialties()');
select is(pg_temp.as_user('102', $q$ select public.enabled_specialties()::text $q$), '{general_physician}', 'a signed-in member reads the released list');
select is((select p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'private.enabled_specialties()'::regprocedure),
  'true:search_path=""', 'private.enabled_specialties is a definer read with search_path pinned');
select is((select p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') from pg_proc p where p.oid = 'public.enabled_specialties()'::regprocedure),
  'false:search_path=""', 'public.enabled_specialties is an INVOKER wrapper with search_path pinned');
select ok(not has_function_privilege('authenticated', 'private.tenants_specialties_gate()', 'EXECUTE')
          and not has_function_privilege('anon', 'private.tenants_specialties_gate()', 'EXECUTE'),
  'the gate''s trigger function has no API grant');

-- 6. Bootstrap ----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.boot('201', 'b'), '["general_physician"]', 'bootstrap: a clinic with no stored speciality answers general_physician (D5)');
update public.platform_settings set enabled_specialties = '{general_physician,dental}' where id;
update public.tenants set specialties = '{dental}' where id = 'c1970000-0000-4000-8000-00000000000b';
select is(pg_temp.boot('201', 'b'), '["dental"]', 'bootstrap: a dental-only clinic answers dental once released');
select is(pg_temp.as_user('101', $q$ select coalesce(public.session_bootstrap('c1970000-0000-4000-8000-00000000000b')::text, 'NULL') $q$, 'a'), 'NULL',
  'bootstrap: another clinic''s answer is NULL (the existing gate)');

-- 7. The rename ---------------------------------------------------------------------------------------------------------------------------------
select is(private.clq18_specialty_keys('{"General Physician","Dental","Gynaecology/Obstetrics","Pediatrics","Dermatology","Orthopedics"}'),
  '{general_physician,dental,obgyn,pediatrics,dermatology,orthopedics}'::text[], 'the six display labels map to their keys, in order');
select is(private.clq18_specialty_keys('{dental,"Free text",general_physician,"Dental",NULL}'),
  '{dental,general_physician}'::text[], 'keys stay; unknown text, NULL and duplicates are dropped; the first position is kept');
select is((select count(*)::integer from public.tenants t where t.specialties is not null and t.specialties is distinct from private.clq18_specialty_keys(t.specialties)),
  0, 'every stored row is already in key form after the migration');

select * from finish();
rollback;

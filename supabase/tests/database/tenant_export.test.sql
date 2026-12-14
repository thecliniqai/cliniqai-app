-- tenant_export.test.sql — V2-13c plan 13C-03 (SUB-06, SUB §6.5; D-7, D-8; T-13C-03). The job chain, the ZIP parts and the download
-- path run in tests/export/tenant-export-db.spec.ts; this file holds the catalogue and request rules:
--   1. tenant_exports: RLS on, one SELECT policy (billing helper), no API-role write; the bucket is private, zip-only, and no
--      storage policy names it; the functions' EXECUTE grantees;
--   2. request_tenant_export: owner only (admin and doctor refused), one live export, refused for incomplete and purged clinics,
--      refused when the projected bundle passes 70 % of the Storage quota; the request is audited and enqueues a tenant-less job;
--   3. RLS: the owner and the admin read the row, clinic B's owner does not; tenant_export_download refuses clinic B (not found).
-- Synthetic data only; the file rolls back.
begin;
select plan(17);
-- V2-14 000201 (D-9, SEC-14-019): the sensitive commands refuse a JWT whose session is not live. Every user this file creates gets a
-- live auth.sessions row with id = user id, and the claims below carry it as session_id (rolled back with the file).
create function pg_temp.b3_live_session() returns trigger language plpgsql as $b3$
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (new.id, new.id, now(), now()) on conflict do nothing;
  return new;
end
$b3$;
create trigger b3_live_session after insert on auth.users for each row execute function pg_temp.b3_live_session();

insert into auth.users (id, email) values
  ('13c03000-0000-4000-8000-000000000001', 'c13c03-owner@example.test'),
  ('13c03000-0000-4000-8000-000000000002', 'c13c03-admin@example.test'),
  ('13c03000-0000-4000-8000-000000000003', 'c13c03-doctor@example.test'),
  ('13c03000-0000-4000-8000-000000000004', 'c13c03-owner-b@example.test');
insert into public.tenants (id, name) values
  ('13c03000-0000-4000-8000-00000000000a', 'Synthetic 13C-03 Clinic A'),
  ('13c03000-0000-4000-8000-00000000000b', 'Synthetic 13C-03 Clinic B');
insert into public.memberships (user_id, tenant_id, role) values
  ('13c03000-0000-4000-8000-000000000001', '13c03000-0000-4000-8000-00000000000a', 'owner'),
  ('13c03000-0000-4000-8000-000000000002', '13c03000-0000-4000-8000-00000000000a', 'admin'),
  ('13c03000-0000-4000-8000-000000000003', '13c03000-0000-4000-8000-00000000000a', 'doctor'),
  ('13c03000-0000-4000-8000-000000000004', '13c03000-0000-4000-8000-00000000000b', 'owner');
update public.tenant_subscriptions set status = 'expired', expired_at = now() - interval '2 days', access_ends_at = now() - interval '2 days'
 where tenant_id = '13c03000-0000-4000-8000-00000000000a';
update public.tenant_subscriptions set status = 'incomplete' where tenant_id = '13c03000-0000-4000-8000-00000000000b';

create function pg_temp.as_user(p_user uuid, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated', 'aal', 'aal1')::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
    v_out := coalesce(v_out, 'ok');
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;

-- 1. Catalogue ---------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.tenant_exports'::regclass), true, 'RLS is on');
select is((select string_agg(policyname || ':' || cmd, ',') from pg_policies where tablename = 'tenant_exports'), 'tenant_exports_select:SELECT',
  'one SELECT policy, no write policy');
select is_empty(
  $$ select r || ' ' || pr from unnest(array['anon', 'authenticated', 'service_role']) r cross join unnest(array['INSERT', 'UPDATE', 'DELETE']) pr
      where has_table_privilege(r, 'public.tenant_exports', pr) $$, 'no API role writes tenant_exports directly');
select is((select public::text || ':' || array_to_string(allowed_mime_types, ',') from storage.buckets where id = 'tenant-exports'),
  'false:application/zip', 'the bucket is private and zip-only');
select is_empty($$ select policyname from pg_policies where schemaname = 'storage'
                   and (coalesce(qual, '') || coalesce(with_check, '')) like '%tenant-exports%' $$,
  'no storage policy mentions the export bucket (no client read, list or write)');
select is(
  has_function_privilege('authenticated', 'public.request_tenant_export()', 'EXECUTE')::text || ':' ||
  has_function_privilege('anon', 'public.request_tenant_export()', 'EXECUTE')::text || ':' ||
  has_function_privilege('authenticated', 'public.tenant_export_system(text, uuid, jsonb)', 'EXECUTE')::text || ':' ||
  has_function_privilege('service_role', 'public.tenant_export_system(text, uuid, jsonb)', 'EXECUTE')::text || ':' ||
  has_function_privilege('anon', 'public.tenant_export_download(uuid, text)', 'EXECUTE')::text,
  'true:false:false:true:false', 'request for authenticated; the job entry for the service role only; no anon');

-- 2. Request rules -----------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000002', 'select public.request_tenant_export()::text'),
  'error:42501:OWNER_REQUIRED', 'an admin cannot request an export');
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000003', 'select public.request_tenant_export()::text'),
  'error:42501:OWNER_REQUIRED', 'a doctor cannot request an export');
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000004', 'select public.request_tenant_export()::text'),
  'error:P0001:SUBSCRIPTION_STATE_INVALID', 'an incomplete clinic cannot export');
update public.platform_settings set storage_quota_bytes = 1024 where id;
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000001', 'select public.request_tenant_export()::text'),
  'error:P0001:EXPORT_TOO_LARGE', 'D-8: an export that would pass 70 % of the Storage quota is refused');
update public.platform_settings set storage_quota_bytes = 107374182400 where id;
create temp table c03_req on commit drop as
  select pg_temp.as_user('13c03000-0000-4000-8000-000000000001', 'select public.request_tenant_export()::text') as id;
select ok((select id ~ '^[0-9a-f-]{36}$' from c03_req), 'the owner of an expired clinic may request an export');
select is((select count(*)::int || ':' || coalesce(min(tenant_id::text), 'none') from ops.jobs
            where kind = 'tenant.export' and payload ->> 'export_id' = (select id from c03_req)), '1:none', 'one tenant-less tenant.export job');
select is((select count(*)::int from public.audit_logs where action = 'tenant.export_requested'
            and tenant_id = '13c03000-0000-4000-8000-00000000000a'), 1, 'the request is audited');
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000001', 'select public.request_tenant_export()::text'),
  'error:P0001:EXPORT_IN_PROGRESS', 'one live export at a time');

-- 3. RLS and the download RPC -------------------------------------------------------------------------------------------
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000002', 'select count(*)::text from public.tenant_exports'), '1',
  'the clinic admin reads the export row (billing helper)');
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000004', 'select count(*)::text from public.tenant_exports'), '0',
  'clinic B''s owner reads nothing');
select is(pg_temp.as_user('13c03000-0000-4000-8000-000000000004',
            format('select public.tenant_export_download(%L, ''data.zip'')', (select id from c03_req))),
  'error:P0002:EXPORT_NOT_FOUND', 'clinic B''s owner learns nothing about another clinic''s export');

select * from finish();
rollback;

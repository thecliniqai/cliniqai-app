-- clq33_clinic_logo.test.sql — CLQ-33, migration 000213 (the clinic logo on prescriptions; the signature frozen at signing).
--
-- 1. Only clinic:manage (owner, admin) of the active, full clinic sets or clears the logo; a doctor, a receptionist, a nurse, anon
--    and a member of another clinic are refused; nobody writes tenants.logo_path / logo_sha256 directly.
-- 2. Storage: INSERT only by clinic:manage with a live session at `<own clinic>/logo-<uuid>.png|jpg`; no UPDATE, no DELETE; every
--    member of the clinic reads the clinic's logo objects, a member of another clinic reads none.
-- 3. set_clinic_logo checks the shape (own folder), the object (uploaded by the caller, size, MD5) and that it is not queued; it
--    records the path and SHA-256, queues the replaced objects, and audits; clear_clinic_logo clears, queues and audits.
-- 4. Purge counts and queues the clinic-logos bucket.
-- 5. The signature freeze trigger: an unsigned header carries no signature; signing freezes the doctor's active signature (image) or
--    the stamp; later updates and a later signature change leave a signed header's choice as it was.
-- Synthetic data only; the file rolls back.
begin;
select plan(46);

-- Fixtures ---------------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c3300000-0000-4000-8000-000000000101', 'c33-owner@example.test'),
  ('c3300000-0000-4000-8000-000000000102', 'c33-admin@example.test'),
  ('c3300000-0000-4000-8000-000000000103', 'c33-doctor@example.test'),
  ('c3300000-0000-4000-8000-000000000104', 'c33-reception@example.test'),
  ('c3300000-0000-4000-8000-000000000105', 'c33-nurse@example.test'),
  ('c3300000-0000-4000-8000-000000000106', 'c33-doctor-two@example.test'),
  ('c3300000-0000-4000-8000-000000000201', 'c33-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c3300000-0000-4000-8000-00000000000a', 'Synthetic CLQ-33 Clinic'),
  ('c3300000-0000-4000-8000-00000000000b', 'Synthetic CLQ-33 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner'),
  ('c3300000-0000-4000-8000-000000000102', 'c3300000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin'),
  ('c3300000-0000-4000-8000-000000000103', 'c3300000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Dr. Synthetic One'),
  ('c3300000-0000-4000-8000-000000000104', 'c3300000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Reception'),
  ('c3300000-0000-4000-8000-000000000105', 'c3300000-0000-4000-8000-00000000000a', 'nurse', 'active', 'Synthetic Nurse'),
  ('c3300000-0000-4000-8000-000000000106', 'c3300000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Dr. Synthetic Two'),
  ('c3300000-0000-4000-8000-000000000201', 'c3300000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select u.id, u.id, now(), now(), 'aal1' from auth.users u where u.id::text like 'c3300000-%';

-- Run p_sql as p_user in p_tenant (authenticated, live session); 'ok:<result>' or 'error:<sqlstate>:<message>'. p_user NULL runs as anon.
create function pg_temp.run(p_user uuid, p_sql text, p_tenant uuid default 'c3300000-0000-4000-8000-00000000000a') returns text language plpgsql as $f$
declare
  v_res text;
begin
  begin
    if p_user is null then
      perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
      execute 'set local role anon';
    else
      perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal1',
        'session_id', p_user,
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
      perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_tenant)::text, true);
      execute 'set local role authenticated';
    end if;
    execute p_sql into v_res;
    reset role;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    return 'ok:' || coalesce(v_res, '');
  exception when others then
    reset role;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    return 'error:' || sqlstate || ':' || sqlerrm;
  end;
end
$f$;

-- A logo object's bytes (synthetic; the database checks only size and MD5) and its upload as p_user with the Storage API's metadata.
create function pg_temp.bytes(p_n integer default 400) returns bytea language sql as $f$
  select '\x89504e470d0a1a0a'::bytea || decode(repeat('ab', p_n - 8), 'hex')
$f$;
create function pg_temp.put(p_user uuid, p_name text, p_bytes bytea default pg_temp.bytes(), p_tenant uuid default 'c3300000-0000-4000-8000-00000000000a') returns text language sql as $f$
  select pg_temp.run(p_user, format(
    $q$insert into storage.objects (bucket_id, name, owner_id, metadata) values ('clinic-logos', %L, %L, %L::jsonb) returning name$q$,
    p_name, p_user::text,
    jsonb_build_object('size', octet_length(p_bytes), 'eTag', '"' || md5(p_bytes) || '"')::text), p_tenant)
$f$;
create function pg_temp.set(p_user uuid, p_path text, p_bytes bytea default pg_temp.bytes()) returns text language sql as $f$
  select pg_temp.run(p_user, format($q$select public.set_clinic_logo(%L, %L, %L)::text$q$,
    p_path, encode(sha256(p_bytes), 'hex'), md5(p_bytes)))
$f$;

-- 1. Who may change the logo ----------------------------------------------------------------------------------------------------------
select is(pg_temp.put('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png'),
  'ok:c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png', 'the owner uploads a logo object into the clinic''s folder');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000103', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png'),
  'error:42501:CLINIC_MANAGE_ONLY', 'a doctor cannot set the logo');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000104', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png'),
  'error:42501:CLINIC_MANAGE_ONLY', 'a receptionist cannot set the logo');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000105', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png'),
  'error:42501:CLINIC_MANAGE_ONLY', 'a nurse cannot set the logo');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000103', $$select public.clear_clinic_logo()::text$$),
  'error:42501:CLINIC_MANAGE_ONLY', 'a doctor cannot remove the logo');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000104', $$select public.clear_clinic_logo()::text$$),
  'error:42501:CLINIC_MANAGE_ONLY', 'a receptionist cannot remove the logo');
select is(pg_temp.run(null, $$select public.clear_clinic_logo()::text$$),
  'error:42501:permission denied for function clear_clinic_logo', 'anon cannot remove a logo');
select is(pg_temp.run(null, $$select public.set_clinic_logo('a', 'b', 'c')::text$$),
  'error:42501:permission denied for function set_clinic_logo', 'anon cannot set a logo');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000201', format($$select public.set_clinic_logo(%L, %L, %L)::text$$,
    'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png', encode(sha256(pg_temp.bytes()), 'hex'), md5(pg_temp.bytes())),
    'c3300000-0000-4000-8000-00000000000b'),
  'error:P0001:INPUT_INVALID', 'clinic B''s owner cannot point their clinic at clinic A''s object (the clinic is the session''s)');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000101',
    $$update public.tenants set logo_path = null, logo_sha256 = null where id = 'c3300000-0000-4000-8000-00000000000a' returning id::text$$),
  'error:42501:permission denied for table tenants', 'the owner cannot write the logo columns directly (only through the audited command)');

-- 2. Storage policies ---------------------------------------------------------------------------------------------------------------
select is(pg_temp.put('c3300000-0000-4000-8000-000000000103', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0009.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'a doctor cannot upload a logo object');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000104', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0009.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'a receptionist cannot upload a logo object');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000b/logo-c3300000-0000-4000-8000-0000000a0009.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'clinic A''s owner cannot upload into clinic B''s folder');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo.svg'),
  'error:42501:new row violates row-level security policy for table "objects"', 'a name outside the logo shape (an SVG) is refused');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/../logo-c3300000-0000-4000-8000-0000000a0009.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'a path with extra segments is refused');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000104',
    $$select count(*)::text from storage.objects where bucket_id = 'clinic-logos' and name like 'c3300000-0000-4000-8000-00000000000a/%'$$),
  'ok:1', 'a receptionist of the clinic reads its logo object (every role prints prescriptions)');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000201',
    $$select count(*)::text from storage.objects where bucket_id = 'clinic-logos'$$, 'c3300000-0000-4000-8000-00000000000b'),
  'ok:0', 'another clinic''s owner reads none of clinic A''s logo objects');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000101',
    $$with u as (update storage.objects set metadata = '{}'::jsonb where bucket_id = 'clinic-logos' returning 1) select count(*)::text from u$$),
  'ok:0', 'no UPDATE: the owner cannot change a logo object in place');
select is((select count(*)::int from pg_policies where schemaname = 'storage' and tablename = 'objects'
              and cmd in ('UPDATE', 'DELETE', 'ALL') and coalesce(qual, '') || coalesce(with_check, '') like '%clinic-logos%'), 0,
  'no DELETE (or UPDATE) policy names the bucket: removal goes through the storage-delete queue');

-- 3. set / clear --------------------------------------------------------------------------------------------------------------------
select is(pg_temp.run('c3300000-0000-4000-8000-000000000101', format($$select public.set_clinic_logo(%L, %L, %L)::text$$,
    'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png', 'NOT-A-HASH', md5(pg_temp.bytes()))),
  'error:P0001:INPUT_INVALID', 'a malformed SHA-256 is refused');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.gif'),
  'error:P0001:INPUT_INVALID', 'a path outside the logo shape is refused');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0002.png'),
  'error:P0001:LOGO_OBJECT_INVALID', 'a path with no uploaded object is refused');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png', pg_temp.bytes(500)),
  'error:P0001:LOGO_OBJECT_INVALID', 'bytes other than the uploaded object''s (MD5 mismatch) are refused');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000102', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0003.png'),
  'ok:c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0003.png', 'the admin uploads a logo object');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0003.png'),
  'error:P0001:LOGO_OBJECT_INVALID', 'the owner cannot claim an object another member uploaded');
select is(pg_temp.put('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0004.png', pg_temp.bytes(262145)),
  'ok:c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0004.png', 'an oversized object row (the bucket limit is the Storage API''s) for the size check');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000101', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0004.png', pg_temp.bytes(262145)),
  'error:P0001:LOGO_OBJECT_INVALID', 'an object above 256 KB is refused');

select is(pg_temp.run('c3300000-0000-4000-8000-000000000101', format($$select (public.set_clinic_logo(%L, %L, %L) ->> 'replaced')$$,
    'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png', encode(sha256(pg_temp.bytes()), 'hex'), md5(pg_temp.bytes()))),
  'ok:false', 'the owner sets the logo (nothing replaced)');
select is((select logo_path || ' ' || logo_sha256 from public.tenants where id = 'c3300000-0000-4000-8000-00000000000a'),
  'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png ' || encode(sha256(pg_temp.bytes()), 'hex'),
  'the clinic records the path and the SHA-256');
select is((select count(*)::int from public.audit_logs where action = 'clinic.logo_set' and tenant_id = 'c3300000-0000-4000-8000-00000000000a'
             and actor_id = 'c3300000-0000-4000-8000-000000000101' and actor_role = 'owner'), 1, 'setting is audited (clinic.logo_set, actor and role)');
select set_eq($$select path from ops.storage_deletions where bucket = 'clinic-logos' and tenant_id = 'c3300000-0000-4000-8000-00000000000a'$$,
  array['c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0003.png',
        'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0004.png']::text[],
  'the folder''s other objects (uploaded, never set) are queued for deletion');
select is(pg_temp.set('c3300000-0000-4000-8000-000000000102', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0003.png'),
  'error:P0001:LOGO_OBJECT_INVALID', 'a queued object cannot be set');

select is(pg_temp.put('c3300000-0000-4000-8000-000000000102', 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0005.jpg', pg_temp.bytes(300)),
  'ok:c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0005.jpg', 'the admin uploads a replacement');
select is(pg_temp.run('c3300000-0000-4000-8000-000000000102', format($$select (public.set_clinic_logo(%L, %L, %L) ->> 'replaced')$$,
    'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0005.jpg', encode(sha256(pg_temp.bytes(300)), 'hex'), md5(pg_temp.bytes(300)))),
  'ok:true', 'the admin replaces the logo');
select ok(exists(select 1 from ops.storage_deletions where bucket = 'clinic-logos'
                   and path = 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0001.png'),
  'the replaced logo object is queued for deletion');

select is(pg_temp.run('c3300000-0000-4000-8000-000000000102', $$select public.clear_clinic_logo() ->> 'removed'$$), 'ok:true', 'the admin removes the logo');
select ok((select logo_path is null and logo_sha256 is null from public.tenants where id = 'c3300000-0000-4000-8000-00000000000a'),
  'the clinic has no logo');
select is((select count(*)::int from public.audit_logs where action = 'clinic.logo_removed' and tenant_id = 'c3300000-0000-4000-8000-00000000000a'), 1,
  'removing is audited (clinic.logo_removed)');
select ok(exists(select 1 from ops.storage_deletions where bucket = 'clinic-logos'
                   and path = 'c3300000-0000-4000-8000-00000000000a/logo-c3300000-0000-4000-8000-0000000a0005.jpg'),
  'the removed logo object is queued for deletion');

-- 4. Purge counts the bucket ----------------------------------------------------------------------------------------------------------
select is((select objects from private.tenant_storage('c3300000-0000-4000-8000-00000000000a')), 4,
  'the clinic''s storage total (deletion certificate, purge) includes its logo objects');

-- 5. The signature frozen at signing --------------------------------------------------------------------------------------------------
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-00000000000a', 'Synthetic Patient', '+919000000033', 'c3300000-0000-4000-8000-000000000101');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by) values
  ('c3300000-0000-4000-8000-000000001002', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103', 'walk_in', 'c3300000-0000-4000-8000-000000000101'),
  ('c3300000-0000-4000-8000-000000001003', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000106', 'walk_in', 'c3300000-0000-4000-8000-000000000101');
insert into public.doctor_signatures (id, tenant_id, user_id, version, storage_path, sha256, width, height, byte_size, source) values
  ('c3300000-0000-4000-8000-000000003001', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000000103', 1,
   'c3300000-0000-4000-8000-00000000000a/c3300000-0000-4000-8000-000000000103/sig_v1.png', repeat('a', 64), 300, 100, 400, 'upload');
-- An unsigned header that claims an image is cleared.
insert into public.prescriptions (id, tenant_id, visit_id, patient_id, doctor_id, signature_id, signature_mode) values
  ('c3300000-0000-4000-8000-000000001004', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001002',
   'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103', 'c3300000-0000-4000-8000-000000003001', 'image');
insert into public.prescriptions (id, tenant_id, visit_id, patient_id, doctor_id) values
  ('c3300000-0000-4000-8000-000000001005', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001003',
   'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000106');
select ok((select signature_id is null and signature_mode is null from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001004'),
  'an unsigned prescription carries no signature, whatever the writer sent');

-- Each doctor signs their own prescription (the trigger reads auth.uid() from the request claims).
select set_config('request.jwt.claims', json_build_object('sub', 'c3300000-0000-4000-8000-000000000103', 'role', 'authenticated')::text, true);
update public.prescriptions set signed_at = now() where id = 'c3300000-0000-4000-8000-000000001004';
select set_config('request.jwt.claims', json_build_object('sub', 'c3300000-0000-4000-8000-000000000106', 'role', 'authenticated')::text, true);
update public.prescriptions set signed_at = now() where id = 'c3300000-0000-4000-8000-000000001005';
select set_config('request.jwt.claims', '', true);
select is((select signature_mode || ':' || signature_id from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001004'),
  'image:c3300000-0000-4000-8000-000000003001', 'signing freezes the doctor''s active signature image');
select ok((select signature_mode = 'stamp' and signature_id is null from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001005'),
  'a doctor with no signature signs with the stamp');

-- The doctor retires the signature and saves a new one; a later write to the signed header changes nothing of its choice.
update public.doctor_signatures set retired_at = now() where id = 'c3300000-0000-4000-8000-000000003001';
insert into public.doctor_signatures (id, tenant_id, user_id, version, storage_path, sha256, width, height, byte_size, source) values
  ('c3300000-0000-4000-8000-000000003002', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000000103', 2,
   'c3300000-0000-4000-8000-00000000000a/c3300000-0000-4000-8000-000000000103/sig_v2.png', repeat('b', 64), 300, 100, 400, 'upload');
update public.prescriptions set updated_at = now(), signature_id = null, signature_mode = 'stamp' where id = 'c3300000-0000-4000-8000-000000001004';
select is((select signature_mode || ':' || signature_id from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001004'),
  'image:c3300000-0000-4000-8000-000000003001', 'a signed prescription keeps the signature it was signed with (later writes and a new signature change nothing)');

-- Review MEDIUM-1: the owner signing a doctor's prescription signs with the stamp, never the doctor's image; a system path (no session) too.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by) values
  ('c3300000-0000-4000-8000-000000001006', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103', 'walk_in', 'c3300000-0000-4000-8000-000000000101'),
  ('c3300000-0000-4000-8000-000000001007', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103', 'walk_in', 'c3300000-0000-4000-8000-000000000101');
insert into public.prescriptions (id, tenant_id, visit_id, patient_id, doctor_id) values
  ('c3300000-0000-4000-8000-000000001008', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001006',
   'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103'),
  ('c3300000-0000-4000-8000-000000001009', 'c3300000-0000-4000-8000-00000000000a', 'c3300000-0000-4000-8000-000000001007',
   'c3300000-0000-4000-8000-000000001001', 'c3300000-0000-4000-8000-000000000103');
select set_config('request.jwt.claims', json_build_object('sub', 'c3300000-0000-4000-8000-000000000101', 'role', 'authenticated')::text, true);
update public.prescriptions set signed_at = now() where id = 'c3300000-0000-4000-8000-000000001008';
select set_config('request.jwt.claims', '', true);
update public.prescriptions set signed_at = now() where id = 'c3300000-0000-4000-8000-000000001009';
select ok((select signature_mode = 'stamp' and signature_id is null from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001008'),
  'the owner signing the doctor''s prescription signs with the stamp, not the doctor''s image');
select ok((select signature_mode = 'stamp' and signature_id is null from public.prescriptions where id = 'c3300000-0000-4000-8000-000000001009'),
  'a signing with no session (system path) signs with the stamp');

select * from finish();
rollback;

-- clq32_doctor_signatures.test.sql — CLQ-32 PR 1, migration 000212 (doctor signature storage and capture).
--
-- 1. Doctor only (D6): stage / start capture / activate / remove / print setting refuse the owner, the admin and a nurse.
-- 2. RLS: another doctor, the owner and the admin read nothing of doctor A's signature, pending image, settings or tokens, and
--    cannot write them; the doctor reads their own.
-- 3. A pending image is never active: staging (desktop) or a phone upload only fills the pending slot; activation needs a live
--    session, a recent password (D3), the previewed SHA-256 and the write-once object.
-- 4. Storage is write-once: INSERT only by the doctor themself while pending, above the last activated version; no UPDATE or DELETE;
--    another member cannot write into the doctor's folder.
-- 5. Capture tokens: SHA-256 stored only, single use, 10-minute expiry, replaced by a newer token, 3 upload attempts, 5 per hour,
--    unknown or malformed tokens answer not_found, anon cannot read the table.
-- 6. Remove audits and retires; the retention executor counts finished tokens.
-- Synthetic data only; the file rolls back.
begin;
select plan(63);

-- Fixtures ---------------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c3200000-0000-4000-8000-000000000101', 'c32-owner@example.test'),
  ('c3200000-0000-4000-8000-000000000102', 'c32-admin@example.test'),
  ('c3200000-0000-4000-8000-000000000103', 'c32-doctor-a@example.test'),
  ('c3200000-0000-4000-8000-000000000104', 'c32-doctor-b@example.test'),
  ('c3200000-0000-4000-8000-000000000105', 'c32-nurse@example.test');
insert into public.tenants (id, name) values ('c3200000-0000-4000-8000-00000000000a', 'Synthetic CLQ-32 Clinic');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'c3200000-0000-4000-8000-00000000000a';
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('c3200000-0000-4000-8000-000000000101', 'c3200000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner'),
  ('c3200000-0000-4000-8000-000000000102', 'c3200000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin'),
  ('c3200000-0000-4000-8000-000000000103', 'c3200000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Dr. Asha Synthetic'),
  ('c3200000-0000-4000-8000-000000000104', 'c3200000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Synthetic Doctor B'),
  ('c3200000-0000-4000-8000-000000000105', 'c3200000-0000-4000-8000-00000000000a', 'nurse', 'active', 'Synthetic Nurse');
-- A live session per user (id = user id).
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select u.id, u.id, now(), now(), 'aal1' from auth.users u where u.id::text like 'c3200000-%';

-- Run p_sql as p_user (authenticated; the claims carry the live session and a password proof p_age seconds old); 'ok:<result>' or
-- 'error:<sqlstate>:<message>'. p_user NULL runs as anon.
create function pg_temp.run(p_user uuid, p_sql text, p_age integer default 0) returns text language plpgsql as $f$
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
        'amr', json_build_array(json_build_object('method', 'password',
                                                  'timestamp', floor(extract(epoch from now()))::bigint - p_age)))::text, true);
      perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c3200000-0000-4000-8000-00000000000a')::text, true);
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

-- A minimal PNG the server accepts (signature, IHDR w x h, padding, IEND), base64 without line breaks.
create function pg_temp.png(p_w integer, p_h integer, p_pad integer default 30) returns text language sql as $f$
  select replace(encode(
    '\x89504e470d0a1a0a0000000d49484452'::bytea
    || int4send(p_w) || int4send(p_h) || '\x0806000000'::bytea || '\x00000000'::bytea
    || decode(repeat('00', p_pad), 'hex')
    || '\x0000000049454e44ae426082'::bytea, 'base64'), E'\n', '')
$f$;
create function pg_temp.sha(p_b64 text) returns text language sql as $f$
  select encode(sha256(decode(p_b64, 'base64')), 'hex')
$f$;

-- Storage object insert as p_user: 'ok:' or the error.
create function pg_temp.put(p_user uuid, p_name text, p_size integer default 75) returns text language sql as $f$
  select pg_temp.run(p_user, format(
    $q$insert into storage.objects (bucket_id, name, owner_id, metadata) values ('doctor-signatures', %L, %L, jsonb_build_object('size', %s)) returning name$q$,
    p_name, p_user::text, p_size))
$f$;

-- 1. Doctor only (D6) -------------------------------------------------------------------------------------------------------------------
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(300, 100))),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the owner cannot stage a signature (D6)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000102', format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(300, 100))),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the admin cannot stage a signature (D6)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000105', $$select public.start_signature_capture()::text$$),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'a nurse cannot start a phone capture');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', $$select public.start_signature_capture()::text$$),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the owner cannot start a phone capture for anyone');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000102', $$select public.set_doctor_signature_print(true)::text$$),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the admin has no print setting to change');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', $$select public.activate_doctor_signature('x', 'y')::text$$),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the owner cannot activate a signature');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', $$select public.remove_doctor_signature()::text$$),
  'error:42501:SIGNATURE_DOCTOR_ONLY', 'the owner cannot remove a signature');
select is(pg_temp.run(null, format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(300, 100))),
  'error:42501:permission denied for function stage_doctor_signature', 'anon cannot stage');

-- 2. Staging validates the PNG ---------------------------------------------------------------------------------------------------------
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(601, 100))),
  'error:P0001:SIGNATURE_PNG_INVALID', 'wider than 600 px is refused');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(300, 201))),
  'error:P0001:SIGNATURE_PNG_INVALID', 'taller than 200 px is refused');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'upload')::text$$, pg_temp.png(300, 100, 153600))),
  'error:P0001:SIGNATURE_PNG_INVALID', 'larger than 150 KB is refused');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'upload')::text$$,
    replace(encode('\xffd8ffe000104a464946'::bytea || decode(repeat('00', 80), 'hex'), 'base64'), E'\n', ''))),
  'error:P0001:SIGNATURE_PNG_INVALID', 'a JPEG is refused (magic bytes, not the name or type)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'phone')::text$$, pg_temp.png(300, 100))),
  'error:P0001:INPUT_INVALID', 'the desktop cannot claim the phone source');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select (public.stage_doctor_signature(%L, 'upload') ->> 'sha256')$$, pg_temp.png(300, 100))),
  'ok:' || pg_temp.sha(pg_temp.png(300, 100)), 'doctor A stages a valid PNG: the server''s SHA-256 is returned');

-- 3. A pending image is never active; RLS on the pending slot -------------------------------------------------------------------------
select is((select count(*)::int from public.doctor_signatures where user_id = 'c3200000-0000-4000-8000-000000000103'), 0,
  'staging creates no signature row (pending is never active)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select count(*)::text from public.doctor_signature_pending$$), 'ok:1',
  'doctor A reads their own pending image');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000104', $$select count(*)::text from public.doctor_signature_pending$$), 'ok:0',
  'doctor B reads no pending image of doctor A');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', $$select count(*)::text from public.doctor_signature_pending$$), 'ok:0',
  'the owner reads no pending image');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000102', $$select count(*)::text from public.doctor_signature_pending$$), 'ok:0',
  'the admin reads no pending image');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000104',
    $$with d as (delete from public.doctor_signature_pending where user_id = 'c3200000-0000-4000-8000-000000000103' returning 1) select count(*)::text from d$$),
  'ok:0', 'doctor B cannot discard doctor A''s pending image');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103',
    $$insert into public.doctor_signature_pending (tenant_id, user_id, png, sha256, width, height, source)
      values ('c3200000-0000-4000-8000-00000000000a', 'c3200000-0000-4000-8000-000000000103', decode(repeat('00', 70), 'hex'), repeat('a', 64), 1, 1, 'upload') returning 'x'$$),
  'error:42501:permission denied for table doctor_signature_pending', 'nobody writes the pending slot directly (unvalidated bytes)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103',
    $$insert into public.doctor_signatures (tenant_id, user_id, version, storage_path, sha256, width, height, byte_size, source)
      values ('c3200000-0000-4000-8000-00000000000a', 'c3200000-0000-4000-8000-000000000103', 1,
              'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png', repeat('a', 64), 1, 1, 100, 'upload') returning 'x'$$),
  'error:42501:permission denied for table doctor_signatures', 'the doctor cannot insert an active signature directly');

-- 4. Storage write-once --------------------------------------------------------------------------------------------------------------
select is(pg_temp.put('c3200000-0000-4000-8000-000000000104', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'doctor B cannot write into doctor A''s folder');
select is(pg_temp.put('c3200000-0000-4000-8000-000000000101', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'the owner cannot write into doctor A''s folder');
select is(pg_temp.put('c3200000-0000-4000-8000-000000000104', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000104/sig_v1.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'doctor B cannot upload without a pending image of their own');
select is(pg_temp.put('c3200000-0000-4000-8000-000000000103', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/other.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'only sig_v<n>.png names are accepted');
select is(pg_temp.put('c3200000-0000-4000-8000-000000000103', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png'),
  'ok:c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png', 'doctor A uploads v1 while pending');

-- 5. Activation ------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.activate_doctor_signature(%L, %L)::text$$,
    'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png', pg_temp.sha(pg_temp.png(300, 100))), 3600),
  'error:P0001:RECENT_AUTH_REQUIRED', 'activation without a recent password is refused (D3)');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.activate_doctor_signature(%L, %L)::text$$,
    'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png', repeat('0', 64))),
  'error:P0001:SIGNATURE_PENDING_CHANGED', 'activation of an image other than the previewed one is refused');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.activate_doctor_signature(%L, %L)::text$$,
    'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v2.png', pg_temp.sha(pg_temp.png(300, 100)))),
  'error:P0001:SIGNATURE_OBJECT_INVALID', 'activation needs the uploaded object');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select (public.activate_doctor_signature(%L, %L) ->> 'version')$$,
    'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png', pg_temp.sha(pg_temp.png(300, 100)))),
  'ok:1', 'doctor A activates v1 with a recent password');
select is((select count(*)::int from public.doctor_signatures where user_id = 'c3200000-0000-4000-8000-000000000103' and retired_at is null), 1,
  'one active signature');
select is((select count(*)::int from public.doctor_signature_pending where user_id = 'c3200000-0000-4000-8000-000000000103'), 0,
  'the pending slot is cleared');
select is((select count(*)::int from public.audit_logs where action = 'doctor_signature.activated' and actor_id = 'c3200000-0000-4000-8000-000000000103'), 1,
  'activation is audited');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000104', $$select count(*)::text from public.doctor_signatures$$), 'ok:0',
  'doctor B reads no signature of doctor A');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000101', $$select count(*)::text from public.doctor_signatures$$), 'ok:0',
  'the owner reads no signature');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000102', $$select count(*)::text from storage.objects where bucket_id = 'doctor-signatures'$$), 'ok:0',
  'the admin reads no signature object');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select count(*)::text from storage.objects where bucket_id = 'doctor-signatures'$$), 'ok:1',
  'doctor A reads their own object');
select throws_ok($$update public.doctor_signatures set storage_path = storage_path where user_id = 'c3200000-0000-4000-8000-000000000103'$$,
  '42501', 'SIGNATURE_IMMUTABLE', 'an activated signature row cannot be rewritten (only retired)');

-- Write-once after activation: no rewrite of v1, no UPDATE or DELETE.
select alike(pg_temp.run('c3200000-0000-4000-8000-000000000103', format($$select public.stage_doctor_signature(%L, 'draw')::text$$, pg_temp.png(400, 120))),
  'ok:%', 'doctor A stages a new image');
select is(pg_temp.put('c3200000-0000-4000-8000-000000000103', 'c3200000-0000-4000-8000-00000000000a/c3200000-0000-4000-8000-000000000103/sig_v1.png'),
  'error:42501:new row violates row-level security policy for table "objects"', 'an activated version is never written again');
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103',
    $$with u as (update storage.objects set metadata = '{}'::jsonb where bucket_id = 'doctor-signatures' returning 1) select count(*)::text from u$$),
  'ok:0', 'no UPDATE of a signature object');
-- As the Storage API deletes (storage.allow_delete_query), RLS has no DELETE policy for the bucket: nothing is removed.
select set_config('storage.allow_delete_query', 'true', true);
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103',
    $$with d as (delete from storage.objects where bucket_id = 'doctor-signatures' returning 1) select count(*)::text from d$$),
  'ok:0', 'no DELETE of a signature object');
select set_config('storage.allow_delete_query', 'false', true);

-- 6. Capture tokens --------------------------------------------------------------------------------------------------------------------
create temp table c32_tok(n int primary key, token text) on commit drop;
grant all on c32_tok to authenticated, anon;
insert into c32_tok
select 1, (pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$));
update c32_tok set token = substr(token, 4) where n = 1;
select ok((select token ~ '^[0-9a-f]{64}$' from c32_tok where n = 1), 'a capture token is 256 random bits (64 hex)');
select is((select count(*)::int from public.doctor_signature_captures c join c32_tok t on c.token_hash = public.share_token_hash(t.token)),
  1, 'only the SHA-256 of the token is stored');
select is((select count(*)::int from public.doctor_signature_captures c, c32_tok t where c.token_hash = t.token), 0, 'the raw token is not stored');
select is(pg_temp.run(null, format($$select public.signature_capture_info(%L)::text$$, (select token from c32_tok where n = 1))),
  'ok:' || jsonb_build_object('status', 'ok', 'first_name', 'Asha',
    'expires_at', (select expires_at from public.doctor_signature_captures where user_id = 'c3200000-0000-4000-8000-000000000103' and used_at is null and revoked_at is null))::text,
  'the phone page sees only the status, the first name and the expiry');
select is(pg_temp.run(null, format($$select public.submit_signature_capture(%L, 'not-base64!')::text$$, (select token from c32_tok where n = 1))),
  'ok:{"status": "invalid", "attempts_left": 2}', 'an invalid upload counts an attempt');
select is(pg_temp.run(null, format($$select public.submit_signature_capture(%L, %L)::text$$, (select token from c32_tok where n = 1), pg_temp.png(500, 150))),
  'ok:{"status": "ok"}', 'a valid phone upload is accepted');
select is((select source || ':' || width from public.doctor_signature_pending where user_id = 'c3200000-0000-4000-8000-000000000103'), 'phone:500',
  'the phone upload lands in doctor A''s pending slot');
select is((select version from public.doctor_signatures where user_id = 'c3200000-0000-4000-8000-000000000103' and retired_at is null), 1,
  'the phone upload does not change the active signature (desktop confirmation needed, D4)');
select is(pg_temp.run(null, format($$select public.submit_signature_capture(%L, %L)::text$$, (select token from c32_tok where n = 1), pg_temp.png(500, 150))),
  'ok:{"status": "used"}', 'the token is single use');
select is(pg_temp.run(null, $$select public.signature_capture_info(repeat('ab', 32))::text$$), 'ok:{"status": "not_found"}', 'an unknown token: not_found');
select is(pg_temp.run(null, $$select public.submit_signature_capture('x'' or 1=1', 'AAAA')::text$$), 'ok:{"status": "not_found"}', 'a malformed token: not_found');
select is(pg_temp.run(null, $$select count(*)::text from public.doctor_signature_captures$$),
  'error:42501:permission denied for table doctor_signature_captures', 'anon cannot read the token table');

-- Expiry, replacement and the hourly limit.
delete from public.doctor_signature_captures where user_id = 'c3200000-0000-4000-8000-000000000103';
insert into c32_tok select 2, substr(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$), 4);
insert into c32_tok select 3, substr(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$), 4);
select is(pg_temp.run(null, format($$select public.signature_capture_info(%L) ->> 'status'$$, (select token from c32_tok where n = 2))),
  'ok:expired', 'a newer code replaces the earlier open one');
update public.doctor_signature_captures set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
 where token_hash = public.share_token_hash((select token from c32_tok where n = 3));
select is(pg_temp.run(null, format($$select public.submit_signature_capture(%L, %L) ->> 'status'$$, (select token from c32_tok where n = 3), pg_temp.png(300, 100))),
  'ok:expired', 'an expired token is refused');
insert into c32_tok select 4, substr(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$), 4);
select is(
  (select string_agg(pg_temp.run(null, format($$select public.submit_signature_capture(%L, 'AAAA') ->> 'status'$$, (select token from c32_tok where n = 4))), ',')
     from generate_series(1, 4)),
  'ok:invalid,ok:invalid,ok:invalid,ok:used', 'three upload attempts per token, then refused');
insert into c32_tok select 5, substr(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$), 4);
insert into c32_tok select 6, substr(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$), 4);
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.start_signature_capture() ->> 'token'$$),
  'error:P0001:SIGNATURE_RATE_LIMITED', 'the sixth code in an hour is refused (5 per doctor per hour)');

-- 7. Remove and retention ------------------------------------------------------------------------------------------------------------
select is(pg_temp.run('c3200000-0000-4000-8000-000000000103', $$select public.remove_doctor_signature()::text$$),
  'ok:{"removed": true, "version": 1}', 'doctor A removes their signature');
select is((select count(*)::int from public.doctor_signatures where user_id = 'c3200000-0000-4000-8000-000000000103' and retired_at is null), 0,
  'no active signature after Remove (the retired row is kept for signed prescriptions)');
select is((select count(*)::int from public.audit_logs where action = 'doctor_signature.removed' and actor_id = 'c3200000-0000-4000-8000-000000000103'), 1,
  'Remove is audited');
update public.doctor_signature_captures set created_at = now() - interval '2 days', expires_at = now() - interval '2 days' + interval '10 minutes'
 where user_id = 'c3200000-0000-4000-8000-000000000103';
select is((private.ret_doctor_signature_captures_1d('dry_run', now(), 1000) ->> 'rows')::int >= 5, true,
  'the retention sweep finds the finished tokens');

select * from finish();
rollback;

-- api_v1.test.sql — V2-12A 12A-05 (migration 000163): the voice-bot API v1 without the service role.
--   1. grants: the six api_v1_* RPCs are EXECUTE anon only; the principal and its helpers have no API grant; anon reads no clinical row;
--   2. keys: the creator, the principal membership, the D-11 scope list and its permission mapping, expiry bounds, immutability;
--   3. the principal: bad / unknown / expired / revoked key, removed / suspended / demoted creator (removal revokes), locked clinic,
--      clinic switch off, scope matrix, rate limit, usage counted;
--   4. slots (08 R-9: a NULL schedule is no slots), list, book (idempotent replay, mismatch, SLOT_TAKEN, another clinic's patient,
--      new patient fields), reschedule (ROW_CHANGED, another clinic's visit, A -> B -> A -> B emits three events), cancel, lookup DTO;
--   4b. reminders (12A-04) across an API reschedule / cancel: the old reminder is cancelled at claim (VISIT_CHANGED), the new time
--      gets its own window on the next scan; the booking message is the staff-initiated appointment_booked (12A-03);
--   5. audit rows of API writes carry actor_type api_key and the key id; no PHI in their metadata;
--   6. webhooks: signing_secret is not readable by a member; rotation returns a new secret once, keeps the old one 24 h; the clinic switch.
-- Every API call runs as anon (the role the route's client has). The file rolls back. Synthetic data only.
begin;
select plan(81);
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
  ('c1630000-0000-4000-8000-000000000101', 'c163-owner-a@example.test'),
  ('c1630000-0000-4000-8000-000000000102', 'c163-doctor-a@example.test'),
  ('c1630000-0000-4000-8000-000000000103', 'c163-admin-a@example.test'),
  ('c1630000-0000-4000-8000-000000000104', 'c163-receptionist-a@example.test'),
  ('c1630000-0000-4000-8000-000000000105', 'c163-doctor2-a@example.test'),
  ('c1630000-0000-4000-8000-000000000201', 'c163-owner-b@example.test'),
  ('c1630000-0000-4000-8000-000000000301', 'c163-owner-c@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1630000-0000-4000-8000-00000000000a', 'Synthetic 000163 Clinic A', 'Asia/Kolkata'),
  ('c1630000-0000-4000-8000-00000000000b', 'Synthetic 000163 Clinic B', 'Asia/Kolkata'),
  ('c1630000-0000-4000-8000-00000000000c', 'Synthetic 000163 Clinic C', 'Asia/Kolkata');
-- A and B full (trialing); C stays incomplete (onboarding: not full).
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1630000-0000-4000-8000-00000000000a', 'c1630000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name, availability_schedule) values
  ('c1630000-0000-4000-8000-000000000101', 'c1630000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A', null),
  ('c1630000-0000-4000-8000-000000000102', 'c1630000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A',
   (select jsonb_object_agg(d, jsonb_build_object('enabled', true, 'shifts', jsonb_build_array(jsonb_build_object('start', '09:00', 'end', '17:00'))))
      from unnest(array['monday','tuesday','wednesday','thursday','friday','saturday','sunday']) d)),
  ('c1630000-0000-4000-8000-000000000103', 'c1630000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A', null),
  ('c1630000-0000-4000-8000-000000000104', 'c1630000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A', null),
  ('c1630000-0000-4000-8000-000000000105', 'c1630000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Two A', null),
  ('c1630000-0000-4000-8000-000000000201', 'c1630000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B', null),
  ('c1630000-0000-4000-8000-000000000301', 'c1630000-0000-4000-8000-00000000000c', 'owner', 'Synthetic Owner C', null);
insert into public.patients (id, tenant_id, full_name, phone, date_of_birth, created_by) values
  ('c1630000-0000-4000-8000-000000001001', 'c1630000-0000-4000-8000-00000000000a', 'Synthetic Asha Verma', '+919000016301', '1990-04-02', 'c1630000-0000-4000-8000-000000000101'),
  ('c1630000-0000-4000-8000-000000001002', 'c1630000-0000-4000-8000-00000000000b', 'Synthetic Bina Rao', '+919000016301', null, 'c1630000-0000-4000-8000-000000000201');
-- The doctor of clinic B (for the other-clinic doctor case) is its owner.
-- 12A-06a (M-1): the platform switch is off by default; this file runs with API v1 on.
update public.platform_settings set api_v1_enabled = true where id;
insert into public.tenant_api_settings (tenant_id, api_enabled) values
  ('c1630000-0000-4000-8000-00000000000a', true), ('c1630000-0000-4000-8000-00000000000c', true);

create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  -- V2-11 11-07: a password proven now (the D-11 commands check recent authentication in the database).
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1630000-0000-4000-8000-000000000' || p_user)::uuid, 'session_id', ('c1630000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated', 'aal', 'aal1',
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1630000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
  begin
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end $f$;
-- An API call as the route makes it: the anon role, no session.
create function pg_temp.api(p_sql text) returns jsonb language plpgsql as $f$
declare v_out jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  execute p_sql into v_out;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
exception when others then
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return jsonb_build_object('error', sqlstate || ':' || sqlerrm);
end $f$;
create function pg_temp.h(p text) returns text language sql as $f$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $f$;
-- 12A-06a (H-1): the stored key_hash is the digest of the hex the request presents.
create function pg_temp.s(p text) returns text language sql as $f$ select pg_temp.h(pg_temp.h(p)) $f$;
create function pg_temp.code(p jsonb) returns text language sql as $f$ select coalesce(p ->> 'code', case when (p ->> 'ok')::boolean then 'ok' end, p ->> 'error') $f$;
-- A slot at hh:mm clinic time, 7 days ahead.
create function pg_temp.at(p_hm text, p_days int default 7) returns timestamptz language sql as $f$
  select ((current_date + p_days) + p_hm::time) at time zone 'Asia/Kolkata' $f$;
grant execute on function pg_temp.h(text), pg_temp.s(text), pg_temp.code(jsonb), pg_temp.at(text, int) to anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 1. Grants
select ok(
  (select bool_and(has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
                   and not has_function_privilege('service_role', p.oid, 'EXECUTE'))
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'api\_v1\_%' and p.proname <> 'api_v1_set_enabled')
  and (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'api\_v1\_%' and p.proname <> 'api_v1_set_enabled') = 6,
  'the six api_v1_* RPCs are EXECUTE anon only (not authenticated, not service_role)');
select ok(
  not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'private' and (p.proname like 'api\_%')
                 and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
                      or has_function_privilege('service_role', p.oid, 'EXECUTE'))),
  'private.api_principal and the other private api_* helpers have no API grant');
select ok(
  (select bool_and(coalesce(pg_temp.api(format('select jsonb_build_object(''n'', count(*)) from public.%I', t)) ->> 'n', 'denied') in ('0', 'denied'))
     from unnest(array['patients','visits','prescriptions','consultations','api_keys','webhook_subscriptions','audit_logs']) t),
  'anon reads no row of a clinical table, the keys or the webhooks');
select is(
  (select array_agg(c order by c) from (select column_name::text c from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'webhook_subscriptions' and grantee = 'authenticated' and privilege_type = 'SELECT') x),
  array['created_at','created_by','endpoint_url','event_types','id','is_active','previous_secret_expires_at','secret_last4','tenant_id','updated_at'],
  'authenticated may SELECT every webhook column but the two secrets');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 2. Keys: created through public.api_key_create as the member (V2-11 11-07: the definer command, the scope guard still applies; no INSERT grant).
select is(
  pg_temp.as_user('101', $$select public.api_key_create('c1630000-0000-4000-8000-00000000000a', 'Voice bot', array['slots:read','appointments:read','appointments:write','patients:lookup'],
      'clq_live_aaaaaaa', pg_temp.s('voice-a'), 'aaaa') ->> 'last4'$$),
  'aaaa', 'the owner creates a voice-bot key');
select ok(
  (select k.principal_membership_id = m.id and k.expires_at between now() + interval '364 days' and now() + interval '366 days'
     from public.api_keys k join public.memberships m on m.user_id = k.created_by and m.tenant_id = k.tenant_id
    where k.key_hash = pg_temp.s('voice-a')),
  'the principal is the creating membership and the key expires in 365 days by default');
select is(
  pg_temp.as_user('103', $$select public.api_key_create('c1630000-0000-4000-8000-00000000000a', 'Hooks', array['webhooks:manage'], 'clq_live_bbbbbbb', pg_temp.s('hooks-a'), 'bbbb') ->> 'last4'$$),
  'bbbb', 'an admin creates a webhooks:manage key');
select is(
  (select (k.principal_membership_id = m.id)::text from public.api_keys k join public.memberships m on m.user_id = 'c1630000-0000-4000-8000-000000000103' and m.tenant_id = k.tenant_id
    where k.key_hash = pg_temp.s('hooks-a')),
  'true', 'the principal is the creator''s own membership');
select matches(
  pg_temp.as_user('101', $$select public.api_key_create('c1630000-0000-4000-8000-00000000000a', 'Mixed', array['slots:read','webhooks:manage'], 'clq_live_ccccccc', pg_temp.s('mixed'), 'cccc')::text$$),
  '^error:23514:', 'an appointments key cannot also hold webhooks:manage');
select matches(
  pg_temp.as_user('101', $$select public.api_key_create('c1630000-0000-4000-8000-00000000000a', 'Old', array['exports:create'], 'clq_live_ddddddd', pg_temp.s('old'), 'dddd')::text$$),
  '^error:(42501:API_KEY_SCOPE_FORBIDDEN|23514:)', 'a scope outside the D-11 list is refused (exports:create is gone)');
select matches(
  pg_temp.as_user('101', $$insert into public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4, expires_at)
      values ('c1630000-0000-4000-8000-00000000000a', 'Long', 'clq_live_eeeeeee', pg_temp.s('long'), 'c1630000-0000-4000-8000-000000000101',
              array['slots:read'], 'eeee', now() + interval '800 days') returning 'ok'$$),
  '^error:42501:', 'V2-11 11-07: a member has no INSERT on api_keys (the definer command is the only path; expiry is never caller input)');
select is(
  pg_temp.as_user('101', $$select public.api_key_create('c1630000-0000-4000-8000-00000000000a', 'None', array[]::text[], 'clq_live_fffffff', pg_temp.s('none'), 'ffff')::text$$),
  'error:P0001:INPUT_INVALID', 'a new key needs at least one scope');
select matches(
  pg_temp.as_user('101', $$update public.api_keys set scopes = array['slots:read'] where key_hash = pg_temp.s('voice-a') returning 'ok'$$),
  '^error:42501:', 'the scopes of a key never change (no column grant, and the guard)');

-- Fixture keys, written directly (the system path): slots-only, expired, revoked, a pre-12A key without scopes, the receptionist-demoted
-- admin's key, the clinic C owner's key, the clinic B owner's key (B's switch is off).
insert into public.api_keys (id, tenant_id, name, key_prefix, key_hash, created_by, scopes, last4, principal_membership_id, created_at, expires_at, revoked_at)
select k.id::uuid, k.t::uuid, k.name, 'clq_live_' || substr(md5(k.name), 1, 7), pg_temp.s(k.name), k.u::uuid, k.s, '0000',
       (select m.id from public.memberships m where m.user_id = k.u::uuid and m.tenant_id = k.t::uuid), k.c, k.e, k.r
  from (values
    ('c1630000-0000-4000-8000-000000005001', 'c1630000-0000-4000-8000-00000000000a', 'slots-only', 'c1630000-0000-4000-8000-000000000101', array['slots:read'], now() - interval '1 day', now() + interval '30 days', null::timestamptz),
    ('c1630000-0000-4000-8000-000000005002', 'c1630000-0000-4000-8000-00000000000a', 'expired', 'c1630000-0000-4000-8000-000000000101', array['slots:read'], now() - interval '400 days', now() - interval '35 days', null),
    ('c1630000-0000-4000-8000-000000005003', 'c1630000-0000-4000-8000-00000000000a', 'revoked', 'c1630000-0000-4000-8000-000000000101', array['slots:read'], now() - interval '1 day', now() + interval '30 days', now()),
    ('c1630000-0000-4000-8000-000000005004', 'c1630000-0000-4000-8000-00000000000a', 'pre-12a', 'c1630000-0000-4000-8000-000000000101', array[]::text[], now() - interval '1 day', now() + interval '30 days', null),
    ('c1630000-0000-4000-8000-000000005005', 'c1630000-0000-4000-8000-00000000000a', 'admin-slots', 'c1630000-0000-4000-8000-000000000103', array['slots:read'], now() - interval '1 day', now() + interval '30 days', null),
    ('c1630000-0000-4000-8000-000000005006', 'c1630000-0000-4000-8000-00000000000c', 'clinic-c', 'c1630000-0000-4000-8000-000000000301', array['slots:read'], now() - interval '1 day', now() + interval '30 days', null),
    ('c1630000-0000-4000-8000-000000005007', 'c1630000-0000-4000-8000-00000000000b', 'clinic-b', 'c1630000-0000-4000-8000-000000000201', array['slots:read','appointments:read','appointments:write','patients:lookup'], now() - interval '1 day', now() + interval '30 days', null),
    ('c1630000-0000-4000-8000-000000005008', 'c1630000-0000-4000-8000-00000000000a', 'doctor2-key', 'c1630000-0000-4000-8000-000000000103', array['slots:read'], now() - interval '1 day', now() + interval '30 days', null)
  ) k(id, t, name, u, s, c, e, r);

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 3. The principal (probed through api_v1_slots)
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots('not-a-hash', null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'a malformed key hash: INVALID_KEY');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('unknown'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'an unknown key: INVALID_KEY');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('expired'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'an expired key: INVALID_KEY');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('revoked'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'a revoked key: INVALID_KEY');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('pre-12a'), null, current_date + 7, current_date + 7)$$)), 'SCOPE_DENIED', 'a pre-12A key (no scopes) is refused');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('clinic-c'), null, current_date + 7, current_date + 7)$$)), 'CLINIC_LOCKED', 'a clinic without full access: CLINIC_LOCKED');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('clinic-b'), null, current_date + 7, current_date + 7)$$)), 'CLINIC_LOCKED', 'a clinic whose API switch is off: CLINIC_LOCKED');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('admin-slots'), null, current_date + 7, current_date + 7)$$)), 'ok', 'the admin''s key works while the admin is a manager');
update public.memberships set role = 'receptionist' where user_id = 'c1630000-0000-4000-8000-000000000103';
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('admin-slots'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'a creator demoted to receptionist: INVALID_KEY');
update public.memberships set role = 'admin', status = 'suspended' where user_id = 'c1630000-0000-4000-8000-000000000103';
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('admin-slots'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'a suspended creator: INVALID_KEY');
update public.memberships set status = 'removed', removed_at = now() where user_id = 'c1630000-0000-4000-8000-000000000103';
select is((select count(*)::int from public.api_keys where created_by = 'c1630000-0000-4000-8000-000000000103' and revoked_at is null), 0,
  'removing the creator''s membership revokes every key it created');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('admin-slots'), null, current_date + 7, current_date + 7)$$)), 'INVALID_KEY', 'a removed creator: INVALID_KEY');

-- Scope matrix of the slots-only key.
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('slots-only'), null, current_date + 7, current_date + 7)$$)), 'ok', 'slots-only key: slots allowed');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_appointments_list(pg_temp.h('slots-only'), current_date, current_date + 7)$$)), 'SCOPE_DENIED', 'slots-only key: list refused');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_patient_lookup(pg_temp.h('slots-only'), '9000016301')$$)), 'SCOPE_DENIED', 'slots-only key: lookup refused');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('slots-only'), 'k-1', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('10:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$)),
  'SCOPE_DENIED', 'slots-only key: book refused');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_cancel(pg_temp.h('slots-only'), 'k-1', 'c1630000-0000-4000-8000-000000001001', 0)$$)),
  'SCOPE_DENIED', 'slots-only key: cancel refused');

-- Rate limit: the key's bucket full for this window.
insert into private.rate_limit_buckets (bucket, key_hash, window_start, count)
values ('api.key', private.rate_limit_key_hash('api.key', 'c1630000-0000-4000-8000-000000005001'),
        to_timestamp(floor(extract(epoch from now()) / 60) * 60), 120)
on conflict (bucket, key_hash, window_start) do update set count = 120;
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('slots-only'), null, current_date + 7, current_date + 7)$$)), 'RATE_LIMITED', 'a key over 120 a minute: RATE_LIMITED');
select ok((select request_count = 6 and error_count = 5 from public.api_key_usage_daily where api_key_id = 'c1630000-0000-4000-8000-000000005001'),
  'every authenticated request of the key is counted, refusals as errors (one atomic upsert per request)');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 4. Slots
select ok(
  (select jsonb_array_length(r -> 'data' -> 'slots') > 0
          and not exists (select 1 from jsonb_array_elements(r -> 'data' -> 'slots') s where s ->> 'doctor_id' <> 'c1630000-0000-4000-8000-000000000102')
     from pg_temp.api($$select public.api_v1_slots(pg_temp.h('voice-a'), null, current_date + 7, current_date + 8)$$) r),
  '08 R-9: only the doctor with a stored schedule has slots (the NULL-schedule doctor and owner have none)');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('voice-a'), null, current_date, current_date + 14)$$)), 'VALIDATION_FAILED', 'more than 14 days: VALIDATION_FAILED');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('voice-a'), 'c1630000-0000-4000-8000-000000000201', current_date + 7, current_date + 7)$$)), 'NOT_FOUND', 'another clinic''s doctor: NOT_FOUND');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 5. Book
create temp table booked as
select pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-1', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('10:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$) r;
grant select on booked to anon, authenticated;
select is((select r -> 'data' ->> 'status' from booked), 'booked', 'the voice-bot key books an existing patient into a free slot');
select ok((select v.created_by = 'c1630000-0000-4000-8000-000000000101' and v.origin_type = 'scheduled'
             from public.visits v where v.id = (select (r -> 'data' ->> 'id')::uuid from booked)),
  'the visit is the key principal''s booking (created_by = the creating member)');
select ok((select count(*) = 1 and bool_and(a.actor_type = 'api_key' and a.api_key_id = k.id and a.actor_id = k.created_by)
             from public.audit_logs a, public.api_keys k
            where k.key_hash = pg_temp.s('voice-a') and a.entity_id = (select (r -> 'data' ->> 'id')::uuid from booked) and a.action = 'visit.create'),
  'the audit row of the API booking has actor_type api_key and the key id');
select ok((select bool_and(a.metadata::text !~* 'asha|verma|9000016301')
             from public.audit_logs a where a.entity_id = (select (r -> 'data' ->> 'id')::uuid from booked)),
  'no patient name or number in the API audit metadata');
select is((select string_agg(q.message_type || '|' || q.status, ',') from public.communication_queue q
             where q.appointment_id = (select (r -> 'data' ->> 'id')::uuid from booked)), 'appointment_booked|pending',
  'the booking message is enqueued through the staff command''s own step (12A-03 governance: staff-initiated, not consent-gated)');
select is(
  (select r2 -> 'data' ->> 'id' || ':' || (r2 ->> 'replayed') from pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-1', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('10:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$) r2),
  (select r -> 'data' ->> 'id' from booked) || ':true', 'the same Idempotency-Key and body replay the stored answer');
select is((select count(*)::int from public.visits where patient_id = 'c1630000-0000-4000-8000-000000001001'), 1, 'the replay booked nothing more');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-1', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('11:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$)),
  'IDEMPOTENCY_MISMATCH', 'the same Idempotency-Key with another body: IDEMPOTENCY_MISMATCH');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), null, 'c1630000-0000-4000-8000-000000000102', pg_temp.at('11:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$)),
  'VALIDATION_FAILED', 'a write without an Idempotency-Key: VALIDATION_FAILED');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-2', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('10:00'), 15, null, '{"full_name": "Synthetic New Caller", "phone": "9000016309"}'::jsonb)$$)),
  'SLOT_TAKEN', 'the taken slot: SLOT_TAKEN (and the new patient is not registered)');
select is((select count(*)::int from public.patients where full_name = 'Synthetic New Caller'), 0, 'a refused booking registers no patient');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-3', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('11:00'), 15, 'c1630000-0000-4000-8000-000000001002')$$)),
  'NOT_FOUND', 'another clinic''s patient: NOT_FOUND');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-4', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('11:00'), 15, null, '{"full_name": "Synthetic New Caller", "phone": "9000016309", "allergies": []}'::jsonb)$$)),
  'VALIDATION_FAILED', 'a new patient with a clinical field: VALIDATION_FAILED');
select is((select r -> 'data' ->> 'patient_created' from pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'book-5', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('11:00'), null, null, '{"full_name": "Synthetic New Caller", "phone": "9000016309"}'::jsonb)$$) r),
  'true', 'a new caller (name and mobile) is registered and booked');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 6. List and lookup
select is(
  (select array_agg(k order by k) from pg_temp.api($$select public.api_v1_appointments_list(pg_temp.h('voice-a'), current_date + 7, current_date + 7, 'c1630000-0000-4000-8000-000000001001')$$) r,
          jsonb_array_elements(r -> 'data' -> 'appointments') a, jsonb_object_keys(a) k),
  array['doctor_id','duration_minutes','id','patient_id','scheduled_at','status','version'],
  'the list answers id, patient, doctor, time, duration, status and version only');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_appointments_list(pg_temp.h('voice-a'), current_date, current_date + 31)$$)), 'VALIDATION_FAILED', 'more than 31 days: VALIDATION_FAILED');
select is(
  (select r -> 'data' -> 'patients' from pg_temp.api($$select public.api_v1_patient_lookup(pg_temp.h('voice-a'), '+91 90000 16301')$$) r),
  '[{"id": "c1630000-0000-4000-8000-000000001001", "birth_year": 1990, "first_name": "Synthetic", "last_initial": "V"}]'::jsonb,
  'D-12: lookup answers this clinic''s patient only, with id, first name, last initial and year of birth');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_patient_lookup(pg_temp.h('voice-a'), '12345')$$)), 'VALIDATION_FAILED', 'a number that is not an Indian mobile: VALIDATION_FAILED');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 7. Reschedule and cancel
insert into public.webhook_subscriptions (id, tenant_id, endpoint_url, event_types, signing_secret, created_by) values
  ('c1630000-0000-4000-8000-000000006001', 'c1630000-0000-4000-8000-00000000000a', 'https://hooks.example.test/a', array['appointment.rescheduled','appointment.cancelled'],
   'whsec_' || repeat('a', 48), 'c1630000-0000-4000-8000-000000000101'),
  ('c1630000-0000-4000-8000-000000006002', 'c1630000-0000-4000-8000-00000000000b', 'https://hooks.example.test/b', array['appointment.rescheduled'],
   'whsec_' || repeat('b', 48), 'c1630000-0000-4000-8000-000000000201');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, estimated_duration_minutes, created_by) values
  ('c1630000-0000-4000-8000-000000002002', 'c1630000-0000-4000-8000-00000000000b', 'c1630000-0000-4000-8000-000000001002', 'c1630000-0000-4000-8000-000000000201',
   'scheduled', 'booked', pg_temp.at('10:00'), 15, 'c1630000-0000-4000-8000-000000000201');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rs-0', (select (r -> 'data' ->> 'id')::uuid from booked), pg_temp.at('12:00'), 5)$$)),
  'ROW_CHANGED', 'a stale version: ROW_CHANGED');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rs-x', 'c1630000-0000-4000-8000-000000002002', pg_temp.at('12:00'), 0)$$)),
  'NOT_FOUND', 'another clinic''s visit id: NOT_FOUND');
select is((select r -> 'data' ->> 'scheduled_at' from pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rs-1', (select (r -> 'data' ->> 'id')::uuid from booked), pg_temp.at('12:00'), 0)$$) r),
  to_char(pg_temp.at('12:00') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'the voice-bot key moves its appointment (A -> B)');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rs-2', (select (r -> 'data' ->> 'id')::uuid from booked), pg_temp.at('10:00'), 1)$$)), 'ok', 'B -> A');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rs-3', (select (r -> 'data' ->> 'id')::uuid from booked), pg_temp.at('12:00'), 2)$$)), 'ok', 'A -> B again');
select is((select count(*)::int from public.webhook_delivery_queue q
            where q.subscription_id = 'c1630000-0000-4000-8000-000000006001' and q.event_type = 'appointment.rescheduled'), 3,
  '04 IND L1: A -> B -> A -> B emits three appointment.rescheduled events (the return to B is not suppressed)');
select ok((select count(*) = 3 and bool_and(actor_type = 'api_key') from public.audit_logs
            where entity_id = (select (r -> 'data' ->> 'id')::uuid from booked) and action = 'visit.reschedule'),
  'every API reschedule is audited as the key');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_cancel(pg_temp.h('voice-a'), 'cx-0', (select (r -> 'data' ->> 'id')::uuid from booked), 1)$$)), 'ROW_CHANGED', 'cancel with a stale version: ROW_CHANGED');
select is((select r -> 'data' ->> 'status' from pg_temp.api($$select public.api_v1_cancel(pg_temp.h('voice-a'), 'cx-1', (select (r -> 'data' ->> 'id')::uuid from booked), 3)$$) r),
  'cancelled', 'the voice-bot key cancels its appointment');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_cancel(pg_temp.h('voice-a'), 'cx-2', (select (r -> 'data' ->> 'id')::uuid from booked), 4)$$)), 'INVALID_STATE', 'a cancelled appointment cannot be cancelled again');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_cancel(pg_temp.h('voice-a'), 'cx-3', 'c1630000-0000-4000-8000-000000002002', 0)$$)), 'NOT_FOUND', 'cancelling another clinic''s visit: NOT_FOUND');
select is((select status from public.visits where id = 'c1630000-0000-4000-8000-000000002002'), 'booked', 'clinic B''s visit is untouched');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 7b. Reminders (12A-04) across an API reschedule and cancel: the API runs the staff commands, so the old reminder is cancelled at claim
-- (VISIT_CHANGED) and the new time gets its own window on the next scan. The patient agreed to reminders (D-5).
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence) values
  ('c1630000-0000-4000-8000-00000000000a', 'c1630000-0000-4000-8000-000000001001', 'appointment_communications', 'granted',
   'c1630000-0000-4000-8000-000000000101', 'staff_attestation');
create function pg_temp.rem_rows(p_visit uuid) returns text[] language sql stable as $f$
  select coalesce(array_agg(r.window_h || '|' || r.status || '|' || coalesce(r.reason, '-') order by r.scheduled_at, r.window_h desc), '{}')
    from public.appointment_reminders r where r.visit_id = p_visit
$f$;
create function pg_temp.rem_queue(p_visit uuid) returns uuid language sql stable as $f$
  select r.queue_id from public.appointment_reminders r where r.visit_id = p_visit order by r.created_at desc, r.scheduled_at desc limit 1
$f$;
create function pg_temp.rem_claim(p_queue uuid) returns text language plpgsql as $f$
declare v_claimed text; v_row text; v_qs time; v_qe time;
begin
  -- V2-12B forward-fix (CI 46281846299): the claim runs at the wall clock, so between 21:00 and 08:00 IST the default quiet hours deferred it
  -- and these send-time cases failed by time of day. The clinic's quiet hours are off for the claim only (start = end), then put back.
  select c.quiet_hours_start, c.quiet_hours_end into v_qs, v_qe
    from public.tenant_messaging_config c where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  insert into public.tenant_messaging_config (tenant_id, quiet_hours_start, quiet_hours_end)
  select q.tenant_id, time '00:00', time '00:00' from public.communication_queue q where q.id = p_queue
  on conflict (tenant_id) do update set quiet_hours_start = time '00:00', quiet_hours_end = time '00:00';
  update public.communication_queue set next_retry_at = now() - interval '1 minute' where id = p_queue;
  select c.status into v_claimed from public.communication_queue_claim(p_queue) c;
  select q.status || ':' || coalesce(q.error_message, '-') into v_row from public.communication_queue q where q.id = p_queue;
  if v_qs is null then
    delete from public.tenant_messaging_config c where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  else
    update public.tenant_messaging_config c set quiet_hours_start = v_qs, quiet_hours_end = v_qe
     where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  end if;
  return coalesce(v_claimed, 'none') || '|' || v_row;
end $f$;
create temp table rbooked as
select (pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'rem-1', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('14:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$) -> 'data' ->> 'id')::uuid id,
       (pg_temp.api($$select public.api_v1_book(pg_temp.h('voice-a'), 'rem-2', 'c1630000-0000-4000-8000-000000000102', pg_temp.at('15:00'), 15, 'c1630000-0000-4000-8000-000000001001')$$) -> 'data' ->> 'id')::uuid id2;
grant select on rbooked to anon, authenticated;
select private.produce_appointment_reminders(pg_temp.at('14:00', 6), 200);
select is(pg_temp.rem_rows((select id from rbooked)), array['24|queued|-'], 'the API booking gets its 24 h reminder on the scan');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_reschedule(pg_temp.h('voice-a'), 'rem-3', (select id from rbooked), pg_temp.at('14:00', 8), 0)$$)),
  'ok', 'the voice-bot key moves the appointment a day later');
select is(pg_temp.rem_claim(pg_temp.rem_queue((select id from rbooked))), 'none|cancelled:governance:VISIT_CHANGED',
  'API reschedule: the old reminder''s queue row is cancelled at claim (VISIT_CHANGED)');
select private.produce_appointment_reminders(pg_temp.at('14:00', 7), 200);
select is(pg_temp.rem_rows((select id from rbooked)), array['24|cancelled|VISIT_CHANGED', '24|queued|-'],
  'API reschedule: the new time gets its own 24 h reminder on the next scan');
select is(pg_temp.rem_claim(pg_temp.rem_queue((select id from rbooked))), 'processing|processing:-', '... and it passes the send-time re-check');
select private.produce_appointment_reminders(pg_temp.at('15:00', 6), 200);
select is(pg_temp.code(pg_temp.api($$select public.api_v1_cancel(pg_temp.h('voice-a'), 'rem-4', (select id2 from rbooked), 0)$$)), 'ok',
  'the voice-bot key cancels the second appointment after its reminder was queued');
select is(pg_temp.rem_claim(pg_temp.rem_queue((select id2 from rbooked))), 'none|cancelled:governance:VISIT_CHANGED',
  'API cancel: the queued reminder is cancelled at claim (VISIT_CHANGED)');

-- ---------------------------------------------------------------------------------------------------------------------------------------------
-- 8. Webhook secrets and the clinic switch
select matches(pg_temp.as_user('101', $$select signing_secret from public.webhook_subscriptions limit 1$$), '^error:42501:', 'a member cannot read signing_secret');
select is(pg_temp.as_user('101', $$select secret_last4 from public.webhook_subscriptions where id = 'c1630000-0000-4000-8000-000000006001'$$), 'aaaa', 'the list reads last4 only');
create temp table rotated as select pg_temp.as_user('101', $$select public.webhook_secret_rotate('c1630000-0000-4000-8000-00000000000a', 'c1630000-0000-4000-8000-000000006001')::text$$)::jsonb r;
select ok((select (r ->> 'secret') ~ '^whsec_[0-9a-f]{48}$' and right(r ->> 'secret', 4) = r ->> 'last4' from rotated), 'rotation returns the new secret once, with its last4');
select ok((select s.previous_signing_secret = 'whsec_' || repeat('a', 48) and s.previous_secret_expires_at between now() + interval '23 hours' and now() + interval '25 hours'
                  and s.signing_secret = (select r ->> 'secret' from rotated) and s.secret_last4 = (select r ->> 'last4' from rotated)
             from public.webhook_subscriptions s where s.id = 'c1630000-0000-4000-8000-000000006001'),
  'the old secret stays valid for 24 h as the previous secret');
select is(pg_temp.as_user('104', $$select public.webhook_secret_rotate('c1630000-0000-4000-8000-00000000000a', 'c1630000-0000-4000-8000-000000006001')::text$$),
  'error:42501:FORBIDDEN', 'a receptionist cannot rotate');
select is(pg_temp.as_user('101', $$select public.webhook_secret_rotate('c1630000-0000-4000-8000-00000000000a', 'c1630000-0000-4000-8000-000000006002')::text$$),
  'error:P0002:NOT_FOUND', 'another clinic''s webhook cannot be rotated');
select is(pg_temp.as_user('104', $$select public.api_v1_set_enabled('c1630000-0000-4000-8000-00000000000a', false)::text$$), 'error:42501:FORBIDDEN', 'only the owner sets the clinic''s API switch');
select is(pg_temp.as_user('101', $$select public.api_v1_set_enabled('c1630000-0000-4000-8000-00000000000a', false)::text$$), 'false', 'the owner turns the API off');
select is(pg_temp.code(pg_temp.api($$select public.api_v1_slots(pg_temp.h('voice-a'), null, current_date + 7, current_date + 7)$$)), 'CLINIC_LOCKED', 'with the switch off every key of the clinic is refused');

select * from finish();
rollback;

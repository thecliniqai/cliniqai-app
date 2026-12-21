-- privacy_requests.test.sql — V2-13 13-02 (migration 000178; P1-11, P1-12, D-2, D-4, D-9, D-11).
--   1. permission matrix: privacy:request for owner, admin, doctor, receptionist (not nurse); privacy:decide for the owner only.
--   2. privacy_request_create: guard block (actor, active clinic, permission), the patient of the active clinic only (another clinic's
--      reads as not found), due_at = received + 30 days, request-id replay writes nothing new, audit row without the note.
--   3. privacy_request_decide: owner only; reason required; erasure -> restrict (executed, patient restricted, share links revoked),
--      erase (scheduled, privacy.execute job at cooloff_until: now for a request recorded by someone else, +24 h when the owner also
--      requested it), reject; other kinds fulfil/reject; a decided request cannot be decided again.
--   4. privacy_request_withdraw: requester or owner; a scheduled erasure's restriction is lifted and its job cancelled; an executed
--      request cannot be withdrawn.
--   5. patient_restriction_lift: owner only, reason required; refused for an erased patient or one with a scheduled erasure.
--   6. guardian consent: granting appointment_communications for a minor without a guardian is refused; the record's guardian is used.
--   7. privacy_requests RLS: privacy:request holders read their clinic's requests; a nurse and another clinic read none.
-- The file rolls back. Synthetic data only.
begin;
select plan(40);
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
  ('b7b00000-0000-4000-8000-000000000101', 'b7b-owner-a@example.test'),
  ('b7b00000-0000-4000-8000-000000000102', 'b7b-admin-a@example.test'),
  ('b7b00000-0000-4000-8000-000000000103', 'b7b-doctor-a@example.test'),
  ('b7b00000-0000-4000-8000-000000000104', 'b7b-receptionist-a@example.test'),
  ('b7b00000-0000-4000-8000-000000000105', 'b7b-nurse-a@example.test'),
  ('b7b00000-0000-4000-8000-000000000201', 'b7b-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('b7b00000-0000-4000-8000-00000000000a', 'Synthetic 000178 Privacy A', 'Asia/Kolkata'),
  ('b7b00000-0000-4000-8000-00000000000b', 'Synthetic 000178 Privacy B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('b7b00000-0000-4000-8000-000000000101', 'b7b00000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('b7b00000-0000-4000-8000-000000000102', 'b7b00000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('b7b00000-0000-4000-8000-000000000103', 'b7b00000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('b7b00000-0000-4000-8000-000000000105', 'b7b00000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('b7b00000-0000-4000-8000-000000000201', 'b7b00000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by, date_of_birth, guardian_name, guardian_relationship) values
  ('b7b00000-0000-4000-8000-000000001001', 'b7b00000-0000-4000-8000-00000000000a', 'Synthetic Privacy One', '+919000017201', 'b7b00000-0000-4000-8000-000000000101', '1980-01-01', null, null),
  ('b7b00000-0000-4000-8000-000000001002', 'b7b00000-0000-4000-8000-00000000000a', 'Synthetic Privacy Two', '+919000017202', 'b7b00000-0000-4000-8000-000000000101', '1981-01-01', null, null),
  ('b7b00000-0000-4000-8000-000000001003', 'b7b00000-0000-4000-8000-00000000000a', 'Synthetic Privacy Minor', '+919000017203', 'b7b00000-0000-4000-8000-000000000101', (now() - interval '10 years')::date, null, null),
  ('b7b00000-0000-4000-8000-000000001004', 'b7b00000-0000-4000-8000-00000000000a', 'Synthetic Privacy Minor Two', '+919000017204', 'b7b00000-0000-4000-8000-000000000101', (now() - interval '12 years')::date, 'Synthetic Parent', 'mother'),
  ('b7b00000-0000-4000-8000-000000002001', 'b7b00000-0000-4000-8000-00000000000b', 'Synthetic Privacy B', '+919000017205', 'b7b00000-0000-4000-8000-000000000201', '1970-01-01', null, null);
with v as (
  insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by, status, scheduled_at)
  values ('b7b00000-0000-4000-8000-000000003001', 'b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001001',
          'b7b00000-0000-4000-8000-000000000103', 'scheduled', 'b7b00000-0000-4000-8000-000000000101', 'booked', now() + interval '2 days')
  returning id
)
insert into public.document_share_tokens (tenant_id, resource_type, resource_id, token_hash, expires_at, created_by)
select 'b7b00000-0000-4000-8000-00000000000a', 'appointment', v.id, repeat('a', 64), now() + interval '1 day', 'b7b00000-0000-4000-8000-000000000101' from v;

create function pg_temp.as_user(p_user text, p_header text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated')::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_header)::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
create function pg_temp.a(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.as_user(p_user, 'b7b00000-0000-4000-8000-00000000000a', p_sql)
$f$;
create function pg_temp.req(p_user text, p_patient text, p_kind text, p_request text default null) returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.privacy_request_create('b7b00000-0000-4000-8000-00000000000a', %L, %L, 'synthetic note', %L) ->> 'request_id'$q$,
                                  p_patient, p_kind, coalesce(p_request, gen_random_uuid()::text)))
$f$;
create function pg_temp.decide(p_user text, p_request text, p_decision text, p_reason text default 'Synthetic reason') returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.privacy_request_decide('b7b00000-0000-4000-8000-00000000000a', %L, %L, %L, gen_random_uuid()) ->> 'status'$q$,
                                  p_request, p_decision, p_reason))
$f$;
create function pg_temp.withdraw(p_user text, p_request text) returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.privacy_request_withdraw('b7b00000-0000-4000-8000-00000000000a', %L, gen_random_uuid()) ->> 'status'$q$, p_request))
$f$;

-- 1. Permission matrix ----------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(r, ',' order by r) from unnest(array['owner', 'admin', 'doctor', 'receptionist', 'nurse']) r
            where authz.role_has_permission(r, 'privacy:request')), 'admin,doctor,owner,receptionist', 'privacy:request: owner, admin, doctor, receptionist');
select is((select string_agg(r, ',' order by r) from unnest(array['owner', 'admin', 'doctor', 'receptionist', 'nurse']) r
            where authz.role_has_permission(r, 'privacy:decide')), 'owner', 'privacy:decide: the owner only');

-- 2. Create --------------------------------------------------------------------------------------------------------------------------------------
select ok(pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001002', 'access') ~ '^[0-9a-f-]{36}$',
  'a receptionist records an access request');
select is(pg_temp.req('b7b00000-0000-4000-8000-000000000105', 'b7b00000-0000-4000-8000-000000001002', 'access'), 'error:42501:FORBIDDEN',
  'a nurse cannot (no privacy:request)');
select is(pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000002001', 'access'), 'error:P0002:PATIENT_NOT_FOUND',
  'another clinic''s patient reads as not found');
select is(pg_temp.as_user('b7b00000-0000-4000-8000-000000000201', 'b7b00000-0000-4000-8000-00000000000b',
  $$select public.privacy_request_create('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001002', 'access', null, gen_random_uuid())::text$$),
  'error:42501:FORBIDDEN', 'a clinic id other than the active one is refused');
select is(pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001002', 'marketing'), 'error:P0001:INPUT_INVALID',
  'an unknown kind is refused');
select is((select (due_at - received_at)::text from public.privacy_requests where patient_id = 'b7b00000-0000-4000-8000-000000001002' and kind = 'access'),
  '30 days', 'the decision is due 30 days after receipt (D-9)');
select is(pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001002', 'grievance', 'b7b00000-0000-4000-8000-0000000007a1'),
          pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001002', 'grievance', 'b7b00000-0000-4000-8000-0000000007a1'),
  'a repeated request id replays the first answer');
select is((select count(*)::int from public.privacy_requests where patient_id = 'b7b00000-0000-4000-8000-000000001002' and kind = 'grievance'), 1,
  '... and writes one request');
select is((select count(*)::int from public.audit_logs where action = 'privacy.request.created' and tenant_id = 'b7b00000-0000-4000-8000-00000000000a'
             and not (metadata ? 'note')), 2, 'each request is audited, without its note');

-- 3. Decide --------------------------------------------------------------------------------------------------------------------------------------
select set_config('b7b.erase_by_rec', pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001001', 'erasure'), true);
select set_config('b7b.restrict', pg_temp.req('b7b00000-0000-4000-8000-000000000104', 'b7b00000-0000-4000-8000-000000001002', 'erasure'), true);
select set_config('b7b.erase_by_owner', pg_temp.req('b7b00000-0000-4000-8000-000000000101', 'b7b00000-0000-4000-8000-000000001004', 'erasure'), true);
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000102', current_setting('b7b.restrict'), 'restrict'), 'error:42501:FORBIDDEN',
  'an admin cannot decide (privacy:decide is the owner''s)');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.restrict'), 'restrict', ' '), 'error:P0001:INPUT_INVALID',
  'a reason is required');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.restrict'), 'fulfil'), 'error:P0001:INPUT_INVALID',
  'an erasure request is not "fulfilled": restrict, erase or reject');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.restrict'), 'restrict'), 'executed',
  'the owner restricts: executed at once');
select ok(private.patient_is_restricted('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001002')
          and (select status from public.patients where id = 'b7b00000-0000-4000-8000-000000001002') = 'restricted',
  'the patient is restricted (row + status)');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.restrict'), 'reject'), 'error:P0001:REQUEST_STATE_INVALID',
  'a decided request cannot be decided again');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.erase_by_rec'), 'erase'), 'scheduled',
  'the owner erases a request recorded by the receptionist: scheduled');
select ok((select cooloff_until <= now() + interval '1 second' from public.privacy_requests where id = current_setting('b7b.erase_by_rec')::uuid)
          and exists (select 1 from ops.jobs j where j.dedupe_key = 'privacy-execute:' || current_setting('b7b.erase_by_rec') and j.kind = 'privacy.execute'
                         and j.status = 'pending' and j.run_at <= now() + interval '1 second'),
  '... no cool-off (two people decided), the privacy.execute job is due now');
select ok(private.patient_is_restricted('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001001'),
  'an erase decision restricts the patient at once');
select ok((select revoked_at is not null from public.document_share_tokens where token_hash = repeat('a', 64)),
  'the patient''s share links are revoked at the decision');
select is(pg_temp.decide('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.erase_by_owner'), 'erase'), 'scheduled',
  'the owner erases a request the owner recorded: scheduled');
select ok((select cooloff_until between now() + interval '23 hours 59 minutes' and now() + interval '24 hours 1 minute'
             from public.privacy_requests where id = current_setting('b7b.erase_by_owner')::uuid),
  '... with the 24-hour cool-off (D-2: the owner is also the requester)');
select ok((select j.run_at > now() + interval '23 hours' from ops.jobs j where j.dedupe_key = 'privacy-execute:' || current_setting('b7b.erase_by_owner')),
  '... and its job waits for it');
select is((select count(*)::int from public.audit_logs where action = 'privacy.request.decided' and tenant_id = 'b7b00000-0000-4000-8000-00000000000a'), 3,
  'each decision is audited');

-- 4. Withdraw ------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.withdraw('b7b00000-0000-4000-8000-000000000103', current_setting('b7b.erase_by_owner')), 'error:42501:FORBIDDEN',
  'a doctor cannot withdraw someone else''s request (requester or owner only)');
select is(pg_temp.withdraw('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.erase_by_owner')), 'withdrawn',
  'the owner withdraws the scheduled erasure during the cool-off');
select ok(not private.patient_is_restricted('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001004')
          and (select status from public.patients where id = 'b7b00000-0000-4000-8000-000000001004') = 'active',
  '... its restriction is lifted');
select is((select j.status from ops.jobs j where j.dedupe_key = 'privacy-execute:' || current_setting('b7b.erase_by_owner')), 'cancelled',
  '... and its job cancelled');
select is(pg_temp.withdraw('b7b00000-0000-4000-8000-000000000101', current_setting('b7b.restrict')), 'error:P0001:REQUEST_STATE_INVALID',
  'an executed request cannot be withdrawn (lift the restriction instead)');

-- 5. Lift -----------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000102',
  $$select public.patient_restriction_lift('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001002', 'Synthetic reason', gen_random_uuid())::text$$),
  'error:42501:FORBIDDEN', 'an admin cannot lift a restriction');
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000101',
  $$select public.patient_restriction_lift('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001001', 'Synthetic reason', gen_random_uuid())::text$$),
  'error:P0001:PATIENT_ERASED', 'a patient with a scheduled erasure cannot be lifted (withdraw the request instead)');
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000101',
  $$select public.patient_restriction_lift('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001002', 'Synthetic reason', gen_random_uuid()) ->> 'restricted'$$),
  'false', 'the owner lifts the restriction with a reason');
select ok(not private.patient_is_restricted('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001002'), '... the patient is visible again');

-- 6. Guardian consent (D-11) -------------------------------------------------------------------------------------------------------------------
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000104',
  $$select public.record_consent('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001003', 'appointment_communications', 'granted', null, 'staff_attestation', gen_random_uuid())::text$$),
  'error:P0001:GUARDIAN_REQUIRED', 'a minor''s reminder consent without a guardian is refused');
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000104',
  $$select public.record_consent('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001003', 'appointment_communications', 'granted', null, 'staff_attestation', gen_random_uuid(), 'en', null, 'Synthetic Guardian', 'father') ->> 'status'$$),
  'granted', 'with the guardian named it is recorded');
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000104',
  $$select public.record_consent('b7b00000-0000-4000-8000-00000000000a', 'b7b00000-0000-4000-8000-000000001004', 'appointment_communications', 'granted', null, 'staff_attestation', gen_random_uuid()) ->> 'status'$$),
  'granted', 'the guardian on the patient record is used when none is passed');
select is((select guardian_name || '/' || guardian_relation from public.consent_records where patient_id = 'b7b00000-0000-4000-8000-000000001004'),
  'Synthetic Parent/mother', '... and stored on the record');

-- 7. RLS -----------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.a('b7b00000-0000-4000-8000-000000000105', $$select count(*)::text from public.privacy_requests$$), '0',
  'a nurse reads no request');
select is(pg_temp.as_user('b7b00000-0000-4000-8000-000000000201', 'b7b00000-0000-4000-8000-00000000000b', $$select count(*)::text from public.privacy_requests$$), '0',
  'another clinic reads none of A''s requests');

select * from finish();
rollback;

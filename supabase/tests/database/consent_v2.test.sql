-- consent_v2.test.sql — V2-12A 12A-03 (migration 000161; P1-12 data model, D-4, D-5; SEC-01/SEC-06).
--   1. recorded_by is forced from the session (a forged recorder is recorded as the caller); a member can only attest (staff_attestation);
--      a patient_reply record has no recorder and only that evidence may.
--   2. append-only: members cannot update or delete a record.
--   3. public.record_consent: guard block (actor, active clinic, patients:edit), v2 purposes only, request-id replay writes nothing new,
--      audit row; latest wins in private.consent_state and public.consent_snapshot (legacy rows read as their v2 purpose).
--   4. cross-tenant refusal: another clinic's patient or another clinic id reads as not found; the snapshot of another clinic is NULL.
--   5. grants: record_consent and consent_snapshot authenticated only; record_patient_reply_opt_out service role only; the private helpers none.
--   6. the registration checkbox: register_patient with appointment_reminders_consent true records a staff-attested grant in the same command.
--   7. the STOP reply: record_patient_reply_opt_out sets whatsapp_opt_out and appends one withdrawn patient_reply record (a repeat adds none).
-- The file rolls back. Synthetic data only.
begin;
select plan(32);

insert into auth.users (id, email) values
  ('c1620000-0000-4000-8000-000000000101', 'c162-owner-a@example.test'),
  ('c1620000-0000-4000-8000-000000000102', 'c162-receptionist-a@example.test'),
  ('c1620000-0000-4000-8000-000000000201', 'c162-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1620000-0000-4000-8000-00000000000a', 'Synthetic 000161 Consent A', 'Asia/Kolkata'),
  ('c1620000-0000-4000-8000-00000000000b', 'Synthetic 000161 Consent B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1620000-0000-4000-8000-000000000101', 'c1620000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1620000-0000-4000-8000-000000000201', 'c1620000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1620000-0000-4000-8000-000000001001', 'c1620000-0000-4000-8000-00000000000a', 'Synthetic Consent One', '+919000016401', 'c1620000-0000-4000-8000-000000000101'),
  ('c1620000-0000-4000-8000-000000001002', 'c1620000-0000-4000-8000-00000000000a', 'Synthetic Consent Two', '+919000016402', 'c1620000-0000-4000-8000-000000000101'),
  ('c1620000-0000-4000-8000-000000002001', 'c1620000-0000-4000-8000-00000000000b', 'Synthetic Consent B', '+919000016403', 'c1620000-0000-4000-8000-000000000201');

-- Runs p_sql as a signed-in member (header = active clinic) and keeps its effects; answers the text of its first column or 'error:<state>:<msg>'.
create function pg_temp.as_user(p_user text, p_header text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
    perform set_config('request.headers',
      case when p_header is null then '' else json_build_object('x-clinicos-tenant', p_header)::text end, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception
    when others then
      reset role;
      v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
create function pg_temp.record(p_user text, p_patient text, p_purpose text, p_status text, p_request text,
                               p_tenant text default 'c1620000-0000-4000-8000-00000000000a', p_evidence text default 'staff_attestation')
returns text language sql as $f$
  select pg_temp.as_user(p_user, p_tenant, format(
    $q$select public.record_consent(%L, %L, %L, %L, null, %L, %L)::text$q$, p_tenant, p_patient, p_purpose, p_status, p_evidence, p_request))
$f$;

-- 1. recorded_by forced -------------------------------------------------------------------------------------------------------------------------
-- 12A-06a L-6: members have no direct INSERT; the guard still forces the recorder on every definer path that runs with a session.
create function pg_temp.as_session(p_user text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
    execute p_sql into v_out;
  exception
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-00000000000a',
  $$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by)
    values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001', 'treatment', 'granted',
            'c1620000-0000-4000-8000-000000000102') returning recorded_by::text$$),
  'error:42501:permission denied for table consent_records', '12A-06a L-6: a member cannot insert a consent record directly');
select is(pg_temp.as_session('c1620000-0000-4000-8000-000000000102',
  $$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by)
    values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001', 'treatment', 'granted',
            'c1620000-0000-4000-8000-000000000101') returning recorded_by::text$$),
  'c1620000-0000-4000-8000-000000000102', 'a forged recorded_by (the owner) on a path with a session is replaced by the caller (SEC-01/SEC-06)');
select is(pg_temp.as_session('c1620000-0000-4000-8000-000000000102',
  $$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence)
    values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001', 'appointment_communications', 'withdrawn', null,
            'patient_reply') returning id::text$$),
  'error:P0001:INPUT_INVALID', 'a member cannot write a record as the patient''s own reply');
select throws_ok($$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence)
    values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001', 'treatment', 'granted', null, 'staff_attestation')$$,
  '23514', null, 'without a session, only a patient_reply record may have no recorder');
select throws_ok($$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by)
    values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001', 'marketing', 'granted', 'c1620000-0000-4000-8000-000000000101')$$,
  '23514', null, 'an unknown purpose is refused by the purpose CHECK');

-- 2. append-only ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000101', 'c1620000-0000-4000-8000-00000000000a',
  $$with u as (update public.consent_records set status = 'withdrawn' where patient_id = 'c1620000-0000-4000-8000-000000001001' returning 1)
    select count(*)::text from u$$),
  'error:42501:permission denied for table consent_records', 'a member (even the owner) cannot update a consent record');
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000101', 'c1620000-0000-4000-8000-00000000000a',
  $$with d as (delete from public.consent_records where patient_id = 'c1620000-0000-4000-8000-000000001001' returning 1)
    select count(*)::text from d$$),
  'error:42501:permission denied for table consent_records', 'a member cannot delete a consent record');

-- 3. record_consent ---------------------------------------------------------------------------------------------------------------------------
select is((pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications', 'granted',
                          'c1620000-0000-4000-8000-0000000c0001')::jsonb) - 'consent_id' - 'recorded_at' - 'versions',
  '{"purpose": "appointment_communications", "status": "granted", "replayed": false}'::jsonb, 'a receptionist records a reminder opt-in');
select results_eq($$select recorded_by::text, evidence, channel, notice_version, language from public.consent_records
                     where patient_id = 'c1620000-0000-4000-8000-000000001002'$$,
  $$values ('c1620000-0000-4000-8000-000000000102', 'staff_attestation', 'whatsapp', '2026-11', 'en')$$,
  'the record names the caller, staff attestation, WhatsApp and the current notice');
select is((select count(*)::int from public.audit_logs a where a.tenant_id = 'c1620000-0000-4000-8000-00000000000a'
            and a.action = 'patient.consent.granted' and a.metadata ->> 'consent_type' = 'appointment_communications'),
  1, 'one audit row in the same transaction');
select is((pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications', 'granted',
                          'c1620000-0000-4000-8000-0000000c0001')::jsonb) ->> 'replayed',
  'true', 'the same request id replays the first result');
select is((select count(*)::int from public.consent_records where patient_id = 'c1620000-0000-4000-8000-000000001002'), 1,
  '... and writes nothing new');
select is(private.consent_state('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications'),
  'granted', 'consent_state: granted');
select is((pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications', 'withdrawn',
                          'c1620000-0000-4000-8000-0000000c0002')::jsonb) ->> 'status', 'withdrawn', 'a later withdrawal is recorded');
select is(private.consent_state('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications'),
  'withdrawn', 'latest wins: withdrawn');
select is(private.consent_state('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002', 'ai_assistance'),
  'none', 'a purpose never recorded is none');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, recorded_at)
values ('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002', 'data_sharing', 'granted', 'c1620000-0000-4000-8000-000000000101', now() - interval '1 day');
select is(private.consent_state('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002', 'referral_history_sharing'),
  'granted', 'a legacy data_sharing row reads as referral_history_sharing');
select is(pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000001002', 'data_sharing', 'granted',
                         'c1620000-0000-4000-8000-0000000c0003'),
  'error:P0001:INPUT_INVALID', 'record_consent refuses a legacy purpose (new writes use the v2 purposes)');
select is(pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000001002', 'appointment_communications', 'granted',
                         'c1620000-0000-4000-8000-0000000c0004', 'c1620000-0000-4000-8000-00000000000a', 'patient_portal'),
  'error:P0001:INPUT_INVALID', 'record_consent refuses evidence other than staff_attestation');
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-00000000000a',
  $$select (public.consent_snapshot('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002')
            -> 'appointment_communications' ->> 'status')$$),
  'withdrawn', 'consent_snapshot answers the latest state per purpose');

-- 4. cross-tenant -------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000002001', 'appointment_communications', 'granted',
                         'c1620000-0000-4000-8000-0000000c0005'),
  'error:P0002:PATIENT_NOT_FOUND', 'another clinic''s patient reads as not found');
select is(pg_temp.record('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-000000002001', 'appointment_communications', 'granted',
                         'c1620000-0000-4000-8000-0000000c0006', 'c1620000-0000-4000-8000-00000000000b'),
  'error:P0002:PATIENT_NOT_FOUND', 'naming another clinic (not the caller''s active one) is refused');
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000201', 'c1620000-0000-4000-8000-00000000000b',
  $$select coalesce(public.consent_snapshot('c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001002')::text, 'null')$$),
  'null', 'another clinic''s owner reads no snapshot');
select is((select count(*)::int from public.consent_records where patient_id = 'c1620000-0000-4000-8000-000000002001'), 0,
  'nothing was written for the other clinic''s patient');

-- 5. grants -------------------------------------------------------------------------------------------------------------------------------------
select ok(has_function_privilege('authenticated', 'public.record_consent(uuid,uuid,text,text,text,text,uuid,text,text,text,text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.record_consent(uuid,uuid,text,text,text,text,uuid,text,text,text,text)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.record_consent(uuid,uuid,text,text,text,text,uuid,text,text,text,text)', 'EXECUTE'),
  'record_consent: EXECUTE for authenticated only');
select ok(has_function_privilege('service_role', 'public.record_patient_reply_opt_out(text,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.record_patient_reply_opt_out(text,uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.record_patient_reply_opt_out(text,uuid)', 'EXECUTE'),
  'record_patient_reply_opt_out: service role only');
select ok(not has_function_privilege('authenticated', 'private.consent_state(uuid,uuid,text)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'private.message_governance(uuid,uuid,text,text,text,timestamptz)', 'EXECUTE')
          and not has_function_privilege('service_role', 'private.message_governance(uuid,uuid,text,text,text,timestamptz)', 'EXECUTE')
          and not has_table_privilege('authenticated', 'ops.message_type_policies', 'SELECT'),
  'the governance helpers and the policy table have no API grant');

-- 6. registration checkbox --------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('c1620000-0000-4000-8000-000000000102', 'c1620000-0000-4000-8000-00000000000a',
  $$select public.register_patient('c1620000-0000-4000-8000-00000000000a',
          '{"full_name": "Synthetic Registered", "phone": "+919000016404", "date_of_birth": "1990-01-01", "sex": "female",
            "appointment_reminders_consent": true}', 'c1620000-0000-4000-8000-0000000c0008') ->> 'replayed'$$),
  'false', 'register_patient with the reminders box ticked');
select results_eq($$select c.consent_type, c.status, c.evidence, c.recorded_by::text from public.consent_records c
                     join public.patients p on p.id = c.patient_id where p.phone = '+919000016404'$$,
  $$values ('appointment_communications', 'granted', 'staff_attestation', 'c1620000-0000-4000-8000-000000000102')$$,
  'the patient and a staff-attested reminder grant commit together');

-- 7. STOP reply ---------------------------------------------------------------------------------------------------------------------------------
insert into public.communication_queue (id, tenant_id, patient_id, channel, message_type, template_id, status, sent_at)
values ('c1620000-0000-4000-8000-00000000a001', 'c1620000-0000-4000-8000-00000000000a', 'c1620000-0000-4000-8000-000000001001',
        'whatsapp', 'appointment_booked', 'appointment_booked', 'sent', now());
set local role service_role;
select is(public.record_patient_reply_opt_out('system:messaging_webhook', 'c1620000-0000-4000-8000-00000000a001') ->> 'applied', 'true',
  'a STOP reply to a sent message is applied');
select is(public.record_patient_reply_opt_out('system:messaging_webhook', 'c1620000-0000-4000-8000-00000000a001') ->> 'applied', 'false',
  'a repeated STOP changes nothing');
reset role;
select results_eq($$select p.whatsapp_opt_out, (select count(*)::int from public.consent_records c where c.patient_id = p.id
                       and c.consent_type = 'appointment_communications' and c.status = 'withdrawn' and c.evidence = 'patient_reply'
                       and c.recorded_by is null)
                     from public.patients p where p.id = 'c1620000-0000-4000-8000-000000001001'$$,
  $$values (true, 1)$$, 'opted out, and exactly one withdrawn patient_reply record without a recorder');

select * from finish();
rollback;

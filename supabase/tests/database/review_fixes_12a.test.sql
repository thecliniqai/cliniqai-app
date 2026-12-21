-- review_fixes_12a.test.sql — V2-12A 12A-06a (migration 000164): the review fixes of 000160..000163.
--   H-1 the stored key_hash is not the credential (and members cannot read it); M-1 the platform API switch; M-3 key expiry from now();
--   M-4 members cannot raise the quota; M-5 names from the records and share links the caller minted for this patient; M-6 TOO_LATE;
--   M-7 STOP without replyMsgId by the sender's number; L-1 tenant budgets need their permission; L-2 deleted patient restricted;
--   L-3 no API booking without a stored schedule; L-4 claim lock_timeout; L-5 cleanup clears expired previous secrets; L-6 no direct
--   consent insert; L7 member webhook secret shape; L4 a name never fails a booking.
-- The file rolls back. Synthetic data only (reserved 90000164xx numbers).
begin;
select plan(43);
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
  ('c1640000-0000-4000-8000-000000000101', 'c164-owner-a@example.test'),
  ('c1640000-0000-4000-8000-000000000102', 'c164-doctor-a@example.test'),
  ('c1640000-0000-4000-8000-000000000103', 'c164-admin-a@example.test'),
  ('c1640000-0000-4000-8000-000000000104', 'c164-receptionist-a@example.test'),
  ('c1640000-0000-4000-8000-000000000105', 'c164-doctor-noschedule-a@example.test'),
  ('c1640000-0000-4000-8000-000000000201', 'c164-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1640000-0000-4000-8000-00000000000a', 'Synthetic 000164 Clinic A', 'Asia/Kolkata'),
  ('c1640000-0000-4000-8000-00000000000b', 'Synthetic 000164 Clinic B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name, availability_schedule) values
  ('c1640000-0000-4000-8000-000000000101', 'c1640000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A', null),
  ('c1640000-0000-4000-8000-000000000102', 'c1640000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A',
   (select jsonb_object_agg(d, jsonb_build_object('enabled', true, 'shifts', jsonb_build_array(jsonb_build_object('start', '00:00', 'end', '23:45'))))
      from unnest(array['monday','tuesday','wednesday','thursday','friday','saturday','sunday']) d)),
  ('c1640000-0000-4000-8000-000000000103', 'c1640000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A', null),
  ('c1640000-0000-4000-8000-000000000104', 'c1640000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A', null),
  ('c1640000-0000-4000-8000-000000000105', 'c1640000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Unscheduled', null),
  ('c1640000-0000-4000-8000-000000000201', 'c1640000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B', null);
insert into public.patients (id, tenant_id, full_name, phone, guardian_phone, is_deleted, created_by) values
  ('c1640000-0000-4000-8000-000000001001', 'c1640000-0000-4000-8000-00000000000a', 'Synthetic Asha Verma', '+919000016401', null, false, 'c1640000-0000-4000-8000-000000000101'),
  ('c1640000-0000-4000-8000-000000001002', 'c1640000-0000-4000-8000-00000000000b', 'Synthetic Bina Rao', '+919000016401', null, false, 'c1640000-0000-4000-8000-000000000201'),
  ('c1640000-0000-4000-8000-000000001003', 'c1640000-0000-4000-8000-00000000000a', E'Synthetic\tKiran www.offer.test https://x.test', '+919000016403', null, false, 'c1640000-0000-4000-8000-000000000101'),
  ('c1640000-0000-4000-8000-000000001004', 'c1640000-0000-4000-8000-00000000000a', 'Synthetic Child Guardian', '+919000016404', '+919000016401', false, 'c1640000-0000-4000-8000-000000000101'),
  ('c1640000-0000-4000-8000-000000001005', 'c1640000-0000-4000-8000-00000000000a', 'Synthetic Deleted', '+919000016405', null, true, 'c1640000-0000-4000-8000-000000000101');
insert into public.tenant_api_settings (tenant_id, api_enabled) values ('c1640000-0000-4000-8000-00000000000a', true);
-- Quiet hours off so the reminder cases do not depend on the hour the suite runs.
insert into public.tenant_messaging_config (tenant_id, quiet_hours_enabled) values ('c1640000-0000-4000-8000-00000000000a', false)
on conflict (tenant_id) do update set quiet_hours_enabled = false;
update public.platform_settings set api_v1_enabled = true where id;

-- p_owner_role: run as the table owner with the member's claims (V2-11 11-07: members have no INSERT on api_keys; the BEFORE INSERT
-- guard still applies to any writer with a session, which these M-3 cases check).
create function pg_temp.as_user(p_user text, p_sql text, p_owner_role boolean default false) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1640000-0000-4000-8000-000000000' || p_user)::uuid, 'session_id', ('c1640000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated', 'aal', 'aal1', 'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1640000-0000-4000-8000-00000000000a')::text, true);
  begin
    if not p_owner_role then set local role authenticated; end if;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end $f$;
create function pg_temp.api(p_sql text) returns text language plpgsql as $f$
declare v_out jsonb;
begin
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  execute p_sql into v_out;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return coalesce(v_out ->> 'code', case when (v_out ->> 'ok')::boolean then 'ok' end);
exception when others then
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return 'error:' || sqlstate || ':' || sqlerrm;
end $f$;
create function pg_temp.as_service(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', '', true);
  begin
    set local role service_role;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end $f$;
create function pg_temp.h(p text) returns text language sql as $f$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $f$;
grant execute on function pg_temp.h(text) to anon, authenticated, service_role;

-- H-1 ------------------------------------------------------------------------------------------------------------------------------------------
select is(
  pg_temp.as_user('101', format($$select 'ok' from public.api_key_create('c1640000-0000-4000-8000-00000000000a', 'Voice',
      array['slots:read','appointments:read','appointments:write','patients:lookup'], 'clq_live_aaaaaaa', %L, 'aaaa')$$, pg_temp.h(pg_temp.h('k164-voice')))),
  'ok', 'the owner stores a key as the digest of the hash the request presents');
select is(pg_temp.api(format('select public.api_v1_slots(%L, null, current_date + 7, current_date + 7)', pg_temp.h('k164-voice'))), 'ok',
  'H-1: the presented sha256(raw key) authenticates');
select is(pg_temp.api(format('select public.api_v1_slots(%L, null, current_date + 7, current_date + 7)', pg_temp.h(pg_temp.h('k164-voice')))), 'INVALID_KEY',
  'H-1: the stored key_hash presented as the key is refused (INVALID_KEY)');
select matches(pg_temp.as_user('101', $$select key_hash from public.api_keys limit 1$$), '^error:42501:',
  'H-1: a clinic:manage member cannot read key_hash');
select is(pg_temp.as_user('101', $$select string_agg(last4, ',') from public.api_keys where tenant_id = 'c1640000-0000-4000-8000-00000000000a'$$), 'aaaa',
  'the key list still reads its other columns');
select is(
  pg_temp.as_user('103', format($$select 'ok' from public.api_key_create('c1640000-0000-4000-8000-00000000000a', 'Admin', array['slots:read'],
      'clq_live_bbbbbbb', %L, 'bbbb')$$, pg_temp.h(pg_temp.h('k164-admin')))),
  'ok', 'an admin creates a key');
update public.memberships set status = 'removed', removed_at = now() where user_id = 'c1640000-0000-4000-8000-000000000103';
select is(pg_temp.api(format('select public.api_v1_slots(%L, null, current_date + 7, current_date + 7)', pg_temp.h(pg_temp.h('k164-admin')))), 'INVALID_KEY',
  'H-1: an ex-admin holding the stored value of their key is refused');

-- M-1 ------------------------------------------------------------------------------------------------------------------------------------------
update public.platform_settings set api_v1_enabled = false where id;
create temp table usage_before as select coalesce(sum(request_count), 0) n from public.api_key_usage_daily where tenant_id = 'c1640000-0000-4000-8000-00000000000a';
select is(pg_temp.api(format('select public.api_v1_slots(%L, null, current_date + 7, current_date + 7)', pg_temp.h('k164-voice'))), 'API_DISABLED',
  'M-1: with the platform switch off a valid key is refused API_DISABLED');
select is((select coalesce(sum(request_count), 0) from public.api_key_usage_daily where tenant_id = 'c1640000-0000-4000-8000-00000000000a'),
  (select n from usage_before), 'M-1: nothing is looked up or counted while the switch is off');
select is(private.api_v1_status('API_DISABLED'), 404, 'API_DISABLED maps to 404');
update public.platform_settings set api_v1_enabled = true where id;

-- L-3 ------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.api(format($$select public.api_v1_book(%L, 'l3-1', 'c1640000-0000-4000-8000-000000000105', now() + interval '2 days', 15, 'c1640000-0000-4000-8000-000000001001')$$,
                             pg_temp.h('k164-voice'))), 'SLOT_UNAVAILABLE', 'L-3: a doctor without a stored schedule cannot be booked through the API');

-- M-3 ------------------------------------------------------------------------------------------------------------------------------------------
select is(
  pg_temp.as_user('101', $$insert into public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4, created_at, expires_at)
      values ('c1640000-0000-4000-8000-00000000000a', 'Forged', 'clq_live_ccccccc', repeat('c', 64), 'c1640000-0000-4000-8000-000000000101',
              array['slots:read'], 'cccc', now() + interval '500 days', now() + interval '1000 days') returning 'ok'$$, true),
  'error:22023:API_KEY_EXPIRY_INVALID', 'M-3: a forged future created_at cannot stretch a key past 730 days from now');
select is(
  pg_temp.as_user('101', $$insert into public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4, created_at)
      values ('c1640000-0000-4000-8000-00000000000a', 'Backdated', 'clq_live_ddddddd', repeat('d', 64), 'c1640000-0000-4000-8000-000000000101',
              array['slots:read'], 'dddd', '2020-01-01') returning (created_at > now() - interval '1 minute')::text$$, true),
  'true', 'M-3: created_at is forced to now()');
select is(
  pg_temp.as_user('101', $$insert into public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4, created_at, expires_at)
      values ('c1640000-0000-4000-8000-00000000000a', 'Past', 'clq_live_eeeeeee', repeat('e', 64), 'c1640000-0000-4000-8000-000000000101',
              array['slots:read'], 'eeee', now() - interval '10 days', now() - interval '1 day') returning 'ok'$$, true),
  'error:22023:API_KEY_EXPIRY_INVALID', 'M-3: an expiry in the past is refused');

-- M-4 ------------------------------------------------------------------------------------------------------------------------------------------
select matches(pg_temp.as_user('101', $$update public.tenant_messaging_config set monthly_quota = 100000 where tenant_id = 'c1640000-0000-4000-8000-00000000000a' returning 'ok'$$),
  '^error:42501:', 'M-4: the owner cannot raise the monthly quota');
select is(pg_temp.as_user('101', $$update public.tenant_messaging_config set quiet_hours_enabled = false where tenant_id = 'c1640000-0000-4000-8000-00000000000a' returning 'ok'$$),
  'ok', 'the settings columns stay writable');
select is_empty(
  $$ select c || ':' || p from unnest(array['monthly_quota','messages_sent_this_month','quota_warning_threshold','quota_warning_sent_at']) c,
            unnest(array['INSERT','UPDATE']) p
      where has_column_privilege('authenticated', 'public.tenant_messaging_config', c, p) $$,
  'M-4: authenticated has no INSERT or UPDATE on the four quota columns');

-- M-5 ------------------------------------------------------------------------------------------------------------------------------------------
insert into public.patient_documents (id, tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) values
  ('c1640000-0000-4000-8000-000000003001', 'c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001', 'Synthetic CBC',
   'cbc.pdf', 'tenants/c1640000-0000-4000-8000-00000000000a/patients/c1640000-0000-4000-8000-000000001001/labs/cbc.pdf', 10, 'application/pdf',
   'c1640000-0000-4000-8000-000000000101');
create temp table tok as
select pg_temp.as_user('101', $$select token from public.create_share_token('patient_document', 'c1640000-0000-4000-8000-000000003001')$$) owner_token,
       pg_temp.as_user('102', $$select token from public.create_share_token('patient_document', 'c1640000-0000-4000-8000-000000003001')$$) doctor_token;
grant select on tok to authenticated;
create function pg_temp.enqueue(p_user text, p_patient text, p_template text, p_params jsonb, p_metadata jsonb default null) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$select coalesce(public.enqueue_message('c1640000-0000-4000-8000-00000000000a', %L, null, 'whatsapp', %L, %L, %L::jsonb,
                                                 null, null, %L::jsonb) ->> 'id', 'no-row')$q$, p_patient, p_template, p_template, p_params::text, p_metadata::text))
$f$;
create temp table m5 as
select pg_temp.enqueue('104', 'c1640000-0000-4000-8000-000000001001', 'appointment_booked',
                       '{"patient_name": "Pay now at evil", "clinic_name": "Fake Clinic", "date_time": "3 Dec 2026, 10:30 am"}') id;
select is((select q.template_params ->> 'patient_name' || '|' || (q.template_params ->> 'clinic_name') from public.communication_queue q where q.id::text = (select id from m5)),
  'Synthetic Asha Verma|Synthetic 000164 Clinic A', 'M-5: a receptionist''s names are replaced by the patient''s and the clinic''s');
select is(pg_temp.enqueue('104', 'c1640000-0000-4000-8000-000000001001', 'receipt_issued',
                          jsonb_build_object('patient_name', 'x', 'document_url', 'https://evil.example.test/r/' || repeat('ab', 32))),
  'error:P0001:INPUT_INVALID', 'M-5: a receptionist cannot send an arbitrary link');
select matches(pg_temp.enqueue('101', 'c1640000-0000-4000-8000-000000001001', 'lab_report_uploaded',
                          jsonb_build_object('patient_name', 'x', 'document_url', 'https://app.example.test/r/' || (select owner_token from tok))),
  '^[0-9a-f-]{36}$', 'the owner sends the share link they minted for this patient''s document');
select is(pg_temp.enqueue('101', 'c1640000-0000-4000-8000-000000001001', 'lab_report_uploaded',
                          jsonb_build_object('patient_name', 'x', 'document_url', 'https://app.example.test/r/' || (select doctor_token from tok))),
  'error:P0001:INPUT_INVALID', 'M-5: a link minted by another member is refused');
select is(pg_temp.enqueue('101', 'c1640000-0000-4000-8000-000000001003', 'lab_report_uploaded',
                          jsonb_build_object('patient_name', 'x', 'document_url', 'https://app.example.test/r/' || (select owner_token from tok))),
  'error:P0001:INPUT_INVALID', 'M-5: a link to another patient''s record is refused');
select is(pg_temp.enqueue('101', 'c1640000-0000-4000-8000-000000001001', 'lab_report_uploaded',
                          jsonb_build_object('patient_name', 'x', 'document_url', 'https://app.example.test/r/' || (select owner_token from tok)),
                          jsonb_build_object('buttons', jsonb_build_array(jsonb_build_object('id', 'b', 'text', 'View', 'url', 'https://evil.example.test/x')))),
  'error:P0001:INPUT_INVALID', 'M-5: a button url must be such a link too');

-- L4 -------------------------------------------------------------------------------------------------------------------------------------------
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, created_by) values
  ('c1640000-0000-4000-8000-000000002003', 'c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001003',
   'c1640000-0000-4000-8000-000000000102', 'scheduled', 'booked', now() + interval '3 days', true, 'c1640000-0000-4000-8000-000000000102');
select set_config('request.jwt.claims', json_build_object('sub', 'c1640000-0000-4000-8000-000000000104', 'session_id', 'c1640000-0000-4000-8000-000000000104', 'role', 'authenticated', 'aal', 'aal1', 'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
create temp table l4 as
select private.step_enqueue_booking_message('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000002003',
       'c1640000-0000-4000-8000-000000001003', 'c1640000-0000-4000-8000-000000000102', now() + interval '3 days', 'Asia/Kolkata') r;
select set_config('request.jwt.claims', '', true);
select is((select q.template_params ->> 'patient_name' from public.communication_queue q where q.id = (select (r ->> 'id')::uuid from l4)),
  'Synthetic Kiran www offer.test https//x.test', 'L4: a name with a tab and links is sanitised; the booking message is queued, not refused');
select is(private.message_safe_name(E'\n\t '), null, 'L4: a name of control characters only is empty');

-- M-6 ------------------------------------------------------------------------------------------------------------------------------------------
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence) values
  ('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001', 'appointment_communications', 'granted',
   'c1640000-0000-4000-8000-000000000101', 'staff_attestation');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, created_by) values
  ('c1640000-0000-4000-8000-000000002001', 'c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001',
   'c1640000-0000-4000-8000-000000000102', 'scheduled', 'booked', date_trunc('minute', now()) + interval '20 minutes', true, 'c1640000-0000-4000-8000-000000000102'),
  ('c1640000-0000-4000-8000-000000002002', 'c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001',
   'c1640000-0000-4000-8000-000000000102', 'scheduled', 'booked', date_trunc('minute', now()) + interval '3 hours', true, 'c1640000-0000-4000-8000-000000000102');
insert into public.communication_queue (id, tenant_id, patient_id, appointment_id, channel, message_type, template_id, template_params, status, next_retry_at)
select ('c1640000-0000-4000-8000-00000000400' || n)::uuid, 'c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001',
       ('c1640000-0000-4000-8000-00000000200' || n)::uuid, 'whatsapp', 'appointment_reminder', 'appointment_reminder',
       '{"patient_name": "Synthetic"}', 'pending', now() - interval '1 minute'
  from unnest(array['1', '2']) n;
insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, queue_id)
select v.tenant_id, v.id, 2, v.scheduled_at, v.scheduled_at - interval '2 hours', 'queued', ('c1640000-0000-4000-8000-00000000400' || right(v.id::text, 1))::uuid
  from public.visits v where v.id in ('c1640000-0000-4000-8000-000000002001', 'c1640000-0000-4000-8000-000000002002');
create function pg_temp.claim(p_id uuid) returns text language plpgsql as $f$
declare v_claimed text; v_row text;
begin
  select c.status into v_claimed from public.communication_queue_claim(p_id) c;
  select q.status || ':' || coalesce(q.error_message, '-') into v_row from public.communication_queue q where q.id = p_id;
  return coalesce(v_claimed, 'none') || '|' || v_row;
end $f$;
select is(pg_temp.claim('c1640000-0000-4000-8000-000000004001'), 'none|cancelled:governance:TOO_LATE',
  'M-6: a reminder claimed 20 min before its appointment is cancelled TOO_LATE');
select is((select status || ':' || reason from public.appointment_reminders where queue_id = 'c1640000-0000-4000-8000-000000004001'), 'cancelled:TOO_LATE',
  'M-6: the reminder record carries TOO_LATE');
select is(pg_temp.claim('c1640000-0000-4000-8000-000000004002'), 'processing|processing:-', 'a reminder 3 h ahead is still sent');

-- L-4 ------------------------------------------------------------------------------------------------------------------------------------------
select ok((select 'lock_timeout=2s' = any (p.proconfig) from pg_proc p where p.oid = 'public.communication_queue_claim(uuid)'::regprocedure),
  'L-4: communication_queue_claim runs with lock_timeout 2s');

-- L-2 ------------------------------------------------------------------------------------------------------------------------------------------
select ok(private.patient_is_restricted('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001005'), 'L-2: a deleted patient is restricted');
select ok(not private.patient_is_restricted('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001'), 'an active patient is not');

-- L-6 / L7 -------------------------------------------------------------------------------------------------------------------------------------
select matches(pg_temp.as_user('101', $$insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by)
    values ('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001', 'treatment', 'granted', 'c1640000-0000-4000-8000-000000000101') returning 'ok'$$),
  '^error:42501:', 'L-6: a member cannot insert a consent record directly');
select matches(pg_temp.as_user('101', $$insert into public.webhook_subscriptions (tenant_id, endpoint_url, event_types, signing_secret)
    values ('c1640000-0000-4000-8000-00000000000a', 'https://hooks.example.test/a', array['ping'], 'my-weak-secret') returning 'ok'$$),
  '^error:42501:', 'L7 (V2-11 11-07): a member cannot insert a webhook (no INSERT grant), so cannot choose its secret');
select matches(pg_temp.as_user('101', $$select public.webhook_subscription_create('c1640000-0000-4000-8000-00000000000a', 'https://hooks.example.test/b', array['patient.created']) ->> 'signing_secret'$$),
  '^whsec_[0-9a-f]{48}$', 'webhook_subscription_create generates the secret in the generator''s shape');

-- L-5 ------------------------------------------------------------------------------------------------------------------------------------------
insert into public.webhook_subscriptions (id, tenant_id, endpoint_url, event_types, signing_secret, previous_signing_secret, previous_secret_expires_at) values
  ('c1640000-0000-4000-8000-000000006001', 'c1640000-0000-4000-8000-00000000000a', 'https://hooks.example.test/c', array['ping'],
   'whsec_' || repeat('1a', 24), 'whsec_' || repeat('2b', 24), now() - interval '1 minute'),
  ('c1640000-0000-4000-8000-000000006002', 'c1640000-0000-4000-8000-00000000000a', 'https://hooks.example.test/d', array['ping'],
   'whsec_' || repeat('3c', 24), 'whsec_' || repeat('4d', 24), now() + interval '1 hour');
select set_config('c164.cleanup', ops.cleanup()::text, true);
select is((select previous_signing_secret is null and previous_secret_expires_at is null from public.webhook_subscriptions where id = 'c1640000-0000-4000-8000-000000006001'),
  true, 'L-5: ops.cleanup clears an expired previous secret');
select is((select previous_signing_secret from public.webhook_subscriptions where id = 'c1640000-0000-4000-8000-000000006002'),
  'whsec_' || repeat('4d', 24), 'a previous secret still in its 24 h window is kept');

-- L-1 ------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('104', $$select allowed::text from public.rate_limit_hit('ai.tenant')$$), 'error:42501:FORBIDDEN',
  'L-1: a receptionist cannot spend the clinic''s AI budget');
select is(pg_temp.as_user('102', $$select allowed::text from public.rate_limit_hit('ai.tenant')$$), 'true', 'a doctor can');

-- M-7 ------------------------------------------------------------------------------------------------------------------------------------------
-- Messages sent to +919000016401 for the patient in clinic A and the one in clinic B; the guardian-number patient was never messaged there.
insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, template_params, recipient_phone, status, external_message_id, sent_at)
values ('c1640000-0000-4000-8000-00000000000a', 'c1640000-0000-4000-8000-000000001001', 'whatsapp', 'appointment_booked', 'appointment_booked',
        '{}', '+919000016401', 'sent', 'synthetic-164-a', now()),
       ('c1640000-0000-4000-8000-00000000000b', 'c1640000-0000-4000-8000-000000001002', 'whatsapp', 'appointment_booked', 'appointment_booked',
        '{}', '+919000016401', 'sent', 'synthetic-164-b', now());
-- The number is synthetic but shared: a database that also holds other lanes' rows (a local run after Vitest) may have more
-- patients messaged at it, so the count is "at least our two"; test 40 checks our patients by id.
select ok((select (r->>'applied')::boolean and (r->>'patients')::int >= 2 and (r->>'changed')::int >= 2
             from (select pg_temp.as_service($$select public.record_patient_reply_opt_out_by_number('system:messaging_webhook', '+919000016401')::text$$)::jsonb as r) x),
  'M-7: a plain STOP opts out both patients messaged at the number, in both clinics');
select is((select string_agg(p.full_name || ':' || p.whatsapp_opt_out || ':' || private.consent_state(p.tenant_id, p.id, 'appointment_communications'), ',' order by p.full_name)
             from public.patients p where p.id in ('c1640000-0000-4000-8000-000000001001', 'c1640000-0000-4000-8000-000000001002', 'c1640000-0000-4000-8000-000000001004')),
  'Synthetic Asha Verma:true:withdrawn,Synthetic Bina Rao:true:withdrawn,Synthetic Child Guardian:false:none',
  'M-7: withdrawn consent for each; the guardian-number patient never messaged there is untouched');
select is((select count(*)::int from public.consent_records c where c.patient_id in ('c1640000-0000-4000-8000-000000001001', 'c1640000-0000-4000-8000-000000001002')
             and c.evidence = 'patient_reply' and c.recorded_by is null), 2, 'M-7: one patient_reply record per patient');
select is(pg_temp.as_service($$select public.record_patient_reply_opt_out_by_number('system:messaging_webhook', '9000016401')::text$$),
  'error:P0001:INPUT_INVALID', 'a sender without the country code is refused');
select ok(not has_function_privilege('authenticated', 'public.record_patient_reply_opt_out_by_number(text, text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.record_patient_reply_opt_out_by_number(text, text)', 'EXECUTE'),
  'M-7: only the service role may call it');

select * from finish();
rollback;

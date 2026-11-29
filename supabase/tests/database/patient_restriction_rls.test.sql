-- patient_restriction_rls.test.sql — V2-13 13-02 (migration 000173; P1-17, D-4, D-5).
--   1. each role x each patient-linked table: a restricted patient's rows are invisible to admin, doctor, receptionist and nurse, and
--      visible to the owner; an unrestricted patient's rows stay visible (control).
--   2. reads: search_patients and find_patient_duplicates exclude the restricted patient for non-owners (search: the owner still finds
--      them); api_v1_patient_lookup is covered in api_v1.test.sql (same exclusion clause).
--   3. writes refused with PATIENT_RESTRICTED for every actor, the owner included: a member's patient edit, a new visit (system path),
--      a clinical note; an unrestricted patient's writes pass (control).
--   4. messages: private.message_governance blocks PATIENT_RESTRICTED; no webhook is queued about the patient.
--   5. fails-without (High: restricted patient visible): with the visits SELECT policy put back to its 000057 form inside a rolled-back
--      subtransaction, the doctor reads the restricted patient's visit; restored by the rollback.
-- The file rolls back. Synthetic data only.
begin;
select plan(33);

insert into auth.users (id, email) values
  ('d7d00000-0000-4000-8000-000000000101', 'd7d-owner-a@example.test'),
  ('d7d00000-0000-4000-8000-000000000102', 'd7d-admin-a@example.test'),
  ('d7d00000-0000-4000-8000-000000000103', 'd7d-doctor-a@example.test'),
  ('d7d00000-0000-4000-8000-000000000104', 'd7d-receptionist-a@example.test'),
  ('d7d00000-0000-4000-8000-000000000105', 'd7d-nurse-a@example.test');
insert into public.tenants (id, name, timezone) values ('d7d00000-0000-4000-8000-00000000000a', 'Synthetic 000173 Restriction A', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'd7d00000-0000-4000-8000-00000000000a' and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('d7d00000-0000-4000-8000-000000000101', 'd7d00000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('d7d00000-0000-4000-8000-000000000102', 'd7d00000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('d7d00000-0000-4000-8000-000000000103', 'd7d00000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('d7d00000-0000-4000-8000-000000000104', 'd7d00000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('d7d00000-0000-4000-8000-000000000105', 'd7d00000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A');
-- R: restricted; N: not.
insert into public.patients (id, tenant_id, full_name, phone, created_by, date_of_birth) values
  ('d7d00000-0000-4000-8000-000000001001', 'd7d00000-0000-4000-8000-00000000000a', 'Synthetic Restrictedperson', '+919000017301', 'd7d00000-0000-4000-8000-000000000101', '1980-01-01'),
  ('d7d00000-0000-4000-8000-000000001002', 'd7d00000-0000-4000-8000-00000000000a', 'Synthetic Visibleperson', '+919000017302', 'd7d00000-0000-4000-8000-000000000101', '1980-01-01');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by, status, scheduled_at) values
  ('d7d00000-0000-4000-8000-000000003001', 'd7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', 'd7d00000-0000-4000-8000-000000000103', 'scheduled', 'd7d00000-0000-4000-8000-000000000101', 'booked', now() + interval '1 day'),
  ('d7d00000-0000-4000-8000-000000003002', 'd7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001002', 'd7d00000-0000-4000-8000-000000000103', 'scheduled', 'd7d00000-0000-4000-8000-000000000101', 'booked', now() + interval '2 days');
-- clinical_notes rows come with the visits (000108 trigger).
insert into public.invoices (tenant_id, visit_id, patient_id, invoice_number) values
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000003001', 'd7d00000-0000-4000-8000-000000001001', 'D7D-0001'),
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000003002', 'd7d00000-0000-4000-8000-000000001002', 'D7D-0002');
insert into public.patient_documents (tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) values
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', 'Synthetic report', 'r.pdf',
   'tenants/d7d00000-0000-4000-8000-00000000000a/patients/d7d00000-0000-4000-8000-000000001001/labs/r.pdf', 10, 'application/pdf', 'd7d00000-0000-4000-8000-000000000101'),
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001002', 'Synthetic report', 'r.pdf',
   'tenants/d7d00000-0000-4000-8000-00000000000a/patients/d7d00000-0000-4000-8000-000000001002/labs/r.pdf', 10, 'application/pdf', 'd7d00000-0000-4000-8000-000000000101');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by) values
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', 'treatment', 'granted', 'd7d00000-0000-4000-8000-000000000101'),
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001002', 'treatment', 'granted', 'd7d00000-0000-4000-8000-000000000101');
insert into public.privacy_requests (tenant_id, patient_id, kind, requested_by, due_at) values
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', 'erasure', 'd7d00000-0000-4000-8000-000000000104', now() + interval '30 days'),
  ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001002', 'access', 'd7d00000-0000-4000-8000-000000000104', now() + interval '30 days');
-- The restriction (as the decide command does it).
select private.restrict_patient('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', null, 'Synthetic reason', 'd7d00000-0000-4000-8000-000000000101');

create function pg_temp.as_user(p_user text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'd7d00000-0000-4000-8000-00000000000a')::text, true);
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
-- "R/N": rows of the restricted and of the visible patient the user reads in a table.
create function pg_temp.seen(p_user text, p_table text, p_col text) returns text language sql as $f$
  select pg_temp.as_user(p_user, format(
    $q$select (select count(*) from public.%1$I where %2$I in (select id from (values ('d7d00000-0000-4000-8000-000000001001'::uuid), ('d7d00000-0000-4000-8000-000000003001'::uuid)) v(id)))
              || '/' ||
              (select count(*) from public.%1$I where %2$I in (select id from (values ('d7d00000-0000-4000-8000-000000001002'::uuid), ('d7d00000-0000-4000-8000-000000003002'::uuid)) v(id)))$q$,
    p_table, p_col))
$f$;

-- 1. Visibility ----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.seen(u.id, t.tab, t.col), case when u.role = 'owner' then '1/1' else t.other end,
          u.role || ' x ' || t.tab || ': ' || case when u.role = 'owner' then 'the owner sees both patients' else 'the restricted patient is hidden' end)
  from (values ('d7d00000-0000-4000-8000-000000000101', 'owner'), ('d7d00000-0000-4000-8000-000000000102', 'admin'),
               ('d7d00000-0000-4000-8000-000000000103', 'doctor'), ('d7d00000-0000-4000-8000-000000000104', 'receptionist'),
               ('d7d00000-0000-4000-8000-000000000105', 'nurse')) u(id, role)
  cross join (values ('patients', 'id', '0/1'), ('visits', 'id', '0/1'), ('invoices', 'visit_id', null), ('clinical_notes', 'visit_id', null),
                     ('patient_documents', 'patient_id', null), ('privacy_requests', 'patient_id', null)) t(tab, col, other)
 where (u.role = 'owner' and t.tab in ('patients', 'visits', 'clinical_notes', 'invoices', 'patient_documents', 'privacy_requests'))
    or (u.role <> 'owner' and t.tab in ('patients', 'visits'))
 order by u.role, t.tab;
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000103', 'clinical_notes', 'visit_id'), '0/1', 'doctor x clinical_notes: hidden');
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000103', 'patient_documents', 'patient_id'), '0/1', 'doctor x patient_documents: hidden');
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000104', 'invoices', 'visit_id'), '0/1', 'receptionist x invoices: hidden');
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000104', 'privacy_requests', 'patient_id'), '0/1', 'receptionist x privacy_requests: hidden');
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000102', 'invoices', 'visit_id'), '0/1', 'admin x invoices: hidden');
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000103', $$select count(*)::text from public.consent_records where patient_id = 'd7d00000-0000-4000-8000-000000001001'$$),
  '0', 'doctor x consent_records: hidden');

-- 2. Reads -------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000104', $$select count(*)::text from public.search_patients('Synthetic Restrictedperson', 10)$$),
  '0', 'search: the receptionist does not find the restricted patient');
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000101', $$select count(*)::text from public.search_patients('Synthetic Restrictedperson', 10)$$),
  '1', 'search: the owner does');
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000104', $$select count(*)::text from public.find_patient_duplicates('Synthetic Restrictedperson', '+919000017301', null, null)$$),
  '0', 'find_patient_duplicates excludes the restricted patient');

-- 3. Writes ------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000101',
  $$update public.patients set full_name = 'Synthetic Changed' where id = 'd7d00000-0000-4000-8000-000000001001' returning 1$$),
  'error:P0001:PATIENT_RESTRICTED', 'the owner cannot edit a restricted patient (read-only)');
select is(pg_temp.as_user('d7d00000-0000-4000-8000-000000000101',
  $$update public.patients set full_name = 'Synthetic Visible Changed' where id = 'd7d00000-0000-4000-8000-000000001002' returning 1$$),
  '1', 'control: the owner edits an unrestricted patient');
select throws_ok($$insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, created_by)
                   values ('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001', 'd7d00000-0000-4000-8000-000000000103', 'walk_in', 'd7d00000-0000-4000-8000-000000000101')$$,
  'P0001', 'PATIENT_RESTRICTED', 'no actor (here postgres, as every definer command and system path) adds a visit for a restricted patient');
select throws_ok($$update public.clinical_notes set clinical_notes = 'x' where visit_id = 'd7d00000-0000-4000-8000-000000003001'$$,
  'P0001', 'PATIENT_RESTRICTED', 'nor changes a note of their visit');
select throws_ok($$update public.invoices set discount = 0 where visit_id = 'd7d00000-0000-4000-8000-000000003001'$$,
  'P0001', 'PATIENT_RESTRICTED', 'nor their invoice');
select lives_ok($$update public.clinical_notes set clinical_notes = 'x' where visit_id = 'd7d00000-0000-4000-8000-000000003002'$$,
  'control: an unrestricted patient''s note changes');

-- 4. Messages and webhooks -------------------------------------------------------------------------------------------------------------------------
select is((select decision || ':' || reason from private.message_governance('d7d00000-0000-4000-8000-00000000000a', 'd7d00000-0000-4000-8000-000000001001',
                                                                            null, 'appointment_booked', 'whatsapp', now())),
  'block:PATIENT_RESTRICTED', 'governance blocks every message to a restricted patient');
select is((private.enqueue_webhook_internal('d7d00000-0000-4000-8000-00000000000a', 'appointment.cancelled',
                                            jsonb_build_object('appointment_id', 'd7d00000-0000-4000-8000-000000003001'), 'd7d:k') ->> 'skipped'),
  'PATIENT_RESTRICTED', 'no webhook is queued about a restricted patient''s appointment');

-- 5. Fails-without (High: restricted patient visible) -----------------------------------------------------------------------------------------
create function pg_temp.without_policy() returns text language plpgsql as $f$
declare v text;
begin
  begin
    alter policy visits_select on public.visits using (tenant_id in (select authz.tenant_ids_with('appointments:view')));
    v := pg_temp.seen('d7d00000-0000-4000-8000-000000000103', 'visits', 'id');
    raise exception 'rollback' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  return v;
end;
$f$;
select is(pg_temp.without_policy(), '1/1', 'fails-without: with the visits policy reverted, the doctor reads the restricted patient''s visit');
select is(pg_temp.seen('d7d00000-0000-4000-8000-000000000103', 'visits', 'id'), '0/1', '... restored by the rollback: hidden again');

select * from finish();
rollback;

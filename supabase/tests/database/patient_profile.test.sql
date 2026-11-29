-- patient_profile.test.sql — V2-11 11-02 (D-3, D-4, D-5; migration 000152; threats T-11-02 profile/history/documents, T-11-09 voided documents' links).
-- public.patient_profile, public.patient_history_page, public.patient_documents_page, public.void_patient_document, private.share_token_document_live.
--   1. grants and shape: the reads INVOKER, the command DEFINER with lock_timeout, EXECUTE for authenticated only;
--   2. who answers: another clinic, a forged tenant, no session get NULL; clinic B's rows never reach clinic A;
--   3. role matrix per part: receptionist and admin no clinical fields (allergies, notes, diagnoses), no documents; nurse clinical but no prescription;
--      doctor clinical and prescription, only the bills of their own visits; counts per permission;
--   4. patient.view: written once with p_record_view true, never with false;
--   5. history: filters type / doctor / from / to in clinic days, refusals, keyset walk;
--   6. documents: labs:view only; a voided document listed with when, who and why;
--   7. void: reason required, another clinic, a role without labs:edit, every share link revoked (resolve answers "revoked"), replay by request id,
--      a second void refused, the row and the file kept, no new link for a voided document, the audit row carries no reason text.
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(67);

insert into auth.users (id, email) values
  ('c1520000-0000-4000-8000-000000000101', 'c152-owner-a@example.test'),
  ('c1520000-0000-4000-8000-000000000102', 'c152-doctor1-a@example.test'),
  ('c1520000-0000-4000-8000-000000000103', 'c152-doctor2-a@example.test'),
  ('c1520000-0000-4000-8000-000000000104', 'c152-receptionist-a@example.test'),
  ('c1520000-0000-4000-8000-000000000105', 'c152-nurse-a@example.test'),
  ('c1520000-0000-4000-8000-000000000106', 'c152-admin-a@example.test'),
  ('c1520000-0000-4000-8000-000000000201', 'c152-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1520000-0000-4000-8000-00000000000a', 'Synthetic 000152 Clinic A', 'Asia/Kolkata'),
  ('c1520000-0000-4000-8000-00000000000b', 'Synthetic 000152 Clinic B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-00000000000b')
   and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name, qualifications) values
  ('c1520000-0000-4000-8000-000000000101', 'c1520000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A', null),
  ('c1520000-0000-4000-8000-000000000102', 'c1520000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor One', 'MBBS'),
  ('c1520000-0000-4000-8000-000000000103', 'c1520000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Two', null),
  ('c1520000-0000-4000-8000-000000000104', 'c1520000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A', null),
  ('c1520000-0000-4000-8000-000000000105', 'c1520000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A', null),
  ('c1520000-0000-4000-8000-000000000106', 'c1520000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A', null),
  ('c1520000-0000-4000-8000-000000000201', 'c1520000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B', null);
insert into public.patients (id, tenant_id, full_name, phone, allergies, chronic_conditions, is_deleted, created_by) values
  ('c1520000-0000-4000-8000-000000001001', 'c1520000-0000-4000-8000-00000000000a', 'Synthetic Prof Asha', '+919000015201', '{Synthetic Sulfa}', '{Synthetic Asthma}', false, 'c1520000-0000-4000-8000-000000000101'),
  ('c1520000-0000-4000-8000-000000001002', 'c1520000-0000-4000-8000-00000000000a', 'Synthetic Prof Deleted', '+919000015202', null, '{}', true, 'c1520000-0000-4000-8000-000000000101'),
  ('c1520000-0000-4000-8000-000000001101', 'c1520000-0000-4000-8000-00000000000b', 'Synthetic Prof Other', '+919000015203', null, '{}', false, 'c1520000-0000-4000-8000-000000000201');
-- Visits of patient 1001 (IST clinic days): 2001 walk-in 1 June doctor one; 2002 scheduled 5 June doctor two; 2003 walk-in 10 June doctor one. 2101 of B.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, specialty, reason_for_visit, created_by, created_at) values
  ('c1520000-0000-4000-8000-000000002001', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'c1520000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'general_physician', 'Synthetic fever', 'c1520000-0000-4000-8000-000000000104', '2026-06-01 09:00+05:30'),
  ('c1520000-0000-4000-8000-000000002002', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'c1520000-0000-4000-8000-000000000103', 'scheduled', 'cancelled', 'general_physician', null, 'c1520000-0000-4000-8000-000000000104', '2026-06-05 10:00+05:30'),
  ('c1520000-0000-4000-8000-000000002003', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'c1520000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'general_physician', null, 'c1520000-0000-4000-8000-000000000104', '2026-06-10 00:10+05:30'),
  ('c1520000-0000-4000-8000-000000002101', 'c1520000-0000-4000-8000-00000000000b', 'c1520000-0000-4000-8000-000000001101', 'c1520000-0000-4000-8000-000000000201', 'walk_in', 'completed', 'general_physician', null, 'c1520000-0000-4000-8000-000000000201', '2026-06-02 10:00+05:30');
update public.clinical_notes set clinical_notes = 'Synthetic note Kappa' where visit_id = 'c1520000-0000-4000-8000-000000002001';
insert into public.consultation_diagnoses (tenant_id, visit_id, patient_id, diagnosis_name) values
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000002001', 'c1520000-0000-4000-8000-000000001001', 'Synthetic Viral Fever');
insert into public.prescriptions (id, tenant_id, visit_id, patient_id, doctor_id, version, status, letterhead_mode, signed_at) values
  ('c1520000-0000-4000-8000-000000006001', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000002001', 'c1520000-0000-4000-8000-000000001001', 'c1520000-0000-4000-8000-000000000102', 1, 'active', 'blank_paper', '2026-06-01 09:20+05:30');
insert into public.prescription_items (tenant_id, prescription_id, medicine_name, dosage, duration) values
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000006001', 'Synthetic Med P', '1-0-1', '3 days');
-- Bills: 3001 on 2001 (doctor one's visit); 3002 on 2002 (doctor two's).
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status) values
  ('c1520000-0000-4000-8000-000000003001', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000002001', 'c1520000-0000-4000-8000-000000001001', 'INV-C152-1', 500, 500, 'issued'),
  ('c1520000-0000-4000-8000-000000003002', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000002002', 'c1520000-0000-4000-8000-000000001001', 'INV-C152-2', 300, 300, 'issued');
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by) values
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000003001', 200, 'cash', 'c1520000-0000-4000-8000-000000000104');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, recorded_at) values
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'treatment', 'granted', 'c1520000-0000-4000-8000-000000000104', '2026-06-01 08:00+05:30'),
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'treatment', 'withdrawn', 'c1520000-0000-4000-8000-000000000104', '2026-06-02 08:00+05:30');
-- Documents: 5001, 5002 of patient 1001 (A); 5101 of B.
insert into public.patient_documents (id, tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by, created_at) values
  ('c1520000-0000-4000-8000-000000005001', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'Synthetic CBC', 'cbc.pdf',
   'tenants/c1520000-0000-4000-8000-00000000000a/patients/c1520000-0000-4000-8000-000000001001/labs/c1520000-0000-4000-8000-000000005001.pdf', 10, 'application/pdf', 'c1520000-0000-4000-8000-000000000102', '2026-06-01 10:00+05:30'),
  ('c1520000-0000-4000-8000-000000005002', 'c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001', 'Synthetic X-ray', 'xray.png',
   'tenants/c1520000-0000-4000-8000-00000000000a/patients/c1520000-0000-4000-8000-000000001001/labs/c1520000-0000-4000-8000-000000005002.png', 10, 'image/png', 'c1520000-0000-4000-8000-000000000105', '2026-06-02 10:00+05:30'),
  ('c1520000-0000-4000-8000-000000005101', 'c1520000-0000-4000-8000-00000000000b', 'c1520000-0000-4000-8000-000000001101', 'Synthetic B doc', 'b.pdf',
   'tenants/c1520000-0000-4000-8000-00000000000b/patients/c1520000-0000-4000-8000-000000001101/labs/c1520000-0000-4000-8000-000000005101.pdf', 10, 'application/pdf', 'c1520000-0000-4000-8000-000000000201', '2026-06-02 10:00+05:30');
-- Share links of 5001: two live, one already revoked; one of 5002 (must stay live after 5001's void).
insert into public.document_share_tokens (tenant_id, document_id, resource_type, resource_id, token_hash, created_by, revoked_at) values
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000005001', 'patient_document', 'c1520000-0000-4000-8000-000000005001',
   public.share_token_hash('c152-synthetic-document-token-5001-number-one-0001'), 'c1520000-0000-4000-8000-000000000102', null),
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000005001', 'patient_document', null,
   public.share_token_hash('c152-synthetic-document-token-5001-number-two-0002'), 'c1520000-0000-4000-8000-000000000102', null),
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000005001', 'patient_document', 'c1520000-0000-4000-8000-000000005001',
   public.share_token_hash('c152-synthetic-document-token-5001-revoked-ok-0003'), 'c1520000-0000-4000-8000-000000000102', '2026-06-03 10:00+05:30'),
  ('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000005002', 'patient_document', 'c1520000-0000-4000-8000-000000005002',
   public.share_token_hash('c152-synthetic-document-token-5002-number-one-0004'), 'c1520000-0000-4000-8000-000000000102', null);

create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  if p_user = 'anon' then
    perform set_config('request.jwt.claims', '', true);
  elsif p_user is not null then
    perform set_config('request.jwt.claims', json_build_object('sub', ('c1520000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  else
    perform set_config('request.jwt.claims', '', true);
  end if;
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1520000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
  begin
    if p_user = 'anon' then set local role anon; else set local role authenticated; end if;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
create function pg_temp.tid(p text) returns uuid language sql as $f$ select ('c1520000-0000-4000-8000-00000000000' || p)::uuid $f$;
create function pg_temp.pid(p text) returns uuid language sql as $f$ select ('c1520000-0000-4000-8000-00000000' || p)::uuid $f$;
create function pg_temp.prof(p_user text, p_patient text default '1001', p_view boolean default false, p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.patient_profile(%L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), pg_temp.pid(p_patient), p_view), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.hist(p_user text, p_filters jsonb default '{}'::jsonb, p_cursor jsonb default null, p_limit integer default 20,
                             p_patient text default '1001', p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.patient_history_page(%L, %L, %L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), pg_temp.pid(p_patient), p_filters, p_cursor, p_limit), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.docs(p_user text, p_patient text default '1001', p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.patient_documents_page(%L, %L, null, 20)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), pg_temp.pid(p_patient)), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.void(p_user text, p_doc text, p_reason text, p_request uuid, p_tenant text default 'a', p_active text default 'a') returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.void_patient_document(%L, %L, %L, %L)::text $q$,
         pg_temp.tid(p_tenant), pg_temp.pid(p_doc), p_reason, p_request), p_active)
$f$;
create function pg_temp.resolve(p_token text) returns text language sql as $f$
  select pg_temp.as_user('anon', format($q$ select public.resolve_share_token(%L, array['patient_document']) ->> 'status' $q$, p_token))
$f$;
create function pg_temp.ids(j jsonb) returns text language sql as $f$
  select coalesce(string_agg(right(e ->> 'id', 4), ',' order by ord), '') from jsonb_array_elements(j -> 'rows') with ordinality t(e, ord)
$f$;
create function pg_temp.row_of(j jsonb, p_id text) returns jsonb language sql as $f$
  select e from jsonb_array_elements(j -> 'rows') e where right(e ->> 'id', 4) = p_id
$f$;

-- 1. Grants and shape (8) ------------------------------------------------------------------------------------------------------------------------
select is((select prosecdef::text || provolatile::text from pg_proc where oid = 'public.patient_profile(uuid, uuid, boolean)'::regprocedure), 'falsev',
  'patient_profile is SECURITY INVOKER (volatile: it may write the view row)');
select is((select prosecdef::text || provolatile::text from pg_proc where oid = 'public.patient_history_page(uuid, uuid, jsonb, jsonb, integer)'::regprocedure), 'falses',
  'patient_history_page is STABLE SECURITY INVOKER');
select is((select prosecdef::text || provolatile::text from pg_proc where oid = 'public.patient_documents_page(uuid, uuid, jsonb, integer)'::regprocedure), 'falses',
  'patient_documents_page is STABLE SECURITY INVOKER');
select is((select prosecdef::text || array_to_string(proconfig, ',') from pg_proc where oid = 'public.void_patient_document(uuid, uuid, text, uuid)'::regprocedure),
  'truesearch_path="",lock_timeout=2s', 'void_patient_document is SECURITY DEFINER with search_path and lock_timeout pinned');
select is((select string_agg(f || ':' || r, ',' order by f, r) from (
    select p.proname::text f, case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end r
      from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid in ('public.patient_profile(uuid, uuid, boolean)'::regprocedure, 'public.patient_history_page(uuid, uuid, jsonb, jsonb, integer)'::regprocedure,
                     'public.patient_documents_page(uuid, uuid, jsonb, integer)'::regprocedure, 'public.void_patient_document(uuid, uuid, text, uuid)'::regprocedure)
       and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner) g),
  'patient_documents_page:authenticated,patient_history_page:authenticated,patient_profile:authenticated,void_patient_document:authenticated',
  'EXECUTE: authenticated only (no PUBLIC, anon or service_role)');
select is((select count(*)::integer from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'private.share_token_document_live()'::regprocedure and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner), 0,
  'the share-link trigger function is executable by nobody but its owner');
select alike(pg_temp.as_user('anon', $$ select public.patient_profile('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001')::text $$),
  'error:42501:%', 'anon cannot call patient_profile');
select alike(pg_temp.as_user('anon', $$ select public.void_patient_document('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000005001', 'Synthetic reason', gen_random_uuid())::text $$),
  'error:42501:%', 'anon cannot call void_patient_document');

-- 2. Who answers (8) --------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.prof('201', '1001', false, 'a', 'b'), null, 'profile: the owner of B asking for clinic A gets NULL (another clinic)');
select is(pg_temp.prof('201', '1001', false, 'a', 'a'), null, 'profile: a forged active clinic (B''s owner naming A) gets NULL');
select is(pg_temp.prof('101', '1101'), null, 'profile: clinic B''s patient asked through clinic A gets NULL');
select is(pg_temp.prof('101', '1002'), null, 'profile: a deleted patient gets NULL');
select is(pg_temp.as_user(null, $$ select coalesce(public.patient_profile('c1520000-0000-4000-8000-00000000000a', 'c1520000-0000-4000-8000-000000001001')::text, 'NULL') $$),
  'NULL', 'profile: no session gets NULL');
select is(pg_temp.hist('201', '{}', null, 20, '1001', 'a', 'b'), null, 'history: another clinic gets NULL');
select is(pg_temp.hist('101', '{}', null, 20, '1101'), null, 'history: clinic B''s patient through clinic A gets NULL (never an empty history)');
select is(pg_temp.docs('201', '1001', 'a', 'b'), null, 'documents: another clinic gets NULL');

-- 3. Role matrix (16) -------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.prof('101') #>> '{patient,allergies,0}', 'Synthetic Sulfa', 'profile: the owner reads the allergies');
select is(pg_temp.prof('104') #> '{patient,allergies}', 'null'::jsonb, 'profile: the receptionist gets no allergies (clinical)');
select is(pg_temp.prof('106') #> '{patient,chronic_conditions}', 'null'::jsonb, 'profile: the admin gets no chronic conditions (clinical)');
select is(pg_temp.prof('105') #>> '{patient,chronic_conditions,0}', 'Synthetic Asthma', 'profile: the nurse reads the chronic conditions');
select is(pg_temp.prof('104') -> 'counts', '{"visits": 3, "visits_capped": false, "documents": null, "invoices": 2}'::jsonb,
  'profile counts (receptionist): visits, invoices; no documents (no labs:view)');
select is(pg_temp.prof('102') -> 'counts', '{"visits": 3, "visits_capped": false, "documents": 2, "invoices": null}'::jsonb,
  'profile counts (doctor): visits, documents; no invoice count (no billing:view)');
select is(pg_temp.prof('101') #>> '{consents,treatment,status}', 'withdrawn', 'profile: the latest treatment consent (withdrawn after granted)');
select is(pg_temp.prof('101') #> '{consents,data_sharing}', 'null'::jsonb, 'profile: no data-sharing consent recorded is null');
select is((select count(*)::integer from jsonb_object_keys(pg_temp.prof('101') -> 'versions')), 4, 'profile: the four clinic versions of the same snapshot');
select is(pg_temp.row_of(pg_temp.hist('104'), '2001') -> 'clinical', 'null'::jsonb, 'history (receptionist): no clinical notes');
select is(pg_temp.row_of(pg_temp.hist('104'), '2001') -> 'diagnoses', 'null'::jsonb, 'history (receptionist): no diagnoses');
select is(pg_temp.row_of(pg_temp.hist('104'), '2001') #>> '{invoice,balance}', '300.00', 'history (receptionist): the bill with its balance (500 - 200)');
select is(pg_temp.row_of(pg_temp.hist('105'), '2001') #>> '{diagnoses,0,name}', 'Synthetic Viral Fever', 'history (nurse): the diagnoses');
select is(pg_temp.row_of(pg_temp.hist('105'), '2001') -> 'prescription', 'null'::jsonb, 'history (nurse): no prescription (no prescriptions:view)');
select is(pg_temp.row_of(pg_temp.hist('102'), '2001') #>> '{prescription,items,0,medicine_name}', 'Synthetic Med P', 'history (doctor): the prescription lines');
select is((pg_temp.row_of(pg_temp.hist('102'), '2001') -> 'invoice' is not null) and (pg_temp.row_of(pg_temp.hist('102'), '2002') -> 'invoice' = 'null'::jsonb), true,
  'history (doctor one): the bill of their own visit only (RLS)');

-- 4. patient.view (4) --------------------------------------------------------------------------------------------------------------------------
select is((select count(*)::integer from (select pg_temp.prof('104', '1001', false) from generate_series(1, 3)) x) +
          (select count(*)::integer from public.audit_logs where tenant_id = pg_temp.tid('a') and action = 'patient.view'), 3,
  'p_record_view false (a tab of an open record) writes no patient.view row');
select is(pg_temp.prof('104', '1001', true) #>> '{patient,id}', 'c1520000-0000-4000-8000-000000001001', 'p_record_view true (the opening) answers the record');
select is((select count(*)::integer from public.audit_logs where tenant_id = pg_temp.tid('a') and action = 'patient.view' and entity_id = pg_temp.pid('1001')), 1,
  'and writes one patient.view row in the same call');
select is((select actor_id::text || '/' || actor_role from public.audit_logs where tenant_id = pg_temp.tid('a') and action = 'patient.view'),
  'c1520000-0000-4000-8000-000000000104/receptionist', 'the view row names the actor and the role');

-- 5. History filters and paging (10) ----------------------------------------------------------------------------------------------------------
select is(pg_temp.ids(pg_temp.hist('101')), '2003,2002,2001', 'history: every visit, newest first');
select is(pg_temp.ids(pg_temp.hist('101', '{"type": "scheduled"}')), '2002', 'history filter type=scheduled');
select is(pg_temp.ids(pg_temp.hist('101', '{"doctor": "c1520000-0000-4000-8000-000000000102"}')), '2003,2001', 'history filter doctor');
select is(pg_temp.ids(pg_temp.hist('101', '{"from": "2026-06-02", "to": "2026-06-10"}')), '2003,2002', 'history filter from/to in clinic days (00:10 IST on 10 June included)');
select is(pg_temp.ids(pg_temp.hist('101', '{"to": "2026-06-09"}')), '2002,2001', 'history filter to only');
select is(pg_temp.hist('101', '{"from": "2026-06-10", "to": "2026-06-01"}'), null, 'history: a reversed range is refused');
select is(pg_temp.hist('101', '{"specialty": "dental"}'), null, 'history: an unknown filter key is refused, never ignored');
select is(pg_temp.hist('101', '{}', null, 0), null, 'history: a limit below 1 is refused');
select is(pg_temp.ids(pg_temp.hist('101', '{}', pg_temp.hist('101', '{}', null, 2) -> 'next_cursor', 2)) || '|' ||
          (pg_temp.hist('101', '{}', null, 2) ->> 'total'), '2001|3', 'history keyset: page 2 after a page of 2 is the third visit; total 3');
select is(jsonb_array_length(pg_temp.hist('104') -> 'doctors'), 2, 'history: the filter''s doctor options are the doctors of the patient''s visits');

-- 6. Documents (3) -------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.docs('104'), null, 'documents: the receptionist (no labs:view) gets NULL');
select is(pg_temp.docs('106'), null, 'documents: the admin (no labs:view) gets NULL');
select is(pg_temp.ids(pg_temp.docs('105')), '5002,5001', 'documents: the nurse lists the patient''s documents, newest first');

-- 7. Void (14) -----------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.resolve('c152-synthetic-document-token-5001-number-one-0001'), 'ok', 'before the void, the document''s link opens');
select alike(pg_temp.void('102', '5001', '  ', gen_random_uuid()), 'error:P0001:VOID_REASON_INVALID', 'void refuses a blank reason');
select alike(pg_temp.void('102', '5001', null, gen_random_uuid()), 'error:P0001:VOID_REASON_INVALID', 'void refuses without a reason');
select alike(pg_temp.void('101', '5101', 'Synthetic wrong patient', gen_random_uuid()), 'error:P0002:DOCUMENT_NOT_FOUND', 'void refuses another clinic''s document');
select alike(pg_temp.void('201', '5001', 'Synthetic wrong patient', gen_random_uuid(), 'a', 'b'), 'error:P0002:DOCUMENT_NOT_FOUND', 'void refuses a clinic that is not the session''s');
select alike(pg_temp.void('104', '5001', 'Synthetic wrong patient', gen_random_uuid()), 'error:42501:FORBIDDEN', 'void refuses a role without labs:edit');
select is(pg_temp.void('102', '5001', 'Synthetic wrong patient', 'c1520000-0000-4000-8000-0000000009a1')::jsonb #>> '{links_revoked}', '2',
  'void revokes the document''s two live links (the revoked one is left alone)');
select is(pg_temp.resolve('c152-synthetic-document-token-5001-number-one-0001') || ',' || pg_temp.resolve('c152-synthetic-document-token-5001-number-two-0002'),
  'revoked,revoked', 'after the void, every link of the document answers revoked (resource_id and document_id forms)');
select is(pg_temp.resolve('c152-synthetic-document-token-5002-number-one-0004'), 'ok', 'another document''s link still opens');
select is(pg_temp.void('102', '5001', 'Synthetic wrong patient', 'c1520000-0000-4000-8000-0000000009a1')::jsonb ->> 'replayed', 'true',
  'the same request id replays the first answer');
select is((select count(*)::integer from public.audit_logs where tenant_id = pg_temp.tid('a') and action = 'patient_document.void'), 1,
  'the replay wrote no second audit row');
select alike(pg_temp.void('102', '5001', 'Synthetic again', gen_random_uuid()), 'error:P0001:DOCUMENT_VOIDED', 'a second void (another request) is refused');
select is((select (voided_by::text = 'c1520000-0000-4000-8000-000000000102') and void_reason = 'Synthetic wrong patient'
                  and storage_path like '%/c1520000-0000-4000-8000-000000005001.pdf' from public.patient_documents where id = pg_temp.pid('5001')), true,
  'the row and its file path remain, marked voided by the doctor with the reason');
select alike(pg_temp.as_user('102', $$ select public.create_share_token('patient_document', 'c1520000-0000-4000-8000-000000005001')::text $$),
  'error:P0001:DOCUMENT_VOIDED', 'a voided document takes no new share link');
select is((select metadata from public.audit_logs where tenant_id = pg_temp.tid('a') and action = 'patient_document.void'),
  '{"removed": 2, "new_status": "voided"}'::jsonb, 'the audit row: status and links revoked, never the reason text');
select is(pg_temp.row_of(pg_temp.docs('105'), '5001') #>> '{voided,reason}', 'Synthetic wrong patient', 'the documents page shows the void reason');
select is(pg_temp.row_of(pg_temp.docs('105'), '5001') #>> '{voided,by_name}', 'Synthetic Doctor One', 'the documents page names who voided it');
select is(pg_temp.row_of(pg_temp.docs('105'), '5002') -> 'voided', 'null'::jsonb, 'a live document has no void');

select * from finish();
rollback;

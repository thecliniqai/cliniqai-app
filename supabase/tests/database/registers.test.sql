-- registers.test.sql — V2-11 11-01 (D-1, D-2; migration 000151; threat T-11-01 register reads and search).
-- public.patients_page, public.visits_page, public.referrals_page: the registers, each one STABLE INVOKER keyset read.
--   1. grants and shape: INVOKER, STABLE, search_path pinned, planned per call, EXECUTE for authenticated only (anon and service_role refused);
--   2. who answers: another clinic, a forged tenant, no session, a user with no membership get NULL; clinic B's rows never reach clinic A;
--   3. roles: every clinic role reads patients and visits; the visits row's clinical parts follow the role (receptionist and admin: no diagnoses,
--      no prescription; nurse: diagnoses, no prescription; doctor: both, and only the bills of their own visits); referrals need consultations:view;
--   4. input: limits (0 refused, above 100 capped at 100), unknown filter keys and values, malformed cursors, reversed or over-long ranges;
--   5. keyset paging: pages cover the set once; rows inserted between two page reads neither duplicate nor skip a row; prev_cursor;
--   6. parity: the visits filters answer what the old service's query answered (features/visits/service.ts) for a seeded set;
--   7. search: name, ABHA and mobile digits; never a clinical field (diagnoses, reasons, allergies); a short query is no filter;
--   8. counts capped at 1,000 (D-1); metrics, versions, the inbound sender clinic and the consented history.
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(68);

insert into auth.users (id, email) values
  ('c1510000-0000-4000-8000-000000000101', 'c151-owner-a@example.test'),
  ('c1510000-0000-4000-8000-000000000102', 'c151-doctor1-a@example.test'),
  ('c1510000-0000-4000-8000-000000000103', 'c151-doctor2-a@example.test'),
  ('c1510000-0000-4000-8000-000000000104', 'c151-receptionist-a@example.test'),
  ('c1510000-0000-4000-8000-000000000105', 'c151-nurse-a@example.test'),
  ('c1510000-0000-4000-8000-000000000106', 'c151-admin-a@example.test'),
  ('c1510000-0000-4000-8000-000000000201', 'c151-owner-b@example.test'),
  ('c1510000-0000-4000-8000-000000000202', 'c151-doctor-b@example.test'),
  ('c1510000-0000-4000-8000-000000000301', 'c151-outsider@example.test'),
  ('c1510000-0000-4000-8000-000000000401', 'c151-owner-c@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1510000-0000-4000-8000-00000000000a', 'Synthetic 000151 Clinic A', 'Asia/Kolkata'),
  ('c1510000-0000-4000-8000-00000000000b', 'Synthetic 000151 Clinic B', 'Asia/Kolkata'),
  ('c1510000-0000-4000-8000-00000000000c', 'Synthetic 000151 Clinic C', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-00000000000b', 'c1510000-0000-4000-8000-00000000000c')
   and s.status = 'incomplete';
-- Clinic A is listed in the referral directory (so B can refer to it); B and C are not.
update public.tenants set referral_directory_listed = true where id = 'c1510000-0000-4000-8000-00000000000a';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1510000-0000-4000-8000-000000000101', 'c1510000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1510000-0000-4000-8000-000000000102', 'c1510000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor One'),
  ('c1510000-0000-4000-8000-000000000103', 'c1510000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Two'),
  ('c1510000-0000-4000-8000-000000000104', 'c1510000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1510000-0000-4000-8000-000000000105', 'c1510000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('c1510000-0000-4000-8000-000000000106', 'c1510000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('c1510000-0000-4000-8000-000000000201', 'c1510000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B'),
  ('c1510000-0000-4000-8000-000000000202', 'c1510000-0000-4000-8000-00000000000b', 'doctor', 'Synthetic Doctor B'),
  ('c1510000-0000-4000-8000-000000000401', 'c1510000-0000-4000-8000-00000000000c', 'owner', 'Synthetic Owner C');
-- Patients of A: 1001-1003 live, 1004 deleted, 1005 erased; 1101 of B.
insert into public.patients (id, tenant_id, full_name, phone, abha_id, allergies, is_deleted, erased_at, created_by, created_at) values
  ('c1510000-0000-4000-8000-000000001001', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Asha Kumar', '+919000015101', 'ABHA-15101', null, false, null, 'c1510000-0000-4000-8000-000000000101', '2026-06-01 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000001002', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Bina Rao', '+919000015102', null, '{Penicillinx}', false, null, 'c1510000-0000-4000-8000-000000000101', '2026-06-02 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000001003', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Chetan Das', '+919000015103', null, null, false, null, 'c1510000-0000-4000-8000-000000000101', '2026-06-03 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000001004', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Deleted', '+919000015104', null, null, true, null, 'c1510000-0000-4000-8000-000000000101', '2026-06-04 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000001005', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Erased', '+919000015105', null, null, false, now(), 'c1510000-0000-4000-8000-000000000101', '2026-06-05 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000001101', 'c1510000-0000-4000-8000-00000000000b', 'Synthetic Reg Bina Other', '+919000015106', null, null, false, null, 'c1510000-0000-4000-8000-000000000201', '2026-06-02 11:00+05:30');
-- Clinic C: 1,005 patients (the count cap and the page-size cap).
insert into public.patients (tenant_id, full_name, phone, created_by, created_at)
select 'c1510000-0000-4000-8000-00000000000c', 'Synthetic Reg C ' || g, '+9190001' || lpad(g::text, 5, '0'), 'c1510000-0000-4000-8000-000000000401',
       '2026-01-01 00:00+05:30'::timestamptz + g * interval '1 minute'
  from generate_series(1, 1005) g;
-- Visits of A (clinic days, IST): 2005 on 9 June, 2001-2003 on 10 June, 2004 on 11 June (00:15 IST is 10 June UTC); 2101 of B.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, specialty, reason_for_visit, created_by, created_at) values
  ('c1510000-0000-4000-8000-000000002001', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001001', 'c1510000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'general_physician', 'Synthetic cough Sigma', 'c1510000-0000-4000-8000-000000000104', '2026-06-10 09:00+05:30'),
  ('c1510000-0000-4000-8000-000000002002', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001001', 'c1510000-0000-4000-8000-000000000102', 'walk_in', 'in_consultation', 'dental', null, 'c1510000-0000-4000-8000-000000000104', '2026-06-10 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000002003', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001002', 'c1510000-0000-4000-8000-000000000103', 'walk_in', 'waiting', 'general_physician', null, 'c1510000-0000-4000-8000-000000000104', '2026-06-10 11:00+05:30'),
  ('c1510000-0000-4000-8000-000000002004', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001003', 'c1510000-0000-4000-8000-000000000103', 'walk_in', 'cancelled', 'pediatrics', null, 'c1510000-0000-4000-8000-000000000104', '2026-06-11 00:15+05:30'),
  ('c1510000-0000-4000-8000-000000002005', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001003', 'c1510000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'general_physician', null, 'c1510000-0000-4000-8000-000000000104', '2026-06-09 23:50+05:30'),
  ('c1510000-0000-4000-8000-000000002101', 'c1510000-0000-4000-8000-00000000000b', 'c1510000-0000-4000-8000-000000001101', 'c1510000-0000-4000-8000-000000000202', 'walk_in', 'completed', 'general_physician', null, 'c1510000-0000-4000-8000-000000000201', '2026-06-10 10:30+05:30');
insert into public.queue_tokens (tenant_id, visit_id, token_number, date) values
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000002001', 7, '2026-06-10');
insert into public.consultation_diagnoses (tenant_id, visit_id, patient_id, diagnosis_name) values
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000002001', 'c1510000-0000-4000-8000-000000001001', 'Synthetic Bronchitis Zeta');
insert into public.prescriptions (id, tenant_id, visit_id, patient_id, doctor_id, version, status, letterhead_mode, signed_at) values
  ('c1510000-0000-4000-8000-000000006001', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000002001', 'c1510000-0000-4000-8000-000000001001', 'c1510000-0000-4000-8000-000000000102', 1, 'active', 'blank_paper', '2026-06-10 09:20+05:30');
insert into public.prescription_items (tenant_id, prescription_id, medicine_name, dosage, duration) values
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000006001', 'Synthetic Med One', '1-0-0', '3 days'),
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000006001', 'Synthetic Med Two', '0-0-1', '5 days');
-- Bills: 3001 on 2001 (doctor one; 600, 400 paid, 100 refunded: balance 300), 3002 on 2003 (doctor two; 200 paid), 3101 of B (999).
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status) values
  ('c1510000-0000-4000-8000-000000003001', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000002001', 'c1510000-0000-4000-8000-000000001001', 'INV-C151-1', 600, 600, 'issued'),
  ('c1510000-0000-4000-8000-000000003002', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000002003', 'c1510000-0000-4000-8000-000000001002', 'INV-C151-2', 200, 200, 'paid'),
  ('c1510000-0000-4000-8000-000000003101', 'c1510000-0000-4000-8000-00000000000b', 'c1510000-0000-4000-8000-000000002101', 'c1510000-0000-4000-8000-000000001101', 'INV-C151-B', 999, 999, 'issued');
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by) values
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000003001', 400, 'cash', 'c1510000-0000-4000-8000-000000000104'),
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000003002', 200, 'upi', 'c1510000-0000-4000-8000-000000000104');
insert into public.invoice_refunds (tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id) values
  ('c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000003001', 100, 'cash', 'billing_error', 'refund', 'c1510000-0000-4000-8000-000000000101', gen_random_uuid());
-- Referrals: A outbound 4001 (urgent, sent), 4002 (routine, completed); B -> A inbound 4101 (consented, with a snapshot), 4102 (no consent).
insert into public.referrals (id, tenant_id, patient_id, referring_doctor_id, referral_type, referred_to_name, referred_to_specialty, referred_to_facility,
                              reason_for_referral, urgency, status, closure_notes, target_tenant_id, patient_consents_history_sharing, consented_history_snapshot, sent_at) values
  ('c1510000-0000-4000-8000-000000004001', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001001', 'c1510000-0000-4000-8000-000000000102', 'out_of_network',
   'Dr Synthetic Mehta', 'Cardiology', 'Synthetic Heart Centre', 'Synthetic chest pain Omega', 'urgent', 'sent', null, null, false, null, '2026-06-10 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000004002', 'c1510000-0000-4000-8000-00000000000a', 'c1510000-0000-4000-8000-000000001002', 'c1510000-0000-4000-8000-000000000102', 'out_of_network',
   'Dr Synthetic Iyer', 'Dermatology', null, 'Synthetic rash', 'routine', 'completed', 'Synthetic returned well', null, false, null, '2026-06-11 10:00+05:30'),
  ('c1510000-0000-4000-8000-000000004101', 'c1510000-0000-4000-8000-00000000000b', 'c1510000-0000-4000-8000-000000001101', 'c1510000-0000-4000-8000-000000000202', 'in_network',
   'Dr Synthetic Inbound', 'General', null, 'Synthetic inbound one', 'routine', 'sent', null, 'c1510000-0000-4000-8000-00000000000a', true, '{"encounters": []}', '2026-06-10 12:00+05:30'),
  ('c1510000-0000-4000-8000-000000004102', 'c1510000-0000-4000-8000-00000000000b', 'c1510000-0000-4000-8000-000000001101', 'c1510000-0000-4000-8000-000000000202', 'in_network',
   'Dr Synthetic Inbound', 'General', null, 'Synthetic inbound two', 'priority', 'sent', null, 'c1510000-0000-4000-8000-00000000000a', false, null, '2026-06-12 12:00+05:30');

create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1510000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1510000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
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
end;
$f$;
create function pg_temp.tid(p text) returns uuid language sql as $f$ select ('c1510000-0000-4000-8000-00000000000' || p)::uuid $f$;
create function pg_temp.pat(p_user text, p_q text default null, p_cursor jsonb default null, p_limit integer default 50, p_filters jsonb default '{}'::jsonb,
                            p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.patients_page(%L, %L, %L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), p_q, p_filters, p_cursor, p_limit), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.vis(p_user text, p_filters jsonb default '{"preset": "custom", "start": "2026-06-10", "end": "2026-06-10"}'::jsonb,
                            p_cursor jsonb default null, p_limit integer default 50, p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.visits_page(%L, %L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), p_filters, p_cursor, p_limit), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.ref(p_user text, p_direction text default 'outbound', p_filters jsonb default '{}'::jsonb, p_cursor jsonb default null,
                            p_limit integer default 50, p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.referrals_page(%L, %L, %L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), p_direction, p_filters, p_cursor, p_limit), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.ids(j jsonb) returns text language sql as $f$
  select coalesce(string_agg(right(e ->> 'id', 4), ',' order by ord), '') from jsonb_array_elements(j -> 'rows') with ordinality t(e, ord)
$f$;
create function pg_temp.row_of(j jsonb, p_id text) returns jsonb language sql as $f$
  select e from jsonb_array_elements(j -> 'rows') e where right(e ->> 'id', 4) = p_id
$f$;
-- The old service's query (features/visits/service.ts getClinicVisitsRegister) for clinic A over 9-11 June as plain SQL: the parity reference.
create function pg_temp.old_visits(p_doctor uuid default null, p_status text default null, p_specialty text default null, p_search text default null) returns text language sql as $f$
  select coalesce(string_agg(right(v.id::text, 4), ',' order by v.created_at desc, v.id desc), '')
    from public.visits v
   where v.tenant_id = 'c1510000-0000-4000-8000-00000000000a'
     and v.created_at >= '2026-06-09'::timestamp at time zone 'Asia/Kolkata' and v.created_at < '2026-06-12'::timestamp at time zone 'Asia/Kolkata'
     and (p_doctor is null or v.doctor_id = p_doctor) and (p_status is null or v.status = p_status) and (p_specialty is null or v.specialty = p_specialty)
     and (p_search is null or v.patient_id in (select p.id from public.patients p where p.tenant_id = v.tenant_id
            and (p.full_name ilike '%' || p_search || '%' or p.phone ilike '%' || p_search || '%' or p.abha_id ilike '%' || p_search || '%')))
$f$;
create function pg_temp.range3(p_extra jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select '{"preset": "custom", "start": "2026-06-09", "end": "2026-06-11"}'::jsonb || p_extra
$f$;

-- 1. Grants and shape (3 functions x 4) --------------------------------------------------------------------------------------------------------------
select is((select string_agg(p.prosecdef::text || ':' || p.provolatile::text || ':' || array_to_string(p.proconfig, ','), '|' order by p.proname) from pg_proc p
            where p.oid in ('public.patients_page(uuid,text,jsonb,jsonb,integer)'::regprocedure, 'public.visits_page(uuid,jsonb,jsonb,integer)'::regprocedure,
                            'public.referrals_page(uuid,text,jsonb,jsonb,integer)'::regprocedure)),
  'false:s:search_path="",plan_cache_mode=force_custom_plan|false:s:search_path="",plan_cache_mode=force_custom_plan|false:s:search_path="",plan_cache_mode=force_custom_plan',
  'the three register reads are STABLE INVOKER functions, search_path pinned, planned per call');
select is((select string_agg(distinct a.grantee::regrole::text || ':' || a.privilege_type, ',')
             from pg_proc p cross join lateral aclexplode(p.proacl) a
            where p.oid in ('public.patients_page(uuid,text,jsonb,jsonb,integer)'::regprocedure, 'public.visits_page(uuid,jsonb,jsonb,integer)'::regprocedure,
                            'public.referrals_page(uuid,text,jsonb,jsonb,integer)'::regprocedure,
                            'private.register_cursor_ok(jsonb)'::regprocedure, 'private.register_query(text)'::regprocedure)
              and a.grantee <> p.proowner),
  'authenticated:EXECUTE', 'EXECUTE on the reads and their helpers is granted to authenticated only (not PUBLIC, anon or service_role)');
select throws_ok($$ set local role anon; select public.patients_page('c1510000-0000-4000-8000-00000000000a') $$, '42501', null, 'anon cannot read the patients register');
select throws_ok($$ set local role anon; select public.visits_page('c1510000-0000-4000-8000-00000000000a') $$, '42501', null, 'anon cannot read the visits register');
select throws_ok($$ set local role anon; select public.referrals_page('c1510000-0000-4000-8000-00000000000a') $$, '42501', null, 'anon cannot read the referrals register');
select throws_ok($$ set local role service_role; select public.visits_page('c1510000-0000-4000-8000-00000000000a') $$, '42501', null, 'service_role cannot read the visits register');

-- 2. Who answers -------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.pat('201', p_tenant => 'a', p_active => 'a'), null, 'patients: the owner of B asking for clinic A gets NULL (another clinic)');
select is(pg_temp.pat('101', p_tenant => 'b', p_active => 'a'), null, 'patients: the owner of A asking for B while A is active gets NULL (a forged tenant)');
select is(pg_temp.vis('201', p_tenant => 'a', p_active => 'a'), null, 'visits: another clinic gets NULL');
select is(pg_temp.vis('101', p_tenant => 'b', p_active => 'a'), null, 'visits: a forged tenant gets NULL');
select is(pg_temp.ref('201', p_tenant => 'a', p_active => 'a'), null, 'referrals: another clinic gets NULL');
select is(pg_temp.ref('101', p_tenant => 'b', p_active => 'a'), null, 'referrals: a forged tenant gets NULL');
select is((select public.patients_page('c1510000-0000-4000-8000-00000000000a')), null, 'no session gets NULL');
select is(pg_temp.pat('301') is null and pg_temp.vis('301') is null and pg_temp.ref('301') is null, true, 'a user with no membership gets NULL from every register');
select is(pg_temp.ids(pg_temp.pat('101')), '1003,1002,1001', 'patients: clinic A''s live patients newest first; deleted, erased and clinic B''s never listed');
select is(pg_temp.ids(pg_temp.pat('201', p_tenant => 'b', p_active => 'b')), '1101', 'patients: clinic B''s owner reads B''s own patient under B');
select ok(pg_temp.vis('101', pg_temp.range3())::text not like '%2101%' and pg_temp.vis('101', pg_temp.range3())::text not like '%INV-C151-B%'
          and (pg_temp.vis('101') #>> '{metrics,billed}')::numeric = 800,
  'visits: clinic B''s visit and bill never reach clinic A (billed 800 = 600 + 200, B''s 999 excluded)');

-- 3. Roles -------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.ids(pg_temp.pat('104')) || '|' || pg_temp.ids(pg_temp.pat('105')) || '|' || pg_temp.ids(pg_temp.pat('102')) || '|' || pg_temp.ids(pg_temp.pat('106')),
  '1003,1002,1001|1003,1002,1001|1003,1002,1001|1003,1002,1001', 'patients: receptionist, nurse, doctor and admin read the directory (patients:view)');
select is(pg_temp.ids(pg_temp.vis('104')) || '|' || pg_temp.ids(pg_temp.vis('105')) || '|' || pg_temp.ids(pg_temp.vis('102')) || '|' || pg_temp.ids(pg_temp.vis('106')),
  '2003,2002,2001|2003,2002,2001|2003,2002,2001|2003,2002,2001', 'visits: every clinic role reads the day''s visits (appointments:view)');
select is((select jsonb_build_object('dx', r -> 'diagnoses', 'rx', r -> 'prescription', 'inv', r #>> '{invoice,number}', 'bal', r #>> '{invoice,balance}', 'token', r -> 'token')
             from (select pg_temp.row_of(pg_temp.vis('104'), '2001') r) x),
  '{"dx": null, "rx": null, "inv": "INV-C151-1", "bal": "300.00", "token": 7}'::jsonb,
  'visits, receptionist: no diagnoses and no prescription (clinical fields), the bill with its balance (600 - 400 + 100), the token');
select is((select jsonb_build_object('dx', r -> 'diagnoses', 'rx', r -> 'prescription', 'inv', r -> 'invoice') from (select pg_temp.row_of(pg_temp.vis('106'), '2001') r) x) - 'inv'
          || jsonb_build_object('has_inv', (select pg_temp.row_of(pg_temp.vis('106'), '2001') -> 'invoice') is not null),
  '{"dx": null, "rx": null, "has_inv": true}'::jsonb, 'visits, admin: no diagnoses, no prescription, the bill');
select is((select jsonb_build_object('dx', r -> 'diagnoses', 'rx', r -> 'prescription', 'inv', r -> 'invoice') from (select pg_temp.row_of(pg_temp.vis('105'), '2001') r) x),
  '{"dx": ["Synthetic Bronchitis Zeta"], "rx": null, "inv": null}'::jsonb, 'visits, nurse: diagnoses (consultations:view), no prescription, no bill');
select is((select jsonb_build_object('dx', r -> 'diagnoses', 'rx_items', r #> '{prescription,items}', 'signed', r #> '{prescription,signed}', 'inv', r #>> '{invoice,number}')
             from (select pg_temp.row_of(pg_temp.vis('102'), '2001') r) x),
  '{"dx": ["Synthetic Bronchitis Zeta"], "rx_items": 2, "signed": true, "inv": "INV-C151-1"}'::jsonb, 'visits, doctor one: diagnoses, the prescription (2 items, signed), the bill of their own visit');
select is((pg_temp.row_of(pg_temp.vis('102'), '2003') ->> 'invoice') is null and (pg_temp.vis('102') #>> '{metrics,billed}')::numeric = 600, true,
  'visits, doctor one: another doctor''s bill is not read (RLS); billed counts only their own visit''s bill');
select is(pg_temp.ref('104') is null and pg_temp.ref('106') is null, true, 'referrals: the receptionist and the admin (no consultations:view) get NULL');
select is(pg_temp.ids(pg_temp.ref('101')) || '|' || pg_temp.ids(pg_temp.ref('102')) || '|' || pg_temp.ids(pg_temp.ref('105')), '4002,4001|4002,4001|4002,4001',
  'referrals: the owner, a doctor and a nurse read the outbound referrals newest first');

-- 4. Input -------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.pat('101', p_limit => 0) is null and pg_temp.vis('101', p_limit => 0) is null and pg_temp.ref('101', p_limit => 0) is null, true, 'a limit of 0 is refused');
select is(jsonb_array_length(pg_temp.pat('401', p_limit => 500, p_tenant => 'c', p_active => 'c') -> 'rows'), 100, 'a limit above 100 is capped at 100 rows');
select is(pg_temp.pat('101', p_filters => '{"sex": "male"}') is null and pg_temp.pat('101', p_filters => '[]') is null, true, 'patients: any filter key is refused');
select is(pg_temp.vis('101', '{"tenant": "c1510000-0000-4000-8000-00000000000b"}') is null and pg_temp.vis('101', '{"status": "draft"}') is null
          and pg_temp.vis('101', '{"specialty": "ortho"}') is null and pg_temp.vis('101', '{"doctor": "nobody"}') is null
          and pg_temp.vis('101', '{"preset": "tomorrow"}') is null and pg_temp.vis('101', '{"status": 1}') is null, true,
  'visits: an unknown filter key, status, specialty, doctor, preset or a non-string value is refused');
select is(pg_temp.vis('101', '{"preset": "custom", "start": "2026-06-11", "end": "2026-06-10"}') is null
          and pg_temp.vis('101', '{"preset": "custom", "start": "2025-06-09", "end": "2026-06-10"}') is null
          and pg_temp.vis('101', '{"preset": "custom", "start": "2026-02-31", "end": "2026-06-10"}') is null
          and pg_temp.vis('101', '{"preset": "custom", "start": "2025-06-10", "end": "2026-06-10"}') is not null, true,
  'visits: a reversed range, more than 366 clinic days or an impossible date is refused (366 days answer)');
select is(pg_temp.ref('101', 'sideways') is null and pg_temp.ref('101', p_filters => '{"status": "lost"}') is null
          and pg_temp.ref('101', p_filters => '{"urgency": "asap"}') is null and pg_temp.ref('101', p_filters => '{"patient": "x"}') is null, true,
  'referrals: an unknown direction, status, urgency or filter key is refused');
select is(pg_temp.pat('101', p_cursor => '{"at": "2026-06-01", "id": "c1510000-0000-4000-8000-000000001001", "dir": "next"}') is null
          and pg_temp.pat('101', p_cursor => '{"at": "2026-06-01T00:00:00Z", "id": "x", "dir": "next"}') is null
          and pg_temp.vis('101', p_cursor => '{"at": "2026-06-01T00:00:00Z", "id": "c1510000-0000-4000-8000-000000001001", "dir": "up"}') is null
          and pg_temp.ref('101', p_cursor => '"next"') is null, true, 'a malformed cursor is refused by every register');

-- 5. Keyset paging -----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.ids(pg_temp.pat('101', p_limit => 2)) || '|' || (pg_temp.pat('101', p_limit => 2) -> 'prev_cursor')::text,
  '1003,1002|null', 'patients page 1 of 2: the two newest, no previous page');
select is(pg_temp.ids(pg_temp.pat('101', p_limit => 2, p_cursor => pg_temp.pat('101', p_limit => 2) -> 'next_cursor')) || '|'
          || (pg_temp.pat('101', p_limit => 2, p_cursor => pg_temp.pat('101', p_limit => 2) -> 'next_cursor') -> 'next_cursor')::text,
  '1001|null', 'patients page 2 by next_cursor: the rest, no next page');
create temp table page1 as select pg_temp.pat('101', p_limit => 2) as j;
insert into public.patients (id, tenant_id, full_name, phone, created_by, created_at) values
  ('c1510000-0000-4000-8000-000000001006', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Newer', '+919000015107', 'c1510000-0000-4000-8000-000000000101', now()),
  ('c1510000-0000-4000-8000-000000001007', 'c1510000-0000-4000-8000-00000000000a', 'Synthetic Reg Same Time', '+919000015108', 'c1510000-0000-4000-8000-000000000101', '2026-06-02 10:00+05:30');
select is((select pg_temp.ids(j) from page1) || '|' || pg_temp.ids(pg_temp.pat('101', p_limit => 2, p_cursor => (select j -> 'next_cursor' from page1))),
  '1003,1002|' || (case when 'c1510000-0000-4000-8000-000000001007'::uuid < 'c1510000-0000-4000-8000-000000001002'::uuid then '1007,1001' else '1001' end),
  'rows inserted between two page reads: the newer one does not shift page 2 (no duplicate of 1002, no skip of 1001)');
select is(pg_temp.ids(pg_temp.pat('101', p_limit => 2, p_cursor => jsonb_set((select j -> 'next_cursor' from page1), '{dir}', '"prev"'))), '1003,1007',
  'prev_cursor direction: the page before a position, newest first (1007, registered at the same instant as 1002, sorts by id after it)');
delete from public.patients where id in ('c1510000-0000-4000-8000-000000001006', 'c1510000-0000-4000-8000-000000001007');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3(), p_limit => 2)) || '|'
          || pg_temp.ids(pg_temp.vis('101', pg_temp.range3(), pg_temp.vis('101', pg_temp.range3(), p_limit => 2) -> 'next_cursor', 2)) || '|'
          || pg_temp.ids(pg_temp.vis('101', pg_temp.range3(), pg_temp.vis('101', pg_temp.range3(), pg_temp.vis('101', pg_temp.range3(), p_limit => 2) -> 'next_cursor', 2) -> 'next_cursor', 2)),
  '2004,2003|2002,2001|2005', 'visits pages of 2 over 9-11 June walk every visit once, newest first');
select is((pg_temp.vis('101', pg_temp.range3(), p_limit => 5) -> 'next_cursor')::text || '|' || (pg_temp.vis('101', pg_temp.range3(), p_limit => 4) -> 'next_cursor' ->> 'dir'),
  'null|next', 'visits: no next cursor when the page holds the last row');
select is(pg_temp.ids(pg_temp.ref('101', p_limit => 1)) || '|' || pg_temp.ids(pg_temp.ref('101', p_cursor => pg_temp.ref('101', p_limit => 1) -> 'next_cursor', p_limit => 1)),
  '4002|4001', 'referrals pages of 1 walk both outbound referrals');

-- 6. Parity with the old service (clinic A, 9-11 June) -----------------------------------------------------------------------------------------------
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3())), pg_temp.old_visits(), 'parity: no filter');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"doctor": "c1510000-0000-4000-8000-000000000102"}'))),
  pg_temp.old_visits(p_doctor => 'c1510000-0000-4000-8000-000000000102'), 'parity: doctor');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"status": "completed"}'))), pg_temp.old_visits(p_status => 'completed'), 'parity: status');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"specialty": "dental"}'))), pg_temp.old_visits(p_specialty => 'dental'), 'parity: specialty');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"search": "asha"}'))), pg_temp.old_visits(p_search => 'asha'), 'parity: search by name');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"search": "15103"}'))), pg_temp.old_visits(p_search => '15103'), 'parity: search by mobile digits');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"search": "ABHA-151"}'))), pg_temp.old_visits(p_search => 'ABHA-151'), 'parity: search by ABHA id');
select is(pg_temp.ids(pg_temp.vis('101', pg_temp.range3('{"status": "completed", "doctor": "c1510000-0000-4000-8000-000000000102", "search": "chetan"}'))),
  pg_temp.old_visits(p_doctor => 'c1510000-0000-4000-8000-000000000102', p_status => 'completed', p_search => 'chetan'), 'parity: filters combined');
select is(pg_temp.ids(pg_temp.vis('101', '{"preset": "custom", "start": "2026-06-11", "end": "2026-06-11"}')), '2004',
  'clinic days: 00:15 IST on 11 June is 11 June''s visit (not 10 June''s)');
select is((select string_agg(x, ',') from (select pg_temp.vis('101', jsonb_build_object('preset', p)) #>> '{range,from}' as x
             from unnest(array['today', 'yesterday', 'last_7_days', 'this_month']) p) s),
  (select string_agg(x, ',') from (values ((now() at time zone 'Asia/Kolkata')::date::text), (((now() at time zone 'Asia/Kolkata')::date - 1)::text),
                                          (((now() at time zone 'Asia/Kolkata')::date - 6)::text), (date_trunc('month', now() at time zone 'Asia/Kolkata')::date::text)) v(x)),
  'presets are clinic days of the clinic''s zone (today, yesterday, last 7 days, this month)');

-- 7. Search ------------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.ids(pg_temp.pat('104', 'asha')) || '|' || pg_temp.ids(pg_temp.pat('104', 'ABHA-151')) || '|' || pg_temp.ids(pg_temp.pat('104', '151 02'))
          || '|' || pg_temp.ids(pg_temp.pat('104', '+91 90000 15102')),
  '1001|1001|1002|1002', 'patients search: name substring, ABHA id, mobile digits (spaces and +91 ignored)');
select is(pg_temp.ids(pg_temp.pat('104', 'Penicillinx')), '', 'patients search never matches a clinical field (an allergy)');
select is(pg_temp.ids(pg_temp.pat('104', 'Erased')) || '|' || pg_temp.ids(pg_temp.pat('104', 'Deleted')) || '|' || pg_temp.ids(pg_temp.pat('104', 'Bina')),
  '||1002', 'patients search: erased, deleted and another clinic''s patients are never found');
select is(pg_temp.ids(pg_temp.pat('104', 'a')) || '|' || (pg_temp.pat('104', 'a') ->> 'searched') || '|' || (pg_temp.pat('104', 'asha') ->> 'searched')
          || '|' || pg_temp.ids(pg_temp.pat('104', '%')) || '|' || pg_temp.ids(pg_temp.pat('104', 'R_o')),
  '1003,1002,1001|false|true|1003,1002,1001|', 'patients search: under 2 letters is no filter; % and _ are not wildcards');
select is(pg_temp.ids(pg_temp.vis('102', pg_temp.range3('{"search": "Zeta"}'))) || '|' || pg_temp.ids(pg_temp.vis('102', pg_temp.range3('{"search": "Sigma"}'))),
  '|', 'visits search never matches a diagnosis or the reason for visit, even for a doctor');
select is(pg_temp.ids(pg_temp.ref('101', p_filters => '{"q": "mehta"}')) || '|' || pg_temp.ids(pg_temp.ref('101', p_filters => '{"q": "dermat"}'))
          || '|' || pg_temp.ids(pg_temp.ref('101', p_filters => '{"q": "asha"}')) || '|' || pg_temp.ids(pg_temp.ref('101', p_filters => '{"q": "15102"}'))
          || '|' || pg_temp.ids(pg_temp.ref('101', p_filters => '{"q": "Omega"}')),
  '4001|4002|4001|4002|', 'referrals search: specialist, specialty, the patient''s name and mobile; never the clinical reason');
select is(pg_temp.ids(pg_temp.ref('101', p_filters => '{"status": "completed"}')) || '|' || pg_temp.ids(pg_temp.ref('101', p_filters => '{"urgency": "urgent"}')),
  '4002|4001', 'referrals filters: status and urgency');

-- 8. Counts, metrics, versions, inbound -------------------------------------------------------------------------------------------------------------
select is((pg_temp.pat('401', p_tenant => 'c', p_active => 'c') ->> 'total') || '|' || (pg_temp.pat('401', p_tenant => 'c', p_active => 'c') ->> 'total_capped')
          || '|' || (pg_temp.pat('101') ->> 'total') || '|' || (pg_temp.pat('101') ->> 'total_capped'),
  '1000|true|3|false', 'patients total: capped at 1,000 with total_capped (D-1); exact below the cap');
select is(pg_temp.vis('101', pg_temp.range3()) -> 'metrics', '{"total": 5, "completed": 2, "in_consultation": 1, "waiting": 1, "billed": 800}'::jsonb,
  'visits metrics of the whole filter (not the page)');
select is((pg_temp.vis('101', pg_temp.range3(), p_limit => 1) ->> 'total') || '|' || jsonb_array_length(pg_temp.vis('101', pg_temp.range3(), p_limit => 1) -> 'rows'),
  '5|1', 'visits total counts the filter while the page holds one row');
select is((select count(*)::integer from jsonb_object_keys(pg_temp.vis('104') -> 'versions')), 4, 'visits answer the four clinic versions from the same statement');
select is((select (r #>> '{patient,full_name}') || '|' || (r #>> '{doctor,full_name}') || '|' || (r ->> 'status') || '|' || (r ->> 'specialty')
             from (select pg_temp.row_of(pg_temp.vis('104'), '2002') r) x),
  'Synthetic Reg Asha Kumar|Synthetic Doctor One|in_consultation|dental', 'visits row: the patient, the doctor from the directory, status and specialty');
select is(pg_temp.ids(pg_temp.ref('101', 'inbound')), '4102,4101', 'referrals inbound: the referrals sent to clinic A');
select is((select jsonb_build_object('patient', r -> 'patient', 'clinic', r #>> '{clinic,name}', 'history', r -> 'history')
             from (select pg_temp.row_of(pg_temp.ref('105', 'inbound'), '4101') r) x),
  '{"patient": null, "clinic": "Synthetic 000151 Clinic B", "history": {"encounters": []}}'::jsonb,
  'inbound row: the sender clinic''s name, the consented history, never the sender''s patient record');
select is((pg_temp.row_of(pg_temp.ref('101', 'inbound'), '4102') ->> 'history') is null, true, 'inbound row without consent: no history');
select is(pg_temp.ref('101') -> 'counts', '{"outbound": 2, "inbound": 2, "outbound_capped": false, "inbound_capped": false}'::jsonb,
  'referrals tab counts (unfiltered)');
select is((pg_temp.ref('101') ->> 'directory_listed') || '|' || (pg_temp.ref('201', p_tenant => 'b', p_active => 'b') ->> 'directory_listed'),
  'true|false', 'the referral directory opt-in comes with the page (R-35)');
select is(pg_temp.ids(pg_temp.ref('201', p_tenant => 'b', p_active => 'b')) || '|' || pg_temp.ids(pg_temp.ref('201', 'inbound', p_tenant => 'b', p_active => 'b'))
          || '|' || (pg_temp.row_of(pg_temp.ref('201', p_tenant => 'b', p_active => 'b'), '4101') #>> '{patient,full_name}'),
  '4102,4101||Synthetic Reg Bina Other', 'clinic B reads its own outbound referrals with its own patient; nothing inbound');

select * from finish();
rollback;

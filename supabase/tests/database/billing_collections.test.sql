-- billing_collections.test.sql — V2-10 10-05 (D-13, D-14; migration 000144; threats T-10-04 cross-clinic read, T-10-08 register range abuse; F-6 / E-47).
-- public.billing_collections(tenant, from, to, filters, cursor, limit): the collections register in one STABLE INVOKER read.
--   1. grants and shape: INVOKER, STABLE, search_path pinned, EXECUTE for authenticated only;
--   2. refusals (NULL): another clinic (either way), a forged tenant, no session, NULL arguments, a doctor and a nurse (no billing:view), a user with no
--      membership; the receptionist (billing:view), the admin and the owner answer; clinic B's rows never reach clinic A's answer;
--   3. the 92-day cap, a reversed range, the page limit, unknown filter keys and values, malformed cursors;
--   4. rows: clinic-local days (Asia/Kolkata), payments positive and refunds negative, newest first, the doctor's name from the doctor directory;
--   5. totals for the whole filter (by method) and the filters (method, kind, status, doctor);
--   6. keyset paging: pages walked by next_cursor cover every row once and their sum equals the totals; prev_cursor returns the page before; rows inserted
--      between two page reads neither duplicate nor skip a row of the original set;
--   7. versions from the same statement and the invoices summary;
--   8. F-6: a payment moves the invoice's row_version, so a correction with the version read before another device's payment is refused (ROW_CHANGED).
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(47);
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
  ('c1440000-0000-4000-8000-000000000101', 'c144-owner-a@example.test'),
  ('c1440000-0000-4000-8000-000000000102', 'c144-doctor1-a@example.test'),
  ('c1440000-0000-4000-8000-000000000103', 'c144-doctor2-a@example.test'),
  ('c1440000-0000-4000-8000-000000000104', 'c144-receptionist-a@example.test'),
  ('c1440000-0000-4000-8000-000000000105', 'c144-nurse-a@example.test'),
  ('c1440000-0000-4000-8000-000000000106', 'c144-admin-a@example.test'),
  ('c1440000-0000-4000-8000-000000000201', 'c144-owner-b@example.test'),
  ('c1440000-0000-4000-8000-000000000301', 'c144-outsider@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1440000-0000-4000-8000-00000000000a', 'Synthetic 000144 Clinic A', 'Asia/Kolkata'),
  ('c1440000-0000-4000-8000-00000000000b', 'Synthetic 000144 Clinic B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1440000-0000-4000-8000-000000000101', 'c1440000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1440000-0000-4000-8000-000000000102', 'c1440000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor One'),
  ('c1440000-0000-4000-8000-000000000103', 'c1440000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor Two'),
  ('c1440000-0000-4000-8000-000000000104', 'c1440000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1440000-0000-4000-8000-000000000105', 'c1440000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('c1440000-0000-4000-8000-000000000106', 'c1440000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('c1440000-0000-4000-8000-000000000201', 'c1440000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1440000-0000-4000-8000-000000001001', 'c1440000-0000-4000-8000-00000000000a', 'Synthetic Collect Patient One', '+919000014401', 'c1440000-0000-4000-8000-000000000101'),
  ('c1440000-0000-4000-8000-000000001002', 'c1440000-0000-4000-8000-00000000000a', 'Synthetic Collect Patient Two', '+919000014402', 'c1440000-0000-4000-8000-000000000101'),
  ('c1440000-0000-4000-8000-000000001003', 'c1440000-0000-4000-8000-00000000000b', 'Synthetic Collect Patient B', '+919000014403', 'c1440000-0000-4000-8000-000000000201');
-- Visits: 2001 doctor one, 2002 doctor two, 2003 clinic B, 2004 doctor one (F-6).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by) values
  ('c1440000-0000-4000-8000-000000002001', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000001001', 'c1440000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'c1440000-0000-4000-8000-000000000104'),
  ('c1440000-0000-4000-8000-000000002002', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000001002', 'c1440000-0000-4000-8000-000000000103', 'walk_in', 'completed', 'c1440000-0000-4000-8000-000000000104'),
  ('c1440000-0000-4000-8000-000000002003', 'c1440000-0000-4000-8000-00000000000b', 'c1440000-0000-4000-8000-000000001003', 'c1440000-0000-4000-8000-000000000201', 'walk_in', 'completed', 'c1440000-0000-4000-8000-000000000201'),
  ('c1440000-0000-4000-8000-000000002004', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000001001', 'c1440000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'c1440000-0000-4000-8000-000000000104');
-- Invoices: 3001 (doctor one, 650, paid by 300 cash + 350 upi, then 100 cash refunded: issued); 3002 (doctor two, 100 card, paid); 3003 (clinic B, 500 cash);
-- 3004 (F-6: issued 1000, nothing paid). Created on the register's day (10 June 2026, IST).
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status, created_at) values
  ('c1440000-0000-4000-8000-000000003001', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000002001', 'c1440000-0000-4000-8000-000000001001', 'INV-C144-1', 650, 650, 'issued', '2026-06-10 09:00+05:30'),
  ('c1440000-0000-4000-8000-000000003002', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000002002', 'c1440000-0000-4000-8000-000000001002', 'INV-C144-2', 100, 100, 'paid', '2026-06-10 09:30+05:30'),
  ('c1440000-0000-4000-8000-000000003003', 'c1440000-0000-4000-8000-00000000000b', 'c1440000-0000-4000-8000-000000002003', 'c1440000-0000-4000-8000-000000001003', 'INV-C144-B', 500, 500, 'paid', '2026-06-10 09:00+05:30'),
  ('c1440000-0000-4000-8000-000000003004', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000002004', 'c1440000-0000-4000-8000-000000001001', 'INV-C144-4', 1000, 1000, 'issued', '2026-05-01 09:00+05:30');
insert into public.payments (id, tenant_id, invoice_id, amount, payment_method, recorded_by, recorded_at) values
  ('c1440000-0000-4000-8000-000000004001', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003001', 300, 'cash', 'c1440000-0000-4000-8000-000000000104', '2026-06-10 10:00+05:30'),
  ('c1440000-0000-4000-8000-000000004002', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003001', 350, 'upi', 'c1440000-0000-4000-8000-000000000104', '2026-06-10 11:00+05:30'),
  ('c1440000-0000-4000-8000-000000004003', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003002', 100, 'card', 'c1440000-0000-4000-8000-000000000104', '2026-06-10 23:30+05:30'),
  -- 00:15 IST on 11 June is 18:45 UTC on 10 June: the clinic's next day, not this one.
  ('c1440000-0000-4000-8000-000000004004', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003002', 0.01, 'cash', 'c1440000-0000-4000-8000-000000000104', '2026-06-11 00:15+05:30'),
  ('c1440000-0000-4000-8000-000000004005', 'c1440000-0000-4000-8000-00000000000b', 'c1440000-0000-4000-8000-000000003003', 500, 'cash', 'c1440000-0000-4000-8000-000000000201', '2026-06-10 10:30+05:30');
insert into public.invoice_refunds (id, tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id, recorded_at) values
  ('c1440000-0000-4000-8000-000000005001', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003001', 100, 'cash', 'billing_error', 'refund', 'c1440000-0000-4000-8000-000000000101', gen_random_uuid(), '2026-06-10 12:00+05:30');

create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1440000-0000-4000-8000-000000000' || p_user)::uuid, 'session_id', ('c1440000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1440000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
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
create function pg_temp.tid(p text) returns uuid language sql as $f$ select ('c1440000-0000-4000-8000-00000000000' || p)::uuid $f$;
create function pg_temp.inv(p text) returns uuid language sql as $f$ select ('c1440000-0000-4000-8000-00000000300' || p)::uuid $f$;
-- The register as p_user with clinic p_active active, asking for p_tenant: the jsonb, or NULL.
create function pg_temp.reg(p_user text, p_from date, p_to date, p_filters jsonb default '{}'::jsonb, p_cursor jsonb default null, p_limit integer default 50,
                            p_tenant text default 'a', p_active text default 'a') returns jsonb language sql as $f$
  select nullif(pg_temp.as_user(p_user, format($q$ select coalesce(public.billing_collections(%L, %L, %L, %L, %L, %L)::text, 'NULL') $q$,
         pg_temp.tid(p_tenant), p_from, p_to, p_filters, p_cursor, p_limit), p_active), 'NULL')::jsonb
$f$;
create function pg_temp.day(p_user text, p_filters jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select pg_temp.reg(p_user, '2026-06-10', '2026-06-10', p_filters)
$f$;
create function pg_temp.ids(j jsonb) returns text language sql as $f$
  select coalesce(string_agg(right(e ->> 'id', 4), ',' order by ord), '') from jsonb_array_elements(j -> 'rows') with ordinality t(e, ord)
$f$;

-- 1. Grants and shape -------------------------------------------------------------------------------------------------------
select is((select p.prosecdef::text || ':' || p.provolatile::text || ':' || array_to_string(p.proconfig, ',') from pg_proc p
            where p.oid = 'public.billing_collections(uuid,date,date,jsonb,jsonb,integer)'::regprocedure),
  'false:s:search_path="",plan_cache_mode=force_custom_plan',
  'billing_collections is a STABLE INVOKER function with search_path pinned (10-06, 000145: and planned per call)');
select is((select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' order by a.grantee::regrole::text)
             from pg_proc p cross join lateral aclexplode(p.proacl) a
            where p.oid = 'public.billing_collections(uuid,date,date,jsonb,jsonb,integer)'::regprocedure and a.grantee <> p.proowner),
  'authenticated:EXECUTE', 'EXECUTE is granted to authenticated only (not PUBLIC, anon or service_role)');
select throws_ok($$ set local role anon; select public.billing_collections('c1440000-0000-4000-8000-00000000000a', '2026-06-10', '2026-06-10') $$, '42501', null, 'anon cannot execute it');
select throws_ok($$ set local role service_role; select public.billing_collections('c1440000-0000-4000-8000-00000000000a', '2026-06-10', '2026-06-10') $$, '42501', null, 'service_role cannot execute it');

-- 2. Who answers -----------------------------------------------------------------------------------------------------------------
select is(pg_temp.reg('201', '2026-06-10', '2026-06-10', p_tenant => 'a', p_active => 'a'), null, 'the owner of B asking for clinic A gets NULL (another clinic)');
select is(pg_temp.reg('101', '2026-06-10', '2026-06-10', p_tenant => 'b', p_active => 'b'), null, 'the owner of A asking for clinic B gets NULL (not a member of B)');
select is(pg_temp.reg('101', '2026-06-10', '2026-06-10', p_tenant => 'b', p_active => 'a'), null, 'the owner of A asking for B while A is active gets NULL (a forged tenant)');
select is((select public.billing_collections('c1440000-0000-4000-8000-00000000000a', '2026-06-10', '2026-06-10')), null, 'no session gets NULL');
select is(pg_temp.day('102'), null, 'a doctor (no billing:view) gets NULL');
select is(pg_temp.day('105'), null, 'a nurse (no billing:view) gets NULL');
select is(pg_temp.day('301'), null, 'a user with no membership gets NULL');
select is(pg_temp.ids(pg_temp.day('104')), '4003,5001,4002,4001', 'the receptionist (billing:view) reads the day: newest first, the refund among the payments');
select is(pg_temp.ids(pg_temp.day('106')) || '|' || pg_temp.ids(pg_temp.day('101')), '4003,5001,4002,4001|4003,5001,4002,4001', 'the admin and the owner read the same rows');
select ok(position('4005' in pg_temp.ids(pg_temp.reg('101', '2026-06-01', '2026-06-30'))) = 0
          and pg_temp.day('101')::text not like '%Patient B%' and pg_temp.day('101')::text not like '%INV-C144-B%',
  'clinic B''s payment, patient and invoice never reach clinic A''s answer');
select is(pg_temp.ids(pg_temp.day('201')), '', 'clinic B''s owner reads B under B only (control: B''s day under A is NULL above)');
select is(pg_temp.ids(pg_temp.reg('201', '2026-06-10', '2026-06-10', p_tenant => 'b', p_active => 'b')), '4005', 'clinic B''s owner reads B''s own payment');

-- 3. Caps and input -------------------------------------------------------------------------------------------------------------
select isnt(pg_temp.reg('101', '2026-03-11', '2026-06-10'), null, '92 clinic days (11 Mar to 10 Jun) answer');
select is(pg_temp.reg('101', '2026-03-10', '2026-06-10'), null, '93 clinic days are refused (T-10-08)');
select is(pg_temp.reg('101', '2026-06-11', '2026-06-10'), null, 'a reversed range is refused');
select is((select (j #>> '{range,from}') = (now() at time zone 'Asia/Kolkata')::date::text and (j #>> '{range,to}') = (now() at time zone 'Asia/Kolkata')::date::text
             from (select pg_temp.reg('104', null, null) j) x), true, 'NULL dates are the clinic''s today (Asia/Kolkata)');
select is(pg_temp.reg('101', '2026-06-10', '2026-06-10', p_limit => 0) is null and pg_temp.reg('101', '2026-06-10', '2026-06-10', p_limit => 1001) is null
          and pg_temp.reg('101', '2026-06-10', '2026-06-10', p_limit => 1000) is not null,
  true, 'a page limit of 0 or 1001 is refused (1000 answers)');
select is(pg_temp.day('101', '{"method": "cheque"}') is null and pg_temp.day('101', '{"kind": "credit"}') is null and pg_temp.day('101', '{"status": "draft"}') is null
          and pg_temp.day('101', '{"doctor": "nobody"}') is null and pg_temp.day('101', '{"tenant": "c1440000-0000-4000-8000-00000000000b"}') is null
          and pg_temp.day('101', '{"summary": "yes"}') is null,
  true, 'unknown filter values and keys (a tenant key among them) are refused, never ignored');
select is(pg_temp.reg('101', '2026-06-10', '2026-06-10', p_cursor => '{"at": "yesterday", "id": "c1440000-0000-4000-8000-000000004001", "dir": "next"}') is null
          and pg_temp.reg('101', '2026-06-10', '2026-06-10', p_cursor => '{"at": "2026-06-10T10:00:00+05:30", "id": "x", "dir": "next"}') is null
          and pg_temp.reg('101', '2026-06-10', '2026-06-10', p_cursor => '{"at": "2026-06-10T10:00:00+05:30", "id": "c1440000-0000-4000-8000-000000004001", "dir": "up"}') is null,
  true, 'a malformed cursor is refused');

-- 4. Rows -------------------------------------------------------------------------------------------------------------------------
select is((select string_agg((e ->> 'kind') || ':' || (e ->> 'amount') || ':' || (e ->> 'method'), ',' order by ord)
             from jsonb_array_elements(pg_temp.day('104') -> 'rows') with ordinality t(e, ord)),
  'payment:100.00:card,refund:-100.00:cash,payment:350.00:upi,payment:300.00:cash', 'payments are positive and the refund negative (the money returned)');
select is(pg_temp.ids(pg_temp.reg('104', '2026-06-11', '2026-06-11')), '4004', 'a payment at 00:15 IST belongs to the clinic''s next day (18:45 UTC the day before)');
select is((select (e ->> 'doctor_name') || '|' || (e ->> 'patient_name') || '|' || (e ->> 'invoice_number') || '|' || (e ->> 'invoice_status')
             from jsonb_array_elements(pg_temp.day('104') -> 'rows') e where e ->> 'id' like '%4001'),
  'Synthetic Doctor One|Synthetic Collect Patient One|INV-C144-1|issued', 'a row names the doctor from the doctor directory, the patient, the invoice and its status');
select is((select string_agg(k, ',' order by k) from jsonb_object_keys((pg_temp.day('104') -> 'rows') -> 0) k),
  'amount,at,doctor_id,doctor_name,id,invoice_id,invoice_number,invoice_status,kind,method,patient_name,reference',
  'a row carries exactly the allow-listed keys (no phone, no note, no reason)');
select is((select string_agg(k, ',' order by k) from jsonb_object_keys(pg_temp.day('104')) k),
  'invoices,next_cursor,prev_cursor,range,rows,totals,versions', 'the answer carries exactly its top-level keys');

-- 5. Totals and filters ------------------------------------------------------------------------------------------------------------
select is((select (t ->> 'count') || ':' || (t ->> 'collected') || ':' || (t ->> 'refunded') || ':' || (t ->> 'net') from (select pg_temp.day('104') -> 'totals' t) x),
  '4:750.00:100.00:650.00', 'totals of the day: 4 movements, 750 collected, 100 refunded, 650 net');
select is((select (t #>> '{by_method,cash,net}') || ':' || (t #>> '{by_method,upi,net}') || ':' || (t #>> '{by_method,card,net}') from (select pg_temp.day('104') -> 'totals' t) x),
  '200.00:350.00:100.00', 'net by method: cash 300 − 100, UPI 350, card 100');
select is(pg_temp.ids(pg_temp.day('104', '{"method": "upi"}')) || '|' || (pg_temp.day('104', '{"method": "upi"}') #>> '{totals,net}'), '4002|350.00', 'method UPI: one row, totals of the filter');
select is(pg_temp.ids(pg_temp.day('104', '{"kind": "refund"}')) || '|' || (pg_temp.day('104', '{"kind": "refund"}') #>> '{totals,net}'), '5001|-100.00', 'kind refund: the refund only, net −100');
select is(pg_temp.ids(pg_temp.day('104', '{"status": "paid"}')), '4003', 'status paid: the payments of the paid invoice only');
select is(pg_temp.ids(pg_temp.day('104', '{"doctor": "c1440000-0000-4000-8000-000000000103"}')), '4003', 'doctor two: that doctor''s visit''s payment only');

-- 6. Keyset paging ----------------------------------------------------------------------------------------------------------------
-- 12 more payments on 12 June, 13:00 IST plus n minutes (n = 1, 2, 3 share one instant), one per bill of 12 more visits.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by)
select ('c1440000-0000-4000-8000-0000000021' || lpad(n::text, 2, '0'))::uuid, 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000001001',
       'c1440000-0000-4000-8000-000000000102', 'walk_in', 'completed', 'c1440000-0000-4000-8000-000000000104'
  from generate_series(1, 12) n;
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status, created_at)
select ('c1440000-0000-4000-8000-0000000031' || lpad(n::text, 2, '0'))::uuid, 'c1440000-0000-4000-8000-00000000000a',
       ('c1440000-0000-4000-8000-0000000021' || lpad(n::text, 2, '0'))::uuid, 'c1440000-0000-4000-8000-000000001001',
       'INV-C144-P' || n, 10, 10, 'issued', '2026-06-12 09:00+05:30'
  from generate_series(1, 12) n;
insert into public.payments (id, tenant_id, invoice_id, amount, payment_method, recorded_by, recorded_at)
select ('c1440000-0000-4000-8000-0000000041' || lpad(n::text, 2, '0'))::uuid, 'c1440000-0000-4000-8000-00000000000a',
       ('c1440000-0000-4000-8000-0000000031' || lpad(n::text, 2, '0'))::uuid, n, 'cash', 'c1440000-0000-4000-8000-000000000104',
       '2026-06-12 13:00+05:30'::timestamptz + make_interval(mins => greatest(n, 3))
  from generate_series(1, 12) n;
create temp table c144_p1 as select pg_temp.reg('104', '2026-06-12', '2026-06-12', p_limit => 5) as j;
create temp table c144_p2 as select pg_temp.reg('104', '2026-06-12', '2026-06-12', p_cursor => (select j -> 'next_cursor' from c144_p1), p_limit => 5) as j;
create temp table c144_p3 as select pg_temp.reg('104', '2026-06-12', '2026-06-12', p_cursor => (select j -> 'next_cursor' from c144_p2), p_limit => 5) as j;
select is((select pg_temp.ids(a.j) || '|' || pg_temp.ids(b.j) || '|' || pg_temp.ids(c.j) from c144_p1 a, c144_p2 b, c144_p3 c),
  '4112,4111,4110,4109,4108|4107,4106,4105,4104,4103|4102,4101', 'three pages of 5, 5 and 2 rows, newest first; ties on one instant ordered by id');
select is((select (a.j ->> 'prev_cursor') is null and (b.j ->> 'prev_cursor') is not null and (c.j ->> 'next_cursor') is null from c144_p1 a, c144_p2 b, c144_p3 c),
  true, 'the first page has no previous cursor, the last page no next cursor');
select is((select sum((e ->> 'amount')::numeric) from (select jsonb_array_elements(j -> 'rows') e from c144_p1 union all select jsonb_array_elements(j -> 'rows') from c144_p2
             union all select jsonb_array_elements(j -> 'rows') from c144_p3) x)::text || ':' || (select j #>> '{totals,net}' from c144_p1) || ':' || (select j #>> '{totals,count}' from c144_p3),
  '78.00:78.00:12', 'the pages sum to the totals of the whole filter (78), the same on every page (12 rows)');
select is(pg_temp.ids(pg_temp.reg('104', '2026-06-12', '2026-06-12', p_cursor => (select j -> 'prev_cursor' from c144_p2), p_limit => 5)),
  (select pg_temp.ids(j) from c144_p1), 'prev_cursor of page 2 answers page 1 exactly');
-- Rows inserted between page reads: one newer than every row (13:30), one older than page 1's last row (13:01, before 4101/4102 at 13:03): page 2 read again
-- from page 1's cursor neither repeats a page 1 row nor skips one; the older insert shows up later, not as a skip.
insert into public.payments (id, tenant_id, invoice_id, amount, payment_method, recorded_by, recorded_at) values
  ('c1440000-0000-4000-8000-000000004198', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003101', 0.5, 'upi', 'c1440000-0000-4000-8000-000000000104', '2026-06-12 13:30+05:30'),
  ('c1440000-0000-4000-8000-000000004199', 'c1440000-0000-4000-8000-00000000000a', 'c1440000-0000-4000-8000-000000003102', 0.5, 'upi', 'c1440000-0000-4000-8000-000000000104', '2026-06-12 13:01+05:30');
create temp table c144_q2 as select pg_temp.reg('104', '2026-06-12', '2026-06-12', p_cursor => (select j -> 'next_cursor' from c144_p1), p_limit => 5) as j;
create temp table c144_q3 as select pg_temp.reg('104', '2026-06-12', '2026-06-12', p_cursor => (select j -> 'next_cursor' from c144_q2), p_limit => 5) as j;
select is((select pg_temp.ids(a.j) || '|' || pg_temp.ids(b.j) from c144_q2 a, c144_q3 b), '4107,4106,4105,4104,4103|4102,4101,4199',
  'after the inserts: page 2 is unchanged (no duplicate, no skip) and the older insert follows the original rows');
select is((select count(*)::integer from (select right(e ->> 'id', 4) i from (select jsonb_array_elements(j -> 'rows') e from c144_p1 union all
             select jsonb_array_elements(j -> 'rows') from c144_q2 union all select jsonb_array_elements(j -> 'rows') from c144_q3) x group by 1 having count(*) > 1) d),
  0, 'no row is seen twice across the pages read around the inserts');

-- 7. Versions and the invoices summary --------------------------------------------------------------------------------------------
select is((select (j -> 'versions' ->> 'billing')::bigint from (select pg_temp.day('104') j) x),
  (select cv.version from public.clinic_versions cv where cv.tenant_id = 'c1440000-0000-4000-8000-00000000000a' and cv.domain = 'billing'),
  'versions.billing is the clinic''s billing version in the same snapshot');
select is((select string_agg(k, ',' order by k) from jsonb_object_keys(pg_temp.day('104') -> 'versions') k), 'billing,queue,schedule,settings', 'versions carry the four domains');
select is((select (j #>> '{invoices,count}') || ':' || (j #>> '{invoices,billed}') || ':' || (j #>> '{invoices,outstanding}') || ':' || jsonb_typeof(pg_temp.day('104') -> 'invoices')
             from (select pg_temp.day('104', '{"summary": true}') j) x),
  '2:750.00:100.00:null', 'with summary, the day''s bills: two created (650 + 100 = 750), 100 outstanding (650 − 650 paid + 100 refunded); without it, null');

-- 8. F-6 (E-47): a payment moves invoices.row_version -------------------------------------------------------------------------------
create temp table c144_v0 as select i.row_version as v from public.invoices i where i.id = pg_temp.inv('4');
-- A new transaction as far as the billing signal can tell (clinic_versions.test.sql): the once-per-transaction marker cleared, the messages gone.
update public.clinic_versions set last_xact = null;
delete from realtime.messages;
select is(pg_temp.as_user('104', format($q$ select (public.record_payment(%L, %L, 200, 'upi', null, %L) ->> 'invoice_status') $q$,
          pg_temp.tid('a'), pg_temp.inv('4'), gen_random_uuid())), 'issued', 'a partial payment (200 of 1000) leaves the bill issued');
select is((select i.row_version from public.invoices i where i.id = pg_temp.inv('4')), (select v + 1 from c144_v0), 'the partial payment moved the invoice''s row_version by one');
select is((select count(*)::integer from realtime.messages where topic = 'today:c1440000-0000-4000-8000-00000000000a' and payload ->> 'domain' = 'billing'), 1,
  'the payment and its invoice update send one billing signal for the transaction');
select alike(pg_temp.as_user('101', format($q$ select public.refund_payment(%L, %L, 50, 'cash', 'billing_error', %L, %L)::text $q$,
          pg_temp.tid('a'), pg_temp.inv('4'), gen_random_uuid(), (select v from c144_v0))), 'error:P0001:ROW_CHANGED%',
  'a refund with the version read before the other device''s payment is refused (ROW_CHANGED), nothing refunded');

select * from finish();
rollback;

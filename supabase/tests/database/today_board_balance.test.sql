-- today_board_balance.test.sql — V2-11 11-00 (V2-10 carry-over F-9; migration 000170).
-- public.today_board computes the board invoices' net paid in one aggregate (no per-row private.invoice_balance call). Parity: for every board row with an
-- invoice part, `paid` equals private.invoice_balance(id).net_paid as text (the same value and scale), in front mode, doctor mode and for each role that
-- sees the invoice part (owner, receptionist); the exact values per case (no payment, one, several, paise, two part refunds, a full refund); a void bill
-- and a cancelled bill are no invoice; doctor and nurse see no invoice part; another clinic's paid bill is never on the board; a new payment counts.
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(9);

insert into auth.users (id, email) values
  ('c1500000-0000-4000-8000-000000000101', 'c150-owner-a@example.test'),
  ('c1500000-0000-4000-8000-000000000102', 'c150-doctor-a@example.test'),
  ('c1500000-0000-4000-8000-000000000104', 'c150-receptionist-a@example.test'),
  ('c1500000-0000-4000-8000-000000000105', 'c150-nurse-a@example.test'),
  ('c1500000-0000-4000-8000-000000000201', 'c150-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c1500000-0000-4000-8000-00000000000a', 'Synthetic 000170 Clinic A'),
  ('c1500000-0000-4000-8000-00000000000b', 'Synthetic 000170 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1500000-0000-4000-8000-00000000000a', 'c1500000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1500000-0000-4000-8000-000000000101', 'c1500000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1500000-0000-4000-8000-000000000102', 'c1500000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('c1500000-0000-4000-8000-000000000104', 'c1500000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1500000-0000-4000-8000-000000000105', 'c1500000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('c1500000-0000-4000-8000-000000000201', 'c1500000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1500000-0000-4000-8000-000000001001', 'c1500000-0000-4000-8000-00000000000a', 'Synthetic Board Patient A', '+919000015001', 'c1500000-0000-4000-8000-000000000101'),
  ('c1500000-0000-4000-8000-000000001002', 'c1500000-0000-4000-8000-00000000000b', 'Synthetic Board Patient B', '+919000015002', 'c1500000-0000-4000-8000-000000000201');
-- Completed walk-ins of today: 1..8 clinic A (odd: the owner's, even: the doctor's), 9 clinic B.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by)
select ('c1500000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 9 then 'c1500000-0000-4000-8000-00000000000b'::uuid else 'c1500000-0000-4000-8000-00000000000a'::uuid end,
       case when n = 9 then 'c1500000-0000-4000-8000-000000001002'::uuid else 'c1500000-0000-4000-8000-000000001001'::uuid end,
       case when n = 9 then 'c1500000-0000-4000-8000-000000000201'::uuid
            when n % 2 = 1 then 'c1500000-0000-4000-8000-000000000101'::uuid else 'c1500000-0000-4000-8000-000000000102'::uuid end,
       'walk_in', 'completed',
       case when n = 9 then 'c1500000-0000-4000-8000-000000000201'::uuid else 'c1500000-0000-4000-8000-000000000104'::uuid end
  from generate_series(1, 9) n;
-- 3001 ₹500 nothing paid; 3002 ₹400 one payment; 3003 ₹1000 three payments; 3004 ₹250.75 paise; 3005 ₹600 paid, ₹150 refunded;
-- 3006 ₹300 paid, fully refunded; 3007 void (no invoice on the board); 3008 cancelled (none); 3009 clinic B, paid.
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status)
select ('c1500000-0000-4000-8000-00000000300' || n)::uuid,
       case when n = 9 then 'c1500000-0000-4000-8000-00000000000b'::uuid else 'c1500000-0000-4000-8000-00000000000a'::uuid end,
       ('c1500000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 9 then 'c1500000-0000-4000-8000-000000001002'::uuid else 'c1500000-0000-4000-8000-000000001001'::uuid end,
       'INV-C150-' || n, t, t, s
  from (values (1, 500, 'issued'), (2, 400, 'paid'), (3, 1000, 'paid'), (4, 250.75, 'paid'), (5, 600, 'issued'), (6, 300, 'issued'),
               (7, 200, 'void'), (8, 200, 'cancelled'), (9, 700, 'paid')) v(n, t, s);
insert into public.payments (id, tenant_id, invoice_id, amount, payment_method, recorded_by)
select ('c1500000-0000-4000-8000-0000000040' || k)::uuid,
       case when n = 9 then 'c1500000-0000-4000-8000-00000000000b'::uuid else 'c1500000-0000-4000-8000-00000000000a'::uuid end,
       ('c1500000-0000-4000-8000-00000000300' || n)::uuid, a, m,
       case when n = 9 then 'c1500000-0000-4000-8000-000000000201'::uuid else 'c1500000-0000-4000-8000-000000000104'::uuid end
  from (values (10, 2, 400.00, 'cash'), (11, 3, 300.00, 'cash'), (12, 3, 500.00, 'upi'), (13, 3, 200.00, 'card'), (14, 4, 200.50, 'cash'), (15, 4, 50.25, 'upi'),
               (16, 5, 600.00, 'upi'), (17, 6, 300.00, 'cash'), (18, 9, 700.00, 'cash')) v(k, n, a, m);
insert into public.invoice_refunds (tenant_id, invoice_id, payment_id, amount, payment_method, reason, kind, recorded_by, command_id) values
  ('c1500000-0000-4000-8000-00000000000a', 'c1500000-0000-4000-8000-000000003005', 'c1500000-0000-4000-8000-000000004016', 100.00, 'upi', 'other', 'refund', 'c1500000-0000-4000-8000-000000000101', gen_random_uuid()),
  ('c1500000-0000-4000-8000-00000000000a', 'c1500000-0000-4000-8000-000000003005', 'c1500000-0000-4000-8000-000000004016', 50.00, 'upi', 'billing_error', 'refund', 'c1500000-0000-4000-8000-000000000101', gen_random_uuid()),
  ('c1500000-0000-4000-8000-00000000000a', 'c1500000-0000-4000-8000-000000003006', 'c1500000-0000-4000-8000-000000004017', 300.00, 'cash', 'other', 'refund', 'c1500000-0000-4000-8000-000000000101', gen_random_uuid());

-- Runs p_sql as p_user with clinic A active: the result text, or 'error:<sqlstate>:<message>'.
create function pg_temp.as_user(p_user text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1500000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1500000-0000-4000-8000-00000000000a'::uuid)::text, true);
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
-- The board's invoice parts as '<visit>=<paid>' (visit order), and the rows whose paid differs from private.invoice_balance's net_paid, under p_user.
create function pg_temp.paid(p_user text, p_mode text default 'front', p_doctor text default null) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$
    select coalesce(string_agg(right(v ->> 'id', 1) || '=' || (v #>> '{invoice,paid}'), ',' order by v ->> 'id'), 'none')
      from jsonb_array_elements(public.today_board('c1500000-0000-4000-8000-00000000000a', %L, %L::uuid) -> 'visits') v
     where v -> 'invoice' <> 'null'::jsonb $q$, p_mode, p_doctor))
$f$;
create function pg_temp.mismatches(p_user text, p_mode text default 'front', p_doctor text default null) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$
    select count(*) filter (where (v #>> '{invoice,paid}') is distinct from (select b.net_paid::text from private.invoice_balance((v #>> '{invoice,id}')::uuid) b))
           || ' of ' || count(*)
      from jsonb_array_elements(public.today_board('c1500000-0000-4000-8000-00000000000a', %L, %L::uuid) -> 'visits') v
     where v -> 'invoice' <> 'null'::jsonb $q$, p_mode, p_doctor))
$f$;

-- Parity with private.invoice_balance (the expression 000143 called per row) ---------------------------------------------------------------------
select is(pg_temp.mismatches('101'), '0 of 6', 'owner, front mode: every invoice part''s paid equals invoice_balance''s net_paid (6 live bills)');
select is(pg_temp.mismatches('104'), '0 of 6', 'receptionist, front mode: the same');
select is(pg_temp.mismatches('101', 'doctor'), '0 of 3', 'doctor mode (the practising owner''s own visits): the same');
select is(pg_temp.mismatches('101', 'front', 'c1500000-0000-4000-8000-000000000102'), '0 of 3', 'p_doctor_id (the doctor''s visits): the same');

-- The values -------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.paid('101'), '1=0,2=400.00,3=1000.00,4=250.75,5=450.00,6=0.00',
  'nothing paid is 0; payments are summed (paise kept); refunds are subtracted; a full refund is 0.00; void and cancelled bills are no invoice');
select is(pg_temp.paid('101', 'doctor'), '1=0,3=1000.00,5=450.00', 'doctor mode: only the caller''s visits');
select is(pg_temp.paid('102', 'doctor') || ';' || pg_temp.paid('105'), 'none;none', 'doctor and nurse (no billing:view): no invoice part');

-- Another clinic's money never counts; the answer moves with a new payment ------------------------------------------------------------------------
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by)
values ('c1500000-0000-4000-8000-00000000000a', 'c1500000-0000-4000-8000-000000003001', 125.50, 'card', 'c1500000-0000-4000-8000-000000000104');
select is(pg_temp.paid('101'), '1=125.50,2=400.00,3=1000.00,4=250.75,5=450.00,6=0.00', 'a new payment counts at once');
select is(pg_temp.mismatches('101'), '0 of 6', 'and parity still holds');

select * from finish();
rollback;

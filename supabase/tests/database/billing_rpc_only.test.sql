-- billing_rpc_only.test.sql — V2-05 fix plan 05-11b, finding M-INVOICE billing part (05a review IND M2, RLS L-1,
-- IND Info 3), migration 000072.
-- Before 000072 the doctor of a visit could set its invoice to paid (or zero it) with no payment, and a collector could
-- insert a payment row directly, bypassing record_payment. Now:
--   1. no API role updates invoices (totals and status are derived), an INSERT cannot start an invoice as paid, and
--      its total is the formula's;
--   2. no API role inserts payments; record_payment (SECURITY DEFINER, billing:collect in the active clinic) is the
--      only way to pay, and still writes the payment, the status, the audit row;
--   3. adding or removing a charge recomputes the totals and the paid/issued status in the database (V2-10 000142: charges change only
--      through the line commands, and not after a payment; the item guard still holds on the definer path).
-- Synthetic data only; every probe and the file roll back.
begin;
select plan(23);

-- Fixtures ---------------------------------------------------------------------------------------------------------
-- Clinic A: owner (OA), receptionist (RC), doctor (DR), nurse (NU). One patient, DR's visit, its invoice (issued, one
-- 500 charge), and a second visit of DR without an invoice.
insert into auth.users (id, email) values
  ('b11b0000-0000-4000-8000-000000000201', 'b11b-bill-owner@example.test'),
  ('b11b0000-0000-4000-8000-000000000202', 'b11b-bill-reception@example.test'),
  ('b11b0000-0000-4000-8000-000000000203', 'b11b-bill-doctor@example.test'),
  ('b11b0000-0000-4000-8000-000000000204', 'b11b-bill-nurse@example.test');
insert into public.tenants (id, name) values ('b11b0000-0000-4000-8000-00000000020a', 'Synthetic 05-11b Billing Clinic');
-- V2-05 05-09c (R-25, acceptance 11 preparation): this file's clinics are trialing on the Standard price, so they keep
-- full access once the RLS helpers read the access level (05-10a). Clinics created in this transaction only.
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in (select t.id from public.tenants t where t.created_at = now()) and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role) values
  ('b11b0000-0000-4000-8000-000000000201', 'b11b0000-0000-4000-8000-00000000020a', 'owner'),
  ('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a', 'receptionist'),
  ('b11b0000-0000-4000-8000-000000000203', 'b11b0000-0000-4000-8000-00000000020a', 'doctor'),
  ('b11b0000-0000-4000-8000-000000000204', 'b11b0000-0000-4000-8000-00000000020a', 'nurse');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('b11b0000-0000-4000-8000-000000002001', 'b11b0000-0000-4000-8000-00000000020a', 'Synthetic Bill Patient', '+919000000811',
   'b11b0000-0000-4000-8000-000000000201');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by) values
  ('b11b0000-0000-4000-8000-000000002002', 'b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002001',
   'b11b0000-0000-4000-8000-000000000203', 'walk_in', 'b11b0000-0000-4000-8000-000000000201'),
  ('b11b0000-0000-4000-8000-000000002003', 'b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002001',
   'b11b0000-0000-4000-8000-000000000203', 'walk_in', 'b11b0000-0000-4000-8000-000000000201');
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status) values
  ('b11b0000-0000-4000-8000-000000002005', 'b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002002',
   'b11b0000-0000-4000-8000-000000002001', 'B11B-0001', 500, 500, 'issued');
insert into public.invoice_items (id, tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price) values
  ('b11b0000-0000-4000-8000-000000002006', 'b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002005',
   'consultation', 'Synthetic consultation', 500, 1, 500);

-- Helpers ----------------------------------------------------------------------------------------------------------
-- As the user acting in p_header: run p_sql; return the rows affected/returned ('ok' for a value-returning p_sql when
-- p_value), 'denied:<message>' (42501) or 'error:<sqlstate>:<message>'. Rolled back unless p_keep.
create function pg_temp.as_user(p_user uuid, p_header uuid, p_sql text, p_keep boolean default false) returns text
language plpgsql as $f$
declare
  v_rows bigint;
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.headers',
    case when p_header is null then '' else json_build_object('x-clinicos-tenant', p_header)::text end, true);
  begin
    set local role authenticated;
    execute p_sql;
    get diagnostics v_rows = row_count;
    v_out := v_rows::text;
    reset role;
    if not p_keep then
      raise exception 'b11b sentinel' using errcode = 'P0S11';
    end if;
  exception
    when sqlstate 'P0S11' then null;
    when insufficient_privilege then reset role; v_out := 'denied:' || sqlerrm;
    when others then reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;

-- The same as the signed-in user, but in the owner's role: how private.step_create_invoice (SECURITY DEFINER, called by
-- create_invoice / collect_payment / complete_and_bill) inserts an invoice header since 000099 revoked INSERT from
-- `authenticated` (V2-07 07-04a). auth.uid() is the session's, so the invoice guard triggers see the real caller.
create function pg_temp.as_definer(p_user uuid, p_header uuid, p_sql text, p_keep boolean default false) returns text
language plpgsql as $f$
declare
  v_rows bigint;
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.headers',
    case when p_header is null then '' else json_build_object('x-clinicos-tenant', p_header)::text end, true);
  begin
    execute p_sql;
    get diagnostics v_rows = row_count;
    v_out := v_rows::text;
    if not p_keep then
      raise exception 'b11b sentinel' using errcode = 'P0S11';
    end if;
  exception
    when sqlstate 'P0S11' then null;
    when insufficient_privilege then v_out := 'denied:' || sqlerrm;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;

create function pg_temp.pay_sql(p_amount numeric, p_cmd text) returns text language sql as $f$
  select format($q$select public.record_payment('b11b0000-0000-4000-8000-00000000020a',
      'b11b0000-0000-4000-8000-000000002005', %s, 'cash', '', %L::uuid)$q$, p_amount, p_cmd)
$f$;

create function pg_temp.invoice_state() returns text language sql as $f$
  select subtotal || '/' || total_amount || '/' || status from public.invoices where id = 'b11b0000-0000-4000-8000-000000002005'
$f$;

-- 1. invoices are not updatable ------------------------------------------------------------------------------------
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000203', 'b11b0000-0000-4000-8000-00000000020a',
  $$update public.invoices set status = 'paid', total_amount = 0 where id = 'b11b0000-0000-4000-8000-000000002005'$$),
  'denied:permission denied for table invoices', 'the visit''s doctor cannot mark the invoice paid or zero it (IND M2 repro)');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  $$update public.invoices set status = 'paid' where id = 'b11b0000-0000-4000-8000-000000002005'$$),
  'denied:permission denied for table invoices', 'nor can a collector: paid comes only from record_payment');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000201', 'b11b0000-0000-4000-8000-00000000020a',
  $$update public.invoices set discount = 500 where id = 'b11b0000-0000-4000-8000-000000002005'$$),
  'denied:permission denied for table invoices', 'nor the owner (totals are derived)');
select is(pg_temp.invoice_state(), '500.00/500.00/issued', 'the invoice is unchanged');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000203', 'b11b0000-0000-4000-8000-00000000020a',
  $$insert into public.invoices (tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status)
    values ('b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002003',
            'b11b0000-0000-4000-8000-000000002001', 'B11B-0002', 300, 300, 'issued')$$),
  'denied:permission denied for table invoices', 'no API role inserts an invoice header at all (000099, 07-04 contract)');
select is(pg_temp.as_definer('b11b0000-0000-4000-8000-000000000203', 'b11b0000-0000-4000-8000-00000000020a',
  $$insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, discount, tax, total_amount, status)
    values ('b11b0000-0000-4000-8000-000000002007', 'b11b0000-0000-4000-8000-00000000020a',
            'b11b0000-0000-4000-8000-000000002003', 'b11b0000-0000-4000-8000-000000002001', 'B11B-0002', 300, 20, 5, 285,
            'issued')$$, true),
  '1', 'the definer step''s role (private.step_create_invoice) still inserts the header of the doctor''s Sign & Bill');
-- (000099: the insert guard's status and formula rules apply to the API roles' own INSERT, which no longer exists; the definer
-- step writes the status and totals itself, tested by tests/billing/create-invoice-rpc.spec.ts.)

-- 2. payments only through record_payment ------------------------------------------------------------------------------
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  $$insert into public.payments (tenant_id, invoice_id, amount, payment_method)
    values ('b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002005', 500, 'cash')$$),
  'denied:permission denied for table payments', 'a collector cannot insert a payment directly (IND Info 3)');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000203', 'b11b0000-0000-4000-8000-00000000020a',
  pg_temp.pay_sql(500, 'b11b0000-0000-4000-8000-00000000c001')),
  'denied:FORBIDDEN', 'the doctor cannot pay through record_payment either (billing:collect)');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000204', 'b11b0000-0000-4000-8000-00000000020a',
  pg_temp.pay_sql(500, 'b11b0000-0000-4000-8000-00000000c002')),
  'denied:FORBIDDEN', 'nor the nurse (no billing:collect)');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  pg_temp.pay_sql(600, 'b11b0000-0000-4000-8000-00000000c003')),
  'error:P0001:OVERPAYMENT', 'the overpayment check still holds');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  pg_temp.pay_sql(200, 'b11b0000-0000-4000-8000-00000000c004'), true),
  '1', 'the receptionist records a 200 payment through record_payment');
select is(pg_temp.invoice_state(), '500.00/500.00/issued', 'a partial payment keeps it issued');
select is((select recorded_by::text from public.payments where command_id = 'b11b0000-0000-4000-8000-00000000c004'),
  'b11b0000-0000-4000-8000-000000000202', 'the payment names the receptionist');
select is((select count(*)::int from public.audit_logs where tenant_id = 'b11b0000-0000-4000-8000-00000000020a'
            and action = 'invoice.payment_recorded' and actor_id = 'b11b0000-0000-4000-8000-000000000202'), 1,
  'and is audited in the same call');

-- 3. charges recompute the totals and the status ----------------------------------------------------------------------
-- V2-10 10-03 (000142, D-4): charges change only through the line commands (direct item writes are revoked from authenticated), and not once money
-- was taken: this invoice already has a 200 payment, so a new charge is INVOICE_LOCKED (refund or void, then bill again; 10-04).
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  $$select public.add_invoice_item('b11b0000-0000-4000-8000-00000000020a', 'b11b0000-0000-4000-8000-000000002005',
      '{"item_type":"procedure","description":"Synthetic dressing","unit_price":150,"quantity":1}'::jsonb, gen_random_uuid(),
      (select i.row_version from public.invoices i where i.id = 'b11b0000-0000-4000-8000-000000002005'))$$, true),
  'error:P0001:INVOICE_LOCKED', 'a 150 charge after a partial payment is refused (add_invoice_item, D-4)');
select is(pg_temp.invoice_state(), '500.00/500.00/issued', 'subtotal and total are unchanged');
select is(pg_temp.as_user('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  pg_temp.pay_sql(300, 'b11b0000-0000-4000-8000-00000000c005'), true),
  '1', 'the balance is paid through record_payment');
select is(pg_temp.invoice_state(), '500.00/500.00/paid', 'the invoice is paid');
-- 05-11d (N-3): a paid invoice's items are locked (no adjustment or refund path before V2-10), and the totals trigger
-- never promotes an invoice to paid (reverify_integrity.test.sql). Before: a later charge reopened the balance and
-- removing it "settled" the invoice again without a payment. V2-10 10-03: clients hold no item write; the guard is checked on the definer path
-- (owner role, the caller's session), which is how the line commands write (they refuse earlier with INVOICE_LOCKED: invoice_item_commands.test.sql).
select is(pg_temp.as_definer('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  $$insert into public.invoice_items (id, tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
    values ('b11b0000-0000-4000-8000-000000002009', 'b11b0000-0000-4000-8000-00000000020a',
            'b11b0000-0000-4000-8000-000000002005', 'other', 'Synthetic extra', 100, 1, 100)$$, true),
  'denied:INVOICE_ITEMS_LOCKED', 'a later charge on the paid invoice is refused (05-11d)');
select is(pg_temp.invoice_state(), '500.00/500.00/paid', 'and the paid invoice is unchanged');
select is(pg_temp.as_definer('b11b0000-0000-4000-8000-000000000202', 'b11b0000-0000-4000-8000-00000000020a',
  $$delete from public.invoice_items where id = 'b11b0000-0000-4000-8000-000000002006'$$, true),
  'denied:INVOICE_ITEMS_LOCKED', 'so is removing one of its charges');
select is(pg_temp.invoice_state(), '500.00/500.00/paid', 'it stays paid with its total');

-- 4. catalogue -----------------------------------------------------------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.invoices', 'UPDATE')
          and not has_any_column_privilege('authenticated', 'public.invoices', 'UPDATE')
          and not has_any_column_privilege('authenticated', 'public.payments', 'INSERT')
          and (select prosecdef from pg_proc where oid = 'public.record_payment(uuid,uuid,numeric,text,text,uuid,text,text,bigint)'::regprocedure),
  'catalogue: no UPDATE on invoices, no INSERT on payments for authenticated; record_payment is SECURITY DEFINER');

select * from finish();
rollback;

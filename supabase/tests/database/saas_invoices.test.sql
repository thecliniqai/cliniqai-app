-- saas_invoices.test.sql — V2-13b plan 13B-04 (migration 000193; SUB-05; SUB §4, §6.6, §14.5; D-13, D-14; T-13B-07).
--   1. grants: no API role writes payments, invoices or sequences; the issue/record functions are service_role only;
--   2. a captured ₹1,768.82 charge for an intra-state clinic (Karnataka, supplier Karnataka): one invoice, CQ/2026-27/000001,
--      149900 + 13491 + 13491 = 176882 = captured, buyer/supplier snapshots, place of supply 29;
--   3. recording the same payment again changes nothing (one invoice, same number); the ₹5 token (refunded) gets no invoice;
--   4. an inter-state clinic: IGST 26982, the next number 000002 (gapless);
--   5. FY rollover: a capture at 31 Mar 23:59 IST is FY 2026-27, one at 1 Apr 00:00 IST is 2027-28 and restarts at 000001;
--   6. a capture that differs from the expected amount: the invoice follows the money (total = captured) and an invoice_mismatch
--      finding fires billing_invoice_mismatch;
--   7. RLS: the owner reads the clinic's invoices and payments, the receptionist and clinic B's owner read none;
--   8. the payment of another clinic's subscription is refused.
-- Synthetic data only; the file rolls back.
begin;
select plan(24);

insert into auth.users (id, email, email_confirmed_at) values
  ('13b04000-0000-4000-8000-000000000101', '13b04-owner-a@example.test', now()),
  ('13b04000-0000-4000-8000-000000000102', '13b04-recep-a@example.test', now()),
  ('13b04000-0000-4000-8000-000000000201', '13b04-owner-b@example.test', now());
insert into public.tenants (id, name) values
  ('13b04000-0000-4000-8000-00000000000a', 'Synthetic 13B-04 Clinic A'),
  ('13b04000-0000-4000-8000-00000000000b', 'Synthetic 13B-04 Clinic B');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('13b04000-0000-4000-8000-000000000101', '13b04000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner A'),
  ('13b04000-0000-4000-8000-000000000102', '13b04000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Recep A'),
  ('13b04000-0000-4000-8000-000000000201', '13b04000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B');
insert into public.billing_profiles (tenant_id, legal_name, state_code) values
  ('13b04000-0000-4000-8000-00000000000a', 'Synthetic Clinic A Pvt Ltd', '29'),
  ('13b04000-0000-4000-8000-00000000000b', 'Synthetic Clinic B LLP', '27');
update public.platform_settings set supplier_gstin = '29AAACC1206D1ZC', supplier_state = '29', supplier_legal_name = 'Synthetic Supplier Pvt Ltd';
update public.tenant_subscriptions s set status = 'active', trial_start = '2026-10-01', trial_end = '2026-10-15', trial_consumed = true,
       current_period_start = '2026-11-15 10:00+05:30', current_period_end = '2026-12-15 10:00+05:30', access_ends_at = '2026-12-16 10:00+05:30',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1),
       provider_subscription_id = case s.tenant_id when '13b04000-0000-4000-8000-00000000000a' then 'sub_T13b04A' else 'sub_T13b04B' end
 where s.tenant_id in ('13b04000-0000-4000-8000-00000000000a', '13b04000-0000-4000-8000-00000000000b');
delete from billing_internal.saas_invoice_sequences;

create function pg_temp.pay(p_id text, p_amount bigint, p_status text, p_at timestamptz) returns jsonb language sql as $$
  select jsonb_build_object('id', p_id, 'status', p_status, 'amount_paise', p_amount, 'at', p_at) $$;
create function pg_temp.exec_as(p_user uuid, p_header uuid, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_header)::text, true);
  set local role authenticated;
  execute p_sql into v_out;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;

-- 1. Grants ----------------------------------------------------------------------------------------------------------------------
select is(
  array[has_table_privilege('authenticated', 'public.saas_invoices', 'INSERT'), has_table_privilege('authenticated', 'public.saas_invoices', 'UPDATE'),
        has_table_privilege('authenticated', 'public.saas_payments', 'INSERT'), has_table_privilege('service_role', 'public.saas_invoices', 'INSERT'),
        has_table_privilege('service_role', 'public.saas_invoices', 'UPDATE'), has_table_privilege('authenticated', 'billing_internal.saas_invoice_sequences', 'SELECT'),
        has_function_privilege('authenticated', 'billing_internal.issue_invoice(uuid, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.record_payment(uuid, jsonb, text, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_record_payment_system(jsonb, timestamptz)', 'EXECUTE'),
        has_function_privilege('anon', 'public.billing_record_payment_system(jsonb, timestamptz)', 'EXECUTE')],
  array[false, false, false, false, false, false, false, false, false, false], 'no API role writes invoices or payments or reaches the issuers');

-- 2. Intra-state charge ------------------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000a', pg_temp.pay('pay_T13b04tok', 500, 'refunded', '2026-11-01 15:00+05:30'),
            'sub_T13b04A', 'upi', now()) ->> 'invoice_id'), null, 'the refunded ₹5 mandate token gets no invoice');
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000a', pg_temp.pay('pay_T13b04A1', 176882, 'captured', '2026-11-15 10:05+05:30'),
            'sub_T13b04A', 'upi', now()) ->> 'invoice_new')::boolean, true, 'a captured ₹1,768.82 charge is invoiced');
select is((select number from public.saas_invoices where tenant_id = '13b04000-0000-4000-8000-00000000000a'), 'CQ/2026-27/000001', 'the first number of FY 2026-27');
select is((select array[gross_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise] from public.saas_invoices
            where tenant_id = '13b04000-0000-4000-8000-00000000000a'), array[149900, 149900, 13491, 13491, 0, 176882]::bigint[],
  'intra-state: ₹1,499.00 + ₹134.91 + ₹134.91 = ₹1,768.82');
select is((select place_of_supply || '|' || (buyer ->> 'legal_name') || '|' || (supplier ->> 'gstin') || '|' || sac from public.saas_invoices
            where tenant_id = '13b04000-0000-4000-8000-00000000000a'), '29|Synthetic Clinic A Pvt Ltd|29AAACC1206D1ZC|998314',
  'buyer and supplier snapshots, SAC and place of supply');
select ok((select pdf_sha256 ~ '^[0-9a-f]{64}$' from public.saas_invoices where tenant_id = '13b04000-0000-4000-8000-00000000000a'), 'the content hash is stored');

-- 3. Idempotent ------------------------------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000a', pg_temp.pay('pay_T13b04A1', 176882, 'captured', '2026-11-15 10:05+05:30'),
            'sub_T13b04A', 'upi', now()) ->> 'invoice_new')::boolean, false, 'recording the same payment again issues nothing new');
select is((select count(*)::int from public.saas_invoices where tenant_id = '13b04000-0000-4000-8000-00000000000a'), 1, 'still one invoice');
select is((select count(*)::int from public.saas_payments where tenant_id = '13b04000-0000-4000-8000-00000000000a'), 2, 'two payments (token, charge)');

-- 4. Inter-state, gapless ------------------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000b', pg_temp.pay('pay_T13b04B1', 176882, 'captured', '2026-11-16 10:05+05:30'),
            'sub_T13b04B', 'card', now()) ->> 'invoice_number'), 'CQ/2026-27/000002', 'the next number is 000002 (gapless)');
select is((select array[cgst_paise, sgst_paise, igst_paise, total_paise] from public.saas_invoices where tenant_id = '13b04000-0000-4000-8000-00000000000b'),
  array[0, 0, 26982, 176882]::bigint[], 'inter-state: IGST ₹269.82');

-- 5. FY rollover at 1 Apr 00:00 IST -----------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000b', pg_temp.pay('pay_T13b04B2', 176882, 'captured', '2027-03-31 23:59+05:30'),
            'sub_T13b04B', 'card', now()) ->> 'invoice_number'), 'CQ/2026-27/000003', '31 Mar 23:59 IST is still FY 2026-27');
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000b', pg_temp.pay('pay_T13b04B3', 176882, 'captured', '2027-04-01 00:00+05:30'),
            'sub_T13b04B', 'card', now()) ->> 'invoice_number'), 'CQ/2027-28/000001', '1 Apr 00:00 IST starts FY 2027-28 at 000001');

-- 6. Mismatch ----------------------------------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b04000-0000-4000-8000-00000000000a', pg_temp.pay('pay_T13b04A2', 88442, 'captured', '2026-12-15 10:05+05:30'),
            'sub_T13b04A', 'upi', now()) ->> 'total_paise')::bigint, 88442::bigint, 'an unexpected amount: the invoice total equals the capture');
select is((select array[taxable_paise, cgst_paise, sgst_paise] from public.saas_invoices i join public.saas_payments p on p.id = i.payment_id
            where p.provider_payment_id = 'pay_T13b04A2'), array[74950, 6746, 6746]::bigint[], 'taxable back-calculated: 74950 + 6746 + 6746');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'invoice_mismatch' and tenant_id = '13b04000-0000-4000-8000-00000000000a'), 1,
  'and an invoice_mismatch finding is recorded');
select is((select firing from ops.alert_rule_billing_invoice_mismatch('{"window_hours": 24}')), true, 'which fires billing_invoice_mismatch');

-- 7. RLS -----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.exec_as('13b04000-0000-4000-8000-000000000101', '13b04000-0000-4000-8000-00000000000a', $s$select count(*)::text from public.saas_invoices$s$), '2',
  'the owner reads the clinic''s invoices');
select is(pg_temp.exec_as('13b04000-0000-4000-8000-000000000101', '13b04000-0000-4000-8000-00000000000a', $s$select count(*)::text from public.saas_payments$s$), '3',
  'and its payments');
select is(pg_temp.exec_as('13b04000-0000-4000-8000-000000000102', '13b04000-0000-4000-8000-00000000000a', $s$select count(*)::text from public.saas_invoices$s$), '0',
  'the receptionist reads none');
select is(pg_temp.exec_as('13b04000-0000-4000-8000-000000000201', '13b04000-0000-4000-8000-00000000000b', $s$select count(*)::text from public.saas_invoices where tenant_id = '13b04000-0000-4000-8000-00000000000a'$s$), '0',
  'clinic B''s owner reads none of clinic A''s invoices');

-- 8. Another clinic's subscription -------------------------------------------------------------------------------------------------------
select throws_ok($s$select billing_internal.record_payment('13b04000-0000-4000-8000-00000000000a', jsonb_build_object('id', 'pay_T13b04X', 'status', 'captured',
                   'amount_paise', 176882, 'at', now()), 'sub_T13b04B', 'upi', now())$s$, 'P0001', 'PROVIDER_SUBSCRIPTION_MISMATCH',
  'a payment of another clinic''s subscription is refused');
select throws_ok($s$select billing_internal.record_payment('13b04000-0000-4000-8000-00000000000b', pg_temp.pay('pay_T13b04A1', 176882, 'captured', now()), 'sub_T13b04B', 'upi', now())$s$,
  'P0001', 'PROVIDER_SUBSCRIPTION_MISMATCH', 'a payment id already recorded for another clinic is refused');

select * from finish();
rollback;

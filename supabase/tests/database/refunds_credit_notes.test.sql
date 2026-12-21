-- refunds_credit_notes.test.sql — V2-13b plan 13B-07 (migration 000193; SUB-COUPON-04/05; SUB §14.7, §14.10 items 3, 5; D-16; T-13B-09).
--   1. grants: no API role reads saas_refunds or reaches the refund functions; a clinic owner and an aal1 platform admin are refused;
--   2. a full refund of an ₹884.42 invoice → credit note 74950 + 6746 + 6746 = 88442 (an exact reversal), CQ/CN/<fy>/000001;
--   3. two partial refunds and the final remainder: the credit notes sum exactly to the invoice, line by line; a fourth is refused
--      (REFUND_EXCEEDS_CAPTURED); refunds never change access;
--   4. idempotent: the same provider refund settled twice changes nothing (one credit note); the 6-month guard (REFUND_TOO_OLD);
--   5. a refund made in the Razorpay Dashboard is imported (refund_imported finding, billing_refund_attention fires); a failed refund
--      is recorded with a finding;
--   6. refund.* webhooks enqueue billing.sync_refund; a charge after the owner's cancel gets an automatic cancel_race refund (D-16);
--   7. audit: platform_audit_log refund.requested, subscription_events refund.* and credit_note.issued; credit_note_reporting_due.
-- Synthetic data only; the file rolls back.
begin;
select plan(35);

insert into auth.users (id, email, email_confirmed_at) values
  ('13b07000-0000-4000-8000-000000000001', '13b07-platform-admin@example.test', now()),
  ('13b07000-0000-4000-8000-000000000101', '13b07-owner-a@example.test', now()),
  ('13b07000-0000-4000-8000-000000000102', '13b07-owner-b@example.test', now()),
  ('13b07000-0000-4000-8000-000000000103', '13b07-owner-c@example.test', now());
insert into public.platform_admins (user_id, granted_by) values ('13b07000-0000-4000-8000-000000000001', '13b07000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values
  ('13b07000-0000-4000-8000-00000000000a', 'Synthetic 13B-07 Clinic A'),
  ('13b07000-0000-4000-8000-00000000000b', 'Synthetic 13B-07 Clinic B'),
  ('13b07000-0000-4000-8000-00000000000c', 'Synthetic 13B-07 Clinic C');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('13b07000-0000-4000-8000-000000000101', '13b07000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner A'),
  ('13b07000-0000-4000-8000-000000000102', '13b07000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B'),
  ('13b07000-0000-4000-8000-000000000103', '13b07000-0000-4000-8000-00000000000c', 'owner', 'active', 'Synthetic Owner C');
insert into public.billing_profiles (tenant_id, legal_name, state_code) values
  ('13b07000-0000-4000-8000-00000000000a', 'Synthetic Clinic A Pvt Ltd', '29'),
  ('13b07000-0000-4000-8000-00000000000b', 'Synthetic Clinic B Pvt Ltd', '29'),
  ('13b07000-0000-4000-8000-00000000000c', 'Synthetic Clinic C Pvt Ltd', '27');
update public.platform_settings set supplier_gstin = '29AAACC1206D1ZC', supplier_state = '29', supplier_legal_name = 'Synthetic Supplier Pvt Ltd',
       credit_notes_reported_through_fy = null;
update public.tenant_subscriptions s set status = 'active', trial_start = now() - interval '40 days', trial_end = now() - interval '26 days',
       trial_consumed = true, current_period_start = now() - interval '1 day', current_period_end = now() + interval '29 days',
       access_ends_at = now() + interval '30 days',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1),
       provider_subscription_id = 'sub_T13b07' || right(s.tenant_id::text, 1)
 where s.tenant_id in ('13b07000-0000-4000-8000-00000000000a', '13b07000-0000-4000-8000-00000000000b', '13b07000-0000-4000-8000-00000000000c');
delete from billing_internal.saas_invoice_sequences;

create function pg_temp.t(p text) returns uuid language sql as $$ select ('13b07000-0000-4000-8000-00000000000' || p)::uuid $$;
create function pg_temp.pay(p_tenant text, p_id text, p_amount bigint, p_at timestamptz) returns uuid language sql as $$
  select (billing_internal.record_payment(pg_temp.t(p_tenant), jsonb_build_object('id', p_id, 'status', 'captured', 'amount_paise', p_amount, 'at', p_at),
          'sub_T13b07' || p_tenant, 'upi', now()) ->> 'payment_id')::uuid $$;
-- What the job does after the provider answered: settle the provider's refund (the receipt is our idempotency key).
create function pg_temp.settle(p_refund uuid, p_provider_id text, p_status text default 'processed') returns jsonb language sql as $$
  select billing_internal.settle_refund(jsonb_build_object('id', p_provider_id, 'payment_id', p.provider_payment_id, 'amount', r.amount_paise,
                                                           'status', p_status, 'receipt', r.idempotency_key), now())
    from billing_internal.saas_refunds r join public.saas_payments p on p.id = r.saas_payment_id where r.id = p_refund $$;
create function pg_temp.lines(p_tenant text) returns text language sql as $$
  select string_agg(i.number || ':' || i.taxable_paise || '+' || i.cgst_paise || '+' || i.sgst_paise || '+' || i.igst_paise || '=' || i.total_paise, ' ' order by i.seq)
    from public.saas_invoices i where i.tenant_id = pg_temp.t(p_tenant) and i.doc_type = 'credit_note' $$;
create function pg_temp.exec_as(p_user uuid, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text, true);
  set local role authenticated;
  begin
    execute p_sql into v_out;
  exception when others then
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;

-- Invoices: A ₹884.42 (back-calculated 74950 + 6746 + 6746), B and C ₹1,768.82 (C inter-state).
select set_config('t.pay_a', pg_temp.pay('a', 'pay_T13b07A1', 88442, now() - interval '1 day')::text, true);
select set_config('t.pay_b', pg_temp.pay('b', 'pay_T13b07B1', 176882, now() - interval '1 day')::text, true);
select set_config('t.pay_c', pg_temp.pay('c', 'pay_T13b07C1', 176882, now() - interval '1 day')::text, true);

-- 1. Grants ------------------------------------------------------------------------------------------------------------------------
select is(array[has_table_privilege('authenticated', 'billing_internal.saas_refunds', 'SELECT'),
                has_table_privilege('service_role', 'billing_internal.saas_refunds', 'INSERT'),
                has_function_privilege('authenticated', 'public.billing_refund_system(text, uuid, jsonb, timestamptz)', 'EXECUTE'),
                has_function_privilege('anon', 'platform.refund_payment(uuid, bigint, text, text, text, uuid)', 'EXECUTE')],
  array[false, false, false, false], 'no API role reads refunds or reaches the refund entry; the service role writes only through functions');
select is(pg_temp.exec_as('13b07000-0000-4000-8000-000000000101', 'aal2',
            format($$select platform.refund_payment('%s', 100, 'normal', 'goodwill', 'x')::text$$, current_setting('t.pay_a'))),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot refund');
select is(pg_temp.exec_as('13b07000-0000-4000-8000-000000000001', 'aal1',
            format($$select platform.refund_payment('%s', 100, 'normal', 'goodwill', 'x')::text$$, current_setting('t.pay_a'))),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a platform admin at aal1 is refused (MFA required)');

-- 2. Full refund of the ₹884.42 invoice ----------------------------------------------------------------------------------------------
select is((select array[taxable_paise, cgst_paise, sgst_paise, total_paise] from public.saas_invoices where payment_id = current_setting('t.pay_a')::uuid),
  array[74950, 6746, 6746, 88442]::bigint[], 'the ₹884.42 invoice: 74950 + 6746 + 6746');
select set_config('t.access_a', billing_internal.tenant_access_level(pg_temp.t('a'), now()) || '|' ||
                  (select status || '|' || version from public.tenant_subscriptions where tenant_id = pg_temp.t('a')), true);
select set_config('t.rf_a', (platform.refund_payment(current_setting('t.pay_a')::uuid, 88442, 'normal', 'uat_tester', 'tester charged by mistake',
                  '13b07000-0000-4000-8000-000000000001') ->> 'refund_id'), true);
select is((select status || '|' || reason_code || '|' || channel from billing_internal.saas_refunds where id = current_setting('t.rf_a')::uuid),
  'requested|uat_tester|sql', 'the refund is requested (actor rule: sql channel)');
select is((select count(*)::int from ops.jobs where kind = 'billing.refund' and dedupe_key = 'billing.refund:' || current_setting('t.rf_a')), 1,
  'one idempotent billing.refund job in the same transaction');
select is((select action || '|' || channel from public.platform_audit_log where target_tenant_id = pg_temp.t('a') order by occurred_at desc limit 1),
  'refund.requested|sql', 'audit: refund.requested');
select is(pg_temp.settle(current_setting('t.rf_a')::uuid, 'rfnd_T13b07A1') ->> 'outcome', 'processed', 'the provider''s processed refund settles it');
select is(pg_temp.lines('a'), 'CQ/CN/' || private.indian_fy((now() at time zone 'Asia/Kolkata')::date) || '/000001:74950+6746+6746+0=88442',
  'full refund → credit note 74950 + 6746 + 6746 = 88442: the exact reversal, the first CN of the FY');
select is((select refunded_paise || '|' || status from public.saas_payments where id = current_setting('t.pay_a')::uuid), '88442|refunded',
  'the payment is fully refunded');
select is(billing_internal.tenant_access_level(pg_temp.t('a'), now()) || '|' ||
          (select status || '|' || version from public.tenant_subscriptions where tenant_id = pg_temp.t('a')), current_setting('t.access_a'),
  'a refund never changes access (same level, status and version)');
select is((select string_agg(type, ',' order by occurred_at, type) from public.subscription_events
            where tenant_id = pg_temp.t('a') and type ~ '^(refund|credit_note)\.'), 'credit_note.issued,refund.processed,refund.requested',
  'events: refund.requested, refund.processed, credit_note.issued');

-- 4. Idempotency ------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.settle(current_setting('t.rf_a')::uuid, 'rfnd_T13b07A1') ->> 'outcome', 'unchanged', 'the same refund settled again changes nothing');
select is((select count(*)::int from public.saas_invoices where tenant_id = pg_temp.t('a') and doc_type = 'credit_note'), 1, 'still one credit note');
select throws_ok(format($$select billing_internal.refund_request('%s', 1, 'normal', 'goodwill', 'x', null, 'sql', now())$$, current_setting('t.pay_a')),
  'P0001', 'REFUND_EXCEEDS_CAPTURED', 'nothing left to refund on A');

-- 3. Two partials and the final remainder (B) ---------------------------------------------------------------------------------------------
select set_config('t.rf_b1', billing_internal.refund_request(current_setting('t.pay_b')::uuid, 50000, 'normal', 'goodwill', 'partial one', null, 'sql', now()) ->> 'refund_id', true);
select set_config('t.rf_b2', billing_internal.refund_request(current_setting('t.pay_b')::uuid, 60000, 'optimum', 'goodwill', 'partial two', null, 'sql', now()) ->> 'refund_id', true);
select throws_ok(format($$select billing_internal.refund_request('%s', 66883, 'normal', 'goodwill', 'too much', null, 'sql', now())$$, current_setting('t.pay_b')),
  'P0001', 'REFUND_EXCEEDS_CAPTURED', 'requested refunds hold their amount: one paisa more than the rest is refused');
select set_config('t.rf_b3', billing_internal.refund_request(current_setting('t.pay_b')::uuid, 66882, 'normal', 'goodwill', 'the rest', null, 'sql', now()) ->> 'refund_id', true);
select is(pg_temp.settle(current_setting('t.rf_b1')::uuid, 'rfnd_T13b07B1') ->> 'outcome', 'processed', 'partial one processed');
select is(pg_temp.settle(current_setting('t.rf_b2')::uuid, 'rfnd_T13b07B2') ->> 'outcome', 'processed', 'partial two processed');
select is(pg_temp.settle(current_setting('t.rf_b3')::uuid, 'rfnd_T13b07B3') ->> 'outcome', 'processed', 'the final refund processed');
select is(regexp_replace(pg_temp.lines('b'), 'CQ/CN/[0-9-]+/', '', 'g'),
  '000002:42373+3814+3813+0=50000 000003:50847+4577+4576+0=60000 000004:56680+5100+5102+0=66882',
  'partials by the invoice ratio (half-up, CGST/SGST split), the final takes the remainder; numbers gapless in the CN series');
select is((select array[sum(taxable_paise), sum(cgst_paise), sum(sgst_paise), sum(total_paise)]::bigint[] from public.saas_invoices
            where tenant_id = pg_temp.t('b') and doc_type = 'credit_note'), array[149900, 13491, 13491, 176882]::bigint[],
  'the credit notes of an invoice sum exactly to it, line by line');

-- The 6-month guard (C: a payment captured 7 months ago).
update public.saas_payments set captured_at = now() - interval '7 months' where id = current_setting('t.pay_c')::uuid;
select throws_ok(format($$select platform.refund_payment('%s', 1000, 'normal', 'goodwill', 'late', '13b07000-0000-4000-8000-000000000001')$$, current_setting('t.pay_c')),
  'P0001', 'REFUND_TOO_OLD', 'older than 6 months: refused (the runbook pays out by hand)');
update public.saas_payments set captured_at = now() - interval '1 day' where id = current_setting('t.pay_c')::uuid;
select throws_ok(format($$select platform.refund_payment('%s', 1000, 'normal', 'cancel_race', 'x', '13b07000-0000-4000-8000-000000000001')$$, current_setting('t.pay_c')),
  'P0001', 'INPUT_INVALID', 'cancel_race is the system''s reason, not an admin''s');

-- 5. Dashboard import and a failed refund (C, inter-state) ---------------------------------------------------------------------------------
select is(billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_T13b07Dash', 'payment_id', 'pay_T13b07C1', 'amount', 20000, 'status', 'processed'),
            now()) ->> 'imported', 'true', 'a refund made in the Razorpay Dashboard is imported');
select is((select reason_code || '|' || channel || '|' || status from billing_internal.saas_refunds where provider_refund_id = 'rfnd_T13b07Dash'),
  'other|provider|processed', 'the imported refund is in the ledger');
select is(regexp_replace(pg_temp.lines('c'), 'CQ/CN/[0-9-]+/', '', 'g'), '000005:16949+0+0+3051=20000', 'its credit note (IGST, the invoice ratio)');
select is((select firing from ops.alert_rule_billing_refund_attention('{"window_hours": 24}')), true, 'billing_refund_attention fires on the import');
select set_config('t.rf_c', billing_internal.refund_request(current_setting('t.pay_c')::uuid, 5000, 'normal', 'double_debit', 'x', null, 'sql', now()) ->> 'refund_id', true);
select is(pg_temp.settle(current_setting('t.rf_c')::uuid, 'rfnd_T13b07Fail', 'failed') ->> 'outcome', 'failed', 'a failed refund is recorded');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'refund_failed' and tenant_id = pg_temp.t('c')), 1,
  'a refund_failed finding alerts the PO');

-- 6. Webhooks and the charge-after-cancel race ----------------------------------------------------------------------------------------
select is(billing_internal.record_webhook_event('evtT13b07R1', 'refund.processed', null,
            '{"refund": {"id": "rfnd_T13b07W", "payment_id": "pay_T13b07C1", "amount": 100, "status": "processed"}}'::jsonb, now()) ->> 'enqueued',
  'true', 'refund.* webhook → one billing.sync_refund job');
select is((select payload::text from ops.jobs where dedupe_key = 'billing.sync_refund:pay_T13b07C1:evtT13b07R1'),
  '{"event_id": "evtT13b07R1", "payment_id": "pay_T13b07C1"}', 'the job carries the payment id and the event id only');
update public.tenant_subscriptions set cancel_at_period_end = true, cancel_source = 'owner', canceled_at = now() - interval '2 hours'
 where tenant_id = pg_temp.t('b');
select isnt(billing_internal.record_payment(pg_temp.t('b'), jsonb_build_object('id', 'pay_T13b07B2', 'status', 'captured', 'amount_paise', 176882,
            'at', now() - interval '1 hour'), 'sub_T13b07b', 'upi', now()) ->> 'cancel_race_refund', null,
  'a charge captured after the owner cancelled gets an automatic refund (D-16)');
select is((select r.reason_code || '|' || r.amount_paise || '|' || r.channel from billing_internal.saas_refunds r
            join public.saas_payments p on p.id = r.saas_payment_id where p.provider_payment_id = 'pay_T13b07B2'), 'cancel_race|176882|system',
  'the full amount, reason cancel_race, actor system, once per payment');

-- 7. GST reporting reminder -------------------------------------------------------------------------------------------------------------
select is((select firing from ops.alert_rule_credit_note_reporting_due('{"days_before": 400}')), true,
  'credit notes of an FY not marked reported fire within the window before 30 November after the FY');
update public.platform_settings set credit_notes_reported_through_fy = private.indian_fy((now() at time zone 'Asia/Kolkata')::date);
select is((select firing from ops.alert_rule_credit_note_reporting_due('{"days_before": 400}')), false, 'marked reported: quiet');

select * from finish();
rollback;

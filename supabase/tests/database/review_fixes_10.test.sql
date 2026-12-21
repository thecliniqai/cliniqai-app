-- review_fixes_10.test.sql — V2-10 10-06 review fixes (migration 000145).
--   1. M-1: public.billing_collections has no per-row helper (private.collections_bill_matches is gone), is planned per call, and `totals: false` answers
--      the rows without the totals (a non-boolean is refused); the status and doctor filters still answer the right rows and totals;
--   2. L-2: a refund by a method is capped at what that method collected net on the bill (the reviewer's cash / UPI / card case); void refunds each
--      method's money by that method (one row per method), whatever method is given;
--   3. L-3: the line commands and the correction commands refuse a NULL p_expected_version (INPUT_INVALID, nothing written); a replay is still answered
--      first; another clinic's bill is still INVOICE_NOT_FOUND;
--   4. item 7: a bill discounted to 0 and a bill created at 0 (a discount above its first line) are paid, with every line written;
--   5. item 6: the daily summary's bills exclude cancelled and void bills;
--   6. L-4(a): invoice.collections_export is a member action with the range, row count and filter names as metadata.
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(32);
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
  ('c1450000-0000-4000-8000-000000000101', 'c145-owner-a@example.test'),
  ('c1450000-0000-4000-8000-000000000102', 'c145-doctor-a@example.test'),
  ('c1450000-0000-4000-8000-000000000104', 'c145-receptionist-a@example.test'),
  ('c1450000-0000-4000-8000-000000000201', 'c145-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1450000-0000-4000-8000-00000000000a', 'Synthetic 000145 Clinic A', 'Asia/Kolkata'),
  ('c1450000-0000-4000-8000-00000000000b', 'Synthetic 000145 Clinic B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1450000-0000-4000-8000-00000000000a', 'c1450000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1450000-0000-4000-8000-000000000101', 'c1450000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1450000-0000-4000-8000-000000000102', 'c1450000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('c1450000-0000-4000-8000-000000000104', 'c1450000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1450000-0000-4000-8000-000000000201', 'c1450000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1450000-0000-4000-8000-000000001001', 'c1450000-0000-4000-8000-00000000000a', 'Synthetic Fix Patient A', '+919000014501', 'c1450000-0000-4000-8000-000000000101'),
  ('c1450000-0000-4000-8000-000000001002', 'c1450000-0000-4000-8000-00000000000b', 'Synthetic Fix Patient B', '+919000014502', 'c1450000-0000-4000-8000-000000000201');
-- Visits 2001..2009 of clinic A (2005: clinic B), the doctor's, completed.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by)
select ('c1450000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 5 then 'c1450000-0000-4000-8000-00000000000b'::uuid else 'c1450000-0000-4000-8000-00000000000a'::uuid end,
       case when n = 5 then 'c1450000-0000-4000-8000-000000001002'::uuid else 'c1450000-0000-4000-8000-000000001001'::uuid end,
       case when n = 5 then 'c1450000-0000-4000-8000-000000000201'::uuid else 'c1450000-0000-4000-8000-000000000102'::uuid end,
       'walk_in', 'completed',
       case when n = 5 then 'c1450000-0000-4000-8000-000000000201'::uuid else 'c1450000-0000-4000-8000-000000000104'::uuid end
  from generate_series(1, 9) n;
-- 3001 ₹1000 paid in cash (L-2); 3002 ₹650 issued with one line (L-3); 3003 ₹300 issued with one line (discount to 0); 3005 clinic B;
-- 3007 ₹100 issued, 3008 ₹200 cancelled, 3009 ₹300 void: created on 5 May 2026 (the summary, item 6). 3001..3003 on 10 June 2026.
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status, created_at)
select ('c1450000-0000-4000-8000-00000000300' || n)::uuid,
       case when n = 5 then 'c1450000-0000-4000-8000-00000000000b'::uuid else 'c1450000-0000-4000-8000-00000000000a'::uuid end,
       ('c1450000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 5 then 'c1450000-0000-4000-8000-000000001002'::uuid else 'c1450000-0000-4000-8000-000000001001'::uuid end,
       'INV-C145-' || n, t, t, s, c
  from (values (1, 1000, 'issued', timestamptz '2026-06-10 09:00+05:30'), (2, 650, 'issued', timestamptz '2026-06-10 09:00+05:30'),
               (3, 300, 'issued', timestamptz '2026-06-10 09:00+05:30'), (5, 500, 'issued', timestamptz '2026-06-10 09:00+05:30'),
               (7, 100, 'issued', timestamptz '2026-05-05 09:00+05:30'), (8, 200, 'cancelled', timestamptz '2026-05-05 10:00+05:30'),
               (9, 300, 'void', timestamptz '2026-05-05 11:00+05:30')) v(n, t, s, c);
insert into public.invoice_items (id, tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
select ('c1450000-0000-4000-8000-00000000400' || substr(i.invoice_number, 10))::uuid, i.tenant_id, i.id, 'consultation', 'OPD Consultation Fee',
       i.total_amount, 1, i.total_amount
  from public.invoices i where i.invoice_number like 'INV-C145-%';
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by, recorded_at) values
  ('c1450000-0000-4000-8000-00000000000a', 'c1450000-0000-4000-8000-000000003001', 1000, 'cash', 'c1450000-0000-4000-8000-000000000104', '2026-06-10 10:00+05:30');
update public.invoices set status = 'paid' where invoice_number = 'INV-C145-1';

create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1450000-0000-4000-8000-000000000' || p_user)::uuid, 'session_id', ('c1450000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1450000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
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
create function pg_temp.inv(p text) returns uuid language sql as $f$ select ('c1450000-0000-4000-8000-00000000300' || p)::uuid $f$;
create function pg_temp.item(p text) returns uuid language sql as $f$ select ('c1450000-0000-4000-8000-00000000400' || p)::uuid $f$;
create function pg_temp.ver(p text) returns bigint language sql as $f$ select i.row_version from public.invoices i where i.id = pg_temp.inv(p) $f$;
create function pg_temp.err(p_out text) returns text language sql as $f$ select case when p_out like 'error:%' then p_out else 'ok' end $f$;
create function pg_temp.refund(p text, p_amount numeric, p_method text, p_version bigint, p_request uuid default gen_random_uuid()) returns text language sql as $f$
  select pg_temp.as_user('101', format($q$ select public.refund_payment(%L, %L, %L, %L, 'billing_error', %L, %L)::text $q$,
         'c1450000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), p_amount, p_method, p_request, p_version))
$f$;
create function pg_temp.collections(p_user text, p_from date, p_filters jsonb) returns jsonb language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.billing_collections(%L, %L, %L, %L, null, 50)::text $q$,
         'c1450000-0000-4000-8000-00000000000a'::uuid, p_from, p_from, p_filters))::jsonb
$f$;
create function pg_temp.refund_rows(p text) returns text language sql as $f$
  select coalesce(string_agg(r.amount::text || ':' || r.kind || ':' || r.payment_method, ',' order by r.kind, r.payment_method, r.amount), '')
    from public.invoice_refunds r where r.invoice_id = pg_temp.inv(p)
$f$;

-- 1. M-1 ------------------------------------------------------------------------------------------------------------------------------------------
select is((select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private' and p.proname = 'collections_bill_matches'),
  0, 'M-1: the per-row helper private.collections_bill_matches is gone');
select ok((select 'plan_cache_mode=force_custom_plan' = any (p.proconfig) and not p.prosecdef from pg_proc p where p.oid = 'public.billing_collections(uuid, date, date, jsonb, jsonb, integer)'::regprocedure),
  'M-1: billing_collections stays INVOKER and is planned per call (plan_cache_mode = force_custom_plan)');
select is((select jsonb_typeof(c -> 'totals') = 'null' and jsonb_array_length(c -> 'rows') = 1 from pg_temp.collections('104', '2026-06-10', '{"totals": false}') c),
  true, 'M-1: totals false answers the page without the totals (the CSV''s later pages)');
select is(pg_temp.collections('104', '2026-06-10', '{"totals": "no"}'), null, 'M-1: a non-boolean totals is refused (NULL)');
select is((select (c -> 'totals' ->> 'count') || ':' || (c -> 'totals' ->> 'net') from pg_temp.collections('104', '2026-06-10', '{"status": "paid"}') c),
  '1:1000.00', 'M-1: the status filter joins the bill (the paid bill''s ₹1,000)');
select is((select (c -> 'totals' ->> 'count') || ':' || jsonb_array_length(c -> 'rows') from pg_temp.collections('104', '2026-06-10', '{"status": "issued"}') c),
  '0:0', 'M-1: the status filter excludes the other bills'' movements');
select is((select (c -> 'totals' ->> 'count') || ':' || (c -> 'rows' -> 0 ->> 'doctor_name')
             from pg_temp.collections('104', '2026-06-10', '{"doctor": "c1450000-0000-4000-8000-000000000102"}') c),
  '1:Synthetic Doctor A', 'M-1: the doctor filter joins the bill''s visit');
select is((select (c -> 'totals' ->> 'count') from pg_temp.collections('104', '2026-06-10', '{"doctor": "c1450000-0000-4000-8000-000000000101"}') c),
  '0', 'M-1: another doctor''s filter answers no movement');

-- 2. L-2: money goes back the way it came (the reviewer's case: ₹1000 cash, ₹600 cash refund, ₹600 UPI, then a void "by card") -------------------
select is(pg_temp.err(pg_temp.refund('1', 100, 'card', pg_temp.ver('1'))), 'error:P0001:REFUND_METHOD_EXCEEDS_COLLECTED',
  'L-2: a card refund of a bill paid in cash is refused');
select is(pg_temp.refund_rows('1'), '', 'L-2: the refused refund wrote nothing');
select is((pg_temp.refund('1', 600, 'cash', pg_temp.ver('1'))::jsonb ->> 'net_paid'), '400.00', 'L-2: ₹600 of the cash goes back in cash');
select is((pg_temp.as_user('104', format($q$ select public.record_payment(%L, %L, 600, 'upi', null, %L, null, null, %L)::text $q$,
                                         'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('1'), gen_random_uuid(), pg_temp.ver('1')))::jsonb ->> 'invoice_status'),
  'paid', 'L-2: the reappeared ₹600 is collected by UPI');
select is(pg_temp.err(pg_temp.refund('1', 700, 'upi', pg_temp.ver('1'))), 'error:P0001:REFUND_METHOD_EXCEEDS_COLLECTED',
  'L-2: a UPI refund above the ₹600 UPI collected is refused (although ₹1,000 is held)');
select is(pg_temp.err(pg_temp.refund('1', 401, 'cash', pg_temp.ver('1'))), 'error:P0001:REFUND_METHOD_EXCEEDS_COLLECTED',
  'L-2: a cash refund above the ₹400 cash still held is refused');
select is((pg_temp.as_user('101', format($q$ select public.void_invoice(%L, %L, 'duplicate', 'card', %L, %L)::text $q$,
                                         'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('1'), gen_random_uuid(), pg_temp.ver('1')))::jsonb ->> 'refund_amount')
          || '|' || pg_temp.refund_rows('1'),
  '1000.00|600.00:refund:cash,400.00:void:cash,600.00:void:upi', 'L-2: the void "by card" refunds ₹400 in cash and ₹600 by UPI (one row per method), none by card');
select is((select (a.metadata ->> 'amount') || ':' || (a.metadata ->> 'payment_method') from public.audit_logs a where a.action = 'invoice.void' and a.entity_id = pg_temp.inv('1')),
  '1000.00:cash,upi', 'L-2: the invoice.void audit row names the methods refunded');
select is((select (c -> 'totals' -> 'by_method' -> 'card' ->> 'refunded') || ':' || (c -> 'totals' -> 'by_method' -> 'cash' ->> 'net') || ':'
                  || (c -> 'totals' -> 'by_method' -> 'upi' ->> 'net')
             from pg_temp.collections('104', null, '{}') c),
  '0:-1000.00:0.00', 'L-2: the register''s card column shows no refund (today''s refunds by the methods that collected)');

-- 3. L-3: the version is required at the database -------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.as_user('104', format($q$ select public.add_invoice_item(%L, %L, '{"item_type":"other","description":"No version","unit_price":10}'::jsonb, gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2'))))
          || ' ' || pg_temp.err(pg_temp.as_user('104', format($q$ select public.update_invoice_item(%L, %L, %L, '{"item_type":"consultation","description":"OPD Consultation Fee","unit_price":600}'::jsonb, gen_random_uuid(), null)::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2'), pg_temp.item('2'))))
          || ' ' || pg_temp.err(pg_temp.as_user('104', format($q$ select public.remove_invoice_item(%L, %L, %L, gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2'), pg_temp.item('2'))))
          || ' ' || pg_temp.err(pg_temp.as_user('104', format($q$ select public.set_invoice_discount(%L, %L, 50, gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2')))),
  'error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID',
  'L-3: add, update, remove and discount without a version are INPUT_INVALID');
select is((select count(*)::text || ':' || sum(it.total_price)::text from public.invoice_items it where it.invoice_id = pg_temp.inv('2'))
          || ':' || (select i.total_amount::text || ':' || i.discount::text from public.invoices i where i.id = pg_temp.inv('2')),
  '1:650.00:650.00:0.00', 'L-3: the refused line commands wrote nothing');
select is(pg_temp.err(pg_temp.as_user('104', format($q$ select public.cancel_invoice(%L, %L, 'duplicate', gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2'))))
          || ' ' || pg_temp.err(pg_temp.refund('3', 1, 'cash', null))
          || ' ' || pg_temp.err(pg_temp.as_user('101', format($q$ select public.void_invoice(%L, %L, 'duplicate', null, gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2')))),
  'error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID',
  'L-3: cancel, refund and void without a version are INPUT_INVALID');
select is((select string_agg(i.status, ',' order by i.invoice_number) from public.invoices i where i.id in (pg_temp.inv('2'), pg_temp.inv('3')))
          || ':' || pg_temp.refund_rows('3'), 'issued,issued:', 'L-3: the refused corrections changed nothing');
select is(pg_temp.err(pg_temp.as_user('201', format($q$ select public.cancel_invoice(%L, %L, 'duplicate', gen_random_uuid())::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000b', pg_temp.inv('2')), 'b')),
  'error:P0002:INVOICE_NOT_FOUND', 'L-3: another clinic''s bill is still INVOICE_NOT_FOUND without a version');
create temp table c145_cancel as select pg_temp.as_user('104', format($q$ select public.cancel_invoice(%L, %L, 'duplicate', 'c1450000-0000-4000-8000-00000000a001', %L)::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2'), pg_temp.ver('2'))) as out;
select is((select out::jsonb ->> 'invoice_status' from c145_cancel), 'cancelled', 'L-3: the cancel with its version is done');
select is((pg_temp.as_user('104', format($q$ select public.cancel_invoice(%L, %L, 'duplicate', 'c1450000-0000-4000-8000-00000000a001')::text $q$,
                                         'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('2')))::jsonb ->> 'replayed'),
  'true', 'L-3: the same request id without a version replays the stored result (the claim comes before the check)');

-- 4. Item 7: a bill at 0 is paid ------------------------------------------------------------------------------------------------------------------
create temp table c145_disc as select pg_temp.as_user('104', format($q$ select public.set_invoice_discount(%L, %L, 300, gen_random_uuid(), %L)::text $q$,
                                                    'c1450000-0000-4000-8000-00000000000a', pg_temp.inv('3'), pg_temp.ver('3'))) as out;
select is((select (out::jsonb ->> 'invoice_status') || ':' || (out::jsonb ->> 'total_amount') from c145_disc), 'paid:0.00',
  'item 7: a bill discounted to ₹0 answers paid');
select is((select i.status || ':' || i.total_amount::text from public.invoices i where i.id = pg_temp.inv('3')), 'paid:0.00', 'item 7: and is stored paid');
create temp table c145_zero as select pg_temp.as_user('104', format($q$ select public.create_invoice(%L, %L,
      '[{"item_type":"consultation","description":"OPD Consultation Fee","unit_price":100,"quantity":1},{"item_type":"procedure","description":"Synthetic dressing","unit_price":200,"quantity":1}]'::jsonb,
      gen_random_uuid(), 300, 0)::text $q$, 'c1450000-0000-4000-8000-00000000000a', 'c1450000-0000-4000-8000-000000002006')) as out;
select is((select out::jsonb ->> 'status' from c145_zero) || ':' || (select i.status || ':' || i.total_amount::text || ':' || i.subtotal::text
             from public.invoices i where i.visit_id = 'c1450000-0000-4000-8000-000000002006'),
  'paid:paid:0.00:300.00', 'item 7: a bill created at ₹0 (a discount above its first line) is paid, answered and stored');
select is((select count(*)::integer from public.invoice_items it join public.invoices i on i.id = it.invoice_id where i.visit_id = 'c1450000-0000-4000-8000-000000002006'),
  2, 'item 7: both lines were written (the running total passed through ₹0 without locking the bill)');
create temp table c145_full as select pg_temp.as_user('104', format($q$ select public.create_invoice(%L, %L,
      '[{"item_type":"consultation","description":"OPD Consultation Fee","unit_price":100,"quantity":1}]'::jsonb, gen_random_uuid(), 0, 0)::text $q$,
      'c1450000-0000-4000-8000-00000000000a', 'c1450000-0000-4000-8000-000000002004')) as out;
select is((select out::jsonb ->> 'status' from c145_full), 'issued', 'item 7: a bill with something owed is issued as before');

-- 5. Item 6: the summary's bills are the live ones ------------------------------------------------------------------------------------------------
select is((select (c -> 'invoices')::text from pg_temp.collections('104', '2026-05-05', '{"summary": true}') c),
  jsonb_build_object('count', 1, 'billed', 100.00, 'outstanding', 100.00)::text, 'item 6: the cancelled and the void bill are not counted or billed');

-- 6. L-4(a): the export audit action ---------------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.as_user('104', $q$ select public.log_audit('c1450000-0000-4000-8000-00000000000a', 'invoice.collections_export', 'clinic',
      'c1450000-0000-4000-8000-00000000000a', '{"date_from":"2026-06-01","date_to":"2026-06-10","row_count":3,"filter_keys":["method"]}'::jsonb)::text $q$)),
  'ok', 'L-4: invoice.collections_export with the range, row count and filter names is accepted from a member');
select is((select a.actor_role || ':' || (a.metadata ->> 'row_count') || ':' || (a.metadata -> 'filter_keys' ->> 0) from public.audit_logs a
             where a.action = 'invoice.collections_export' and a.tenant_id = 'c1450000-0000-4000-8000-00000000000a'),
  'receptionist:3:method', 'L-4: one audit row with the metadata');

select * from finish();
rollback;

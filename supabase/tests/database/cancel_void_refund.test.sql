-- cancel_void_refund.test.sql — V2-10 10-04 (D-2, D-3, D-5; migration 000143; threats T-10-02 money out above money in, T-10-05 lost update, T-10-07 permission drift).
-- public.cancel_invoice / refund_payment / void_invoice, public.invoice_refunds, private.invoice_balance and public.invoice_sheet:
--   1. catalog: DEFINER commands with search_path and lock_timeout pinned, EXECUTE for authenticated only, p_expected_version last; the private steps have no
--      API grant; the money function and the sheet read are INVOKER; billing:refund is the owner's and the admin's only;
--   2. the table: RLS on, one SELECT policy, SELECT only for authenticated (a direct insert is 42501), the closed CHECKs;
--   3. role matrix: owner and admin refund and void; the receptionist cancels only; doctor and nurse nothing;
--   4. cancel: happy (status, audit with the reason code, one signal, version), the visit is billed again with a new number; money held is
--      INVOICE_HAS_PAYMENTS; a fully refunded bill can be cancelled;
--   5. refund: over-refund refused with nothing written; a refund of a paid bill makes it issued and it is collected again within the balance only;
--      the version moves even when the status does not; stale refused with no row, audit or signal; replay with a stale version answers the stored result;
--   6. void: a partly refunded bill refunds only the rest; nothing held needs no method; money held is refunded by the method that collected it (10-06);
--      void frees the visit;
--   7. closed bills: cancelled and void refuse payments, line edits and every correction;
--   8. reads: invoice_balance, today_board's invoice paid net and its id, sign_and_bill_context paid net (F-5), invoice_sheet (another clinic, roles, shape);
--   9. the correction actions are command-only (log_audit refuses them).
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(69);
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
  ('c1430000-0000-4000-8000-000000000101', 'c143-owner-a@example.test'),
  ('c1430000-0000-4000-8000-000000000102', 'c143-doctor-a@example.test'),
  ('c1430000-0000-4000-8000-000000000103', 'c143-admin-a@example.test'),
  ('c1430000-0000-4000-8000-000000000104', 'c143-receptionist-a@example.test'),
  ('c1430000-0000-4000-8000-000000000105', 'c143-nurse-a@example.test'),
  ('c1430000-0000-4000-8000-000000000201', 'c143-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c1430000-0000-4000-8000-00000000000a', 'Synthetic 000143 Clinic A'),
  ('c1430000-0000-4000-8000-00000000000b', 'Synthetic 000143 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1430000-0000-4000-8000-00000000000a', 'c1430000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1430000-0000-4000-8000-000000000101', 'c1430000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1430000-0000-4000-8000-000000000102', 'c1430000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('c1430000-0000-4000-8000-000000000103', 'c1430000-0000-4000-8000-00000000000a', 'admin', 'Synthetic Admin A'),
  ('c1430000-0000-4000-8000-000000000104', 'c1430000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1430000-0000-4000-8000-000000000105', 'c1430000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('c1430000-0000-4000-8000-000000000201', 'c1430000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1430000-0000-4000-8000-000000001001', 'c1430000-0000-4000-8000-00000000000a', 'Synthetic Refund Patient A', '+919000014301', 'c1430000-0000-4000-8000-000000000101'),
  ('c1430000-0000-4000-8000-000000001002', 'c1430000-0000-4000-8000-00000000000b', 'Synthetic Refund Patient B', '+919000014302', 'c1430000-0000-4000-8000-000000000201');
-- One visit per invoice (one live invoice per visit), the doctor's, completed today; 2005 is clinic B's.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by)
select ('c1430000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 5 then 'c1430000-0000-4000-8000-00000000000b'::uuid else 'c1430000-0000-4000-8000-00000000000a'::uuid end,
       case when n = 5 then 'c1430000-0000-4000-8000-000000001002'::uuid else 'c1430000-0000-4000-8000-000000001001'::uuid end,
       case when n = 5 then 'c1430000-0000-4000-8000-000000000201'::uuid else 'c1430000-0000-4000-8000-000000000102'::uuid end,
       'walk_in', 'waiting',
       case when n = 5 then 'c1430000-0000-4000-8000-000000000201'::uuid else 'c1430000-0000-4000-8000-000000000104'::uuid end
  from generate_series(1, 9) n;
-- 3001 ₹1000 paid (refund, collect again); 3002 ₹650 unpaid (cancel, bill again); 3003 ₹500 with ₹200 paid (cancel refused, refund then void);
-- 3004 cancelled; 3005 clinic B; 3006 ₹300 paid (full refund then cancel); 3007 ₹400 paid (stale, replay); 3008 ₹300 unpaid (void with nothing held);
-- 3009 ₹200 paid (void without a method).
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, total_amount, status)
select ('c1430000-0000-4000-8000-00000000300' || n)::uuid,
       case when n = 5 then 'c1430000-0000-4000-8000-00000000000b'::uuid else 'c1430000-0000-4000-8000-00000000000a'::uuid end,
       ('c1430000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 5 then 'c1430000-0000-4000-8000-000000001002'::uuid else 'c1430000-0000-4000-8000-000000001001'::uuid end,
       'INV-C143-' || n, t, t,
       case when n = 4 then 'cancelled' else 'issued' end
  from (values (1, 1000), (2, 650), (3, 500), (4, 300), (5, 300), (6, 300), (7, 400), (8, 300), (9, 200)) v(n, t);
insert into public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
select i.tenant_id, i.id, 'consultation', 'OPD Consultation Fee', i.total_amount, 1, i.total_amount from public.invoices i where i.invoice_number like 'INV-C143-%';
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by)
select 'c1430000-0000-4000-8000-00000000000a', ('c1430000-0000-4000-8000-00000000300' || n)::uuid, a, 'cash', 'c1430000-0000-4000-8000-000000000104'
  from (values (1, 1000), (3, 200), (6, 300), (7, 400), (9, 200)) v(n, a);
update public.invoices set status = 'paid' where invoice_number in ('INV-C143-1', 'INV-C143-6', 'INV-C143-7', 'INV-C143-9');

-- A new transaction as far as the billing signal can tell (clinic_versions.test.sql): the once-per-transaction marker cleared, the messages gone.
create function pg_temp.fresh() returns void language sql as $f$
  update public.clinic_versions set last_xact = null;
  delete from realtime.messages;
$f$;
create function pg_temp.signals() returns integer language sql as $f$
  select count(*)::integer from realtime.messages where topic = 'today:c1430000-0000-4000-8000-00000000000a' and payload ->> 'domain' = 'billing'
$f$;
-- Runs p_sql as p_user with clinic p_active active: the result text, or 'error:<sqlstate>:<message>' (the subtransaction rolled back).
create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1430000-0000-4000-8000-000000000' || p_user)::uuid, 'session_id', ('c1430000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1430000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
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
create function pg_temp.inv(p text) returns uuid language sql as $f$ select ('c1430000-0000-4000-8000-00000000300' || p)::uuid $f$;
create function pg_temp.visit(p text) returns uuid language sql as $f$ select ('c1430000-0000-4000-8000-00000000200' || p)::uuid $f$;
create function pg_temp.ver(p text) returns bigint language sql as $f$ select i.row_version from public.invoices i where i.id = pg_temp.inv(p) $f$;
create function pg_temp.status(p text) returns text language sql as $f$ select i.status from public.invoices i where i.id = pg_temp.inv(p) $f$;
create function pg_temp.refunds(p text) returns text language sql as $f$
  select count(*)::text || ':' || coalesce(sum(r.amount), 0)::text from public.invoice_refunds r where r.invoice_id = pg_temp.inv(p)
$f$;
create function pg_temp.audits(p_action text, p text) returns integer language sql as $f$
  select count(*)::integer from public.audit_logs a where a.action = p_action and a.entity_id = pg_temp.inv(p)
$f$;
create function pg_temp.cancel(p_user text, p text, p_version bigint, p_reason text default 'billing_error', p_tenant text default 'a') returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.cancel_invoice(%L, %L, %L, %L, %L)::text $q$,
         ('c1430000-0000-4000-8000-00000000000' || p_tenant)::uuid, pg_temp.inv(p), p_reason, gen_random_uuid(), p_version), p_tenant)
$f$;
create function pg_temp.refund(p_user text, p text, p_amount numeric, p_version bigint, p_request uuid default gen_random_uuid(), p_method text default 'cash', p_reason text default 'billing_error') returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.refund_payment(%L, %L, %L, %L, %L, %L, %L)::text $q$,
         'c1430000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), p_amount, p_method, p_reason, p_request, p_version))
$f$;
create function pg_temp.void(p_user text, p text, p_method text, p_version bigint) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.void_invoice(%L, %L, 'duplicate', %L, %L, %L)::text $q$,
         'c1430000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), p_method, gen_random_uuid(), p_version))
$f$;
create function pg_temp.pay(p_user text, p text, p_amount numeric) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.record_payment(%L, %L, %L, 'upi', null, %L)::text $q$,
         'c1430000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), p_amount, gen_random_uuid()))
$f$;
create function pg_temp.bill(p_user text, p text) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.create_invoice(%L, %L, '[{"item_type":"consultation","description":"OPD Consultation Fee","unit_price":650,"quantity":1}]'::jsonb, %L)::text $q$,
         'c1430000-0000-4000-8000-00000000000a'::uuid, pg_temp.visit(p), gen_random_uuid()))
$f$;
create function pg_temp.err(p_out text) returns text language sql as $f$ select case when p_out like 'error:%' then p_out else 'ok' end $f$;
create function pg_temp.balance(p text) returns text language sql as $f$
  select b.paid_total || ':' || b.refunded_total || ':' || b.net_paid || ':' || b.balance_due from private.invoice_balance(pg_temp.inv(p)) b
$f$;

-- 1. Catalog ------------------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(p.proname || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, ','), ' ' order by p.proname)
             from pg_proc p where p.oid in ('public.cancel_invoice(uuid,uuid,text,uuid,bigint)'::regprocedure, 'public.refund_payment(uuid,uuid,numeric,text,text,uuid,bigint)'::regprocedure,
                                            'public.void_invoice(uuid,uuid,text,text,uuid,bigint)'::regprocedure)),
  'cancel_invoice:true:search_path="",lock_timeout=2s refund_payment:true:search_path="",lock_timeout=2s void_invoice:true:search_path="",lock_timeout=2s',
  'the three correction commands are SECURITY DEFINER with search_path and lock_timeout pinned');
select is((select string_agg(distinct a.grantee::regrole::text || ':' || a.privilege_type, ',')
             from pg_proc p cross join lateral aclexplode(p.proacl) a
            where p.oid in ('public.cancel_invoice(uuid,uuid,text,uuid,bigint)'::regprocedure, 'public.refund_payment(uuid,uuid,numeric,text,text,uuid,bigint)'::regprocedure,
                            'public.void_invoice(uuid,uuid,text,text,uuid,bigint)'::regprocedure, 'public.invoice_sheet(uuid,uuid)'::regprocedure)
              and a.grantee <> p.proowner),
  'authenticated:EXECUTE', 'EXECUTE on the three commands and the sheet read is granted to authenticated only (not PUBLIC, anon or service_role)');
select is((select count(*)::integer from pg_proc p where p.oid in ('public.cancel_invoice(uuid,uuid,text,uuid,bigint)'::regprocedure, 'public.refund_payment(uuid,uuid,numeric,text,text,uuid,bigint)'::regprocedure,
                            'public.void_invoice(uuid,uuid,text,text,uuid,bigint)'::regprocedure)
              and pg_get_function_arguments(p.oid) ~ 'p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint$'), 3,
  'each command takes a required p_client_request_id and p_expected_version last, DEFAULT NULL');
select is((select string_agg(r || ':' || has_function_privilege(r, f, 'EXECUTE'), ',' order by r, f)
             from unnest(array['anon', 'authenticated', 'service_role']) r,
                  unnest(array['private.invoice_correction_open(uuid,uuid,bigint)', 'private.invoice_correction_result(uuid,uuid)',
                               'private.step_record_refund(uuid,uuid,numeric,text,text,text,uuid)']) f),
  'anon:false,anon:false,anon:false,authenticated:false,authenticated:false,authenticated:false,service_role:false,service_role:false,service_role:false',
  'the private steps have no API grant');
select is((select string_agg(p.proname || ':' || p.prosecdef::text || ':' || p.provolatile::text, ' ' order by p.proname)
             from pg_proc p where p.oid in ('private.invoice_balance(uuid)'::regprocedure, 'public.invoice_sheet(uuid,uuid)'::regprocedure)),
  'invoice_balance:false:s invoice_sheet:false:s', 'invoice_balance and invoice_sheet are STABLE SECURITY INVOKER (RLS applies to the reader)');
select is((select string_agg(r || ':' || has_function_privilege(r, 'private.invoice_balance(uuid)', 'EXECUTE'), ',' order by r) from unnest(array['anon', 'authenticated', 'service_role']) r),
  'anon:false,authenticated:true,service_role:false', 'invoice_balance: EXECUTE for authenticated only (the invoker reads call it; private is not exposed)');
select is((select string_agg(r || ':' || authz.role_has_permission(r, 'billing:refund'), ',' order by r) from unnest(array['admin', 'doctor', 'nurse', 'owner', 'receptionist']) r),
  'admin:true,doctor:false,nurse:false,owner:true,receptionist:false', 'billing:refund belongs to the owner and the admin only (D-5)');
select throws_ok($$ set local role anon; select public.refund_payment('c1430000-0000-4000-8000-00000000000a', 'c1430000-0000-4000-8000-000000003001', 1, 'cash', 'other', gen_random_uuid()) $$,
  '42501', null, 'anon cannot execute refund_payment');

-- 2. The table ----------------------------------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.invoice_refunds'::regclass), true, 'invoice_refunds has RLS on');
select is((select string_agg(polname || ':' || polcmd::text, ',' order by polname) from pg_policy where polrelid = 'public.invoice_refunds'::regclass), 'invoice_refunds_select:r',
  'one policy: SELECT');
select is((select string_agg(p || ':' || has_table_privilege('authenticated', 'public.invoice_refunds', p), ',' order by p) from unnest(array['DELETE', 'INSERT', 'SELECT', 'UPDATE']) p),
  'DELETE:false,INSERT:false,SELECT:true,UPDATE:false', 'authenticated holds SELECT on invoice_refunds and no write privilege');
select is(pg_temp.err(pg_temp.as_user('101', $q$ insert into public.invoice_refunds (tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id)
                                                 values ('c1430000-0000-4000-8000-00000000000a', 'c1430000-0000-4000-8000-000000003001', 1, 'cash', 'other', 'refund',
                                                         'c1430000-0000-4000-8000-000000000101', gen_random_uuid()) returning id::text $q$)),
  'error:42501:permission denied for table invoice_refunds', 'the owner''s direct refund insert is refused (42501): refunds are written by the commands only');
select throws_ok($$ insert into public.invoice_refunds (tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id)
                    values ('c1430000-0000-4000-8000-00000000000a', 'c1430000-0000-4000-8000-000000003001', 0, 'cash', 'other', 'refund', 'c1430000-0000-4000-8000-000000000101', gen_random_uuid()) $$,
  '23514', null, 'a refund of ₹0 is refused by the CHECK');
select throws_ok($$ insert into public.invoice_refunds (tenant_id, invoice_id, amount, payment_method, reason, kind, recorded_by, command_id)
                    values ('c1430000-0000-4000-8000-00000000000a', 'c1430000-0000-4000-8000-000000003001', 1, 'cash', 'the patient said so', 'refund', 'c1430000-0000-4000-8000-000000000101', gen_random_uuid()) $$,
  '23514', null, 'a free-text reason is refused by the CHECK (closed codes only)');

-- 3. Role matrix ----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.refund('104', '1', 10, pg_temp.ver('1'))) || ' ' || pg_temp.err(pg_temp.void('104', '1', 'cash', pg_temp.ver('1'))),
  'error:42501:FORBIDDEN error:42501:FORBIDDEN', 'the receptionist cannot refund or void (billing:refund, D-5)');
select is(pg_temp.err(pg_temp.refund('102', '1', 10, pg_temp.ver('1'))) || ' ' || pg_temp.err(pg_temp.void('102', '1', 'cash', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.cancel('102', '2', pg_temp.ver('2'))),
  'error:42501:FORBIDDEN error:42501:FORBIDDEN error:42501:FORBIDDEN', 'the doctor can neither refund, void nor cancel (O12, PO-3)');
select is(pg_temp.err(pg_temp.refund('105', '1', 10, pg_temp.ver('1'))) || ' ' || pg_temp.err(pg_temp.void('105', '1', 'cash', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.cancel('105', '2', pg_temp.ver('2'))),
  'error:42501:FORBIDDEN error:42501:FORBIDDEN error:42501:FORBIDDEN', 'the nurse can neither refund, void nor cancel');
select is(pg_temp.refunds('1') || ':' || pg_temp.status('1') || ':' || pg_temp.status('2'), '0:0:paid:issued', 'the refused calls wrote nothing');
select is(pg_temp.err(pg_temp.as_user('201', format($q$ select public.refund_payment('c1430000-0000-4000-8000-00000000000b', %L, 10, 'cash', 'other', gen_random_uuid())::text $q$, pg_temp.inv('1')), 'b')),
  'error:P0002:INVOICE_NOT_FOUND', 'clinic B''s owner cannot reach clinic A''s invoice (INVOICE_NOT_FOUND)');
select is(pg_temp.err(pg_temp.refund('101', '5', 10, null)), 'error:P0002:INVOICE_NOT_FOUND', 'clinic B''s invoice id under clinic A is INVOICE_NOT_FOUND');

-- 4. cancel_invoice -------------------------------------------------------------------------------------------------------------------------------
create temp table c143_v2 as select pg_temp.ver('2') as v;
select pg_temp.fresh();
create temp table c143_cancel as select pg_temp.cancel('104', '2', (select v from c143_v2), 'patient_request') as out;
select is((select (out::jsonb - 'versions')::text from c143_cancel),
  jsonb_build_object('invoice_id', pg_temp.inv('2'), 'invoice_number', 'INV-C143-2', 'invoice_status', 'cancelled', 'total_amount', 650.00, 'paid_total', 0,
                     'refunded_total', 0, 'net_paid', 0, 'balance_due', 0, 'row_version', (select v from c143_v2) + 1, 'replayed', false)::text,
  'cancel: the receptionist cancels an unpaid bill; the result is the closed bill (balance 0) with the new version');
select is((select a.actor_role || ':' || (a.metadata ->> 'reason') || ':' || (a.metadata ->> 'old_status') || ':' || (a.metadata ->> 'new_status')
             from public.audit_logs a where a.action = 'invoice.cancel' and a.entity_id = pg_temp.inv('2')),
  'receptionist:patient_request:issued:cancelled', 'cancel: one invoice.cancel audit row with the reason code');
select is(pg_temp.signals(), 1, 'cancel: one billing signal for the transaction');
create temp table c143_rebill as select pg_temp.bill('104', '2') as out;
select is((select (out::jsonb ->> 'existing') || ':' || (out::jsonb ->> 'status') || ':' || ((out::jsonb ->> 'invoice_id')::uuid <> pg_temp.inv('2'))::text from c143_rebill),
  'false:issued:true', 'cancel frees the visit: a new bill is created for it');
select is((select i.invoice_number from public.invoices i where i.id = ((select out from c143_rebill)::jsonb ->> 'invoice_id')::uuid) <> 'INV-C143-2'
          and (select invoice_number from public.invoices where id = pg_temp.inv('2')) = 'INV-C143-2', true,
  'the new bill has a new number and the cancelled bill keeps its own');
select is(pg_temp.err(pg_temp.cancel('104', '3', pg_temp.ver('3'))), 'error:P0001:INVOICE_HAS_PAYMENTS', 'cancel: a bill with money held is INVOICE_HAS_PAYMENTS (refund or void it)');
select is(pg_temp.err(pg_temp.cancel('104', '1', pg_temp.ver('1'), 'because')), 'error:P0001:INPUT_INVALID', 'cancel: a reason outside the closed codes is INPUT_INVALID');

-- 5. refund_payment -------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.refund('101', '1', 1000.01, pg_temp.ver('1'))), 'error:P0001:REFUND_EXCEEDS_PAID', 'refund: more than was paid is REFUND_EXCEEDS_PAID');
select is(pg_temp.refunds('1') || ':' || pg_temp.status('1') || ':' || pg_temp.audits('invoice.refund', '1'), '0:0:paid:0', 'refund: the over-refund wrote no row, audit or status change');
select is(pg_temp.err(pg_temp.refund('101', '1', 0, pg_temp.ver('1'))) || ' ' || pg_temp.err(pg_temp.refund('101', '1', 1.005, pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.refund('101', '1', 10, pg_temp.ver('1'), gen_random_uuid(), 'cheque')),
  'error:P0001:AMOUNT_INVALID error:P0001:AMOUNT_INVALID error:P0001:METHOD_INVALID', 'refund: ₹0, three decimals and an unknown method are refused');
create temp table c143_v1 as select pg_temp.ver('1') as v;
select pg_temp.fresh();
create temp table c143_refund as select pg_temp.refund('101', '1', 200, (select v from c143_v1), 'c1430000-0000-4000-8000-00000000a001', 'cash') as out;
select is((select (out::jsonb - 'versions' - 'refund_id')::text from c143_refund),
  jsonb_build_object('invoice_id', pg_temp.inv('1'), 'invoice_number', 'INV-C143-1', 'invoice_status', 'issued', 'total_amount', 1000.00, 'paid_total', 1000.00,
                     'refunded_total', 200.00, 'net_paid', 800.00, 'balance_due', 200.00, 'row_version', (select v from c143_v1) + 1, 'replayed', false,
                     'refund_amount', 200)::text,
  'refund: the owner refunds ₹200 of a paid ₹1,000 bill; it is issued again with a balance of ₹200 (D-2)');
select is((select r.amount::text || ':' || r.payment_method || ':' || r.reason || ':' || r.kind || ':' || r.recorded_by::text from public.invoice_refunds r where r.invoice_id = pg_temp.inv('1')),
  '200.00:cash:billing_error:refund:c1430000-0000-4000-8000-000000000101', 'refund: one invoice_refunds row (amount, method, reason code, kind, the owner)');
select is((select (a.metadata ->> 'amount') || ':' || (a.metadata ->> 'refund_id') || ':' || (a.metadata ->> 'old_status') || ':' || (a.metadata ->> 'new_status')
             from public.audit_logs a where a.action = 'invoice.refund' and a.entity_id = pg_temp.inv('1')),
  '200:' || ((select out from c143_refund)::jsonb ->> 'refund_id') || ':paid:issued', 'refund: one invoice.refund audit row with the amount and the refund');
select is(pg_temp.signals(), 1, 'refund: one billing signal for the transaction (the refund row and the status change share it)');
select is((pg_temp.refund('101', '1', 200, (select v from c143_v1), 'c1430000-0000-4000-8000-00000000a001', 'cash')::jsonb - 'replayed')::text,
  ((select out from c143_refund)::jsonb - 'replayed')::text, 'refund: the same request id with the now stale version replays the stored result');
select is(pg_temp.refunds('1'), '1:200.00', 'refund: the replay wrote nothing');
select is(pg_temp.err(pg_temp.refund('101', '1', 10, (select v from c143_v1))), 'error:P0001:ROW_CHANGED', 'refund: a stale version is refused');
select is(pg_temp.refunds('1') || ':' || pg_temp.audits('invoice.refund', '1'), '1:200.00:1', 'refund: the stale refusal wrote no row and no audit row');
select is(pg_temp.err(pg_temp.pay('104', '1', 200.01)), 'error:P0001:OVERPAYMENT', 'collect again: more than the balance reappeared is OVERPAYMENT');
select is((pg_temp.pay('104', '1', 150)::jsonb ->> 'paid_total') || ':' || pg_temp.status('1'), '950.00:issued', 'collect again: ₹150 of the ₹200 balance (paid_total is net of refunds)');
select is((pg_temp.pay('104', '1', 50)::jsonb ->> 'invoice_status') || ':' || pg_temp.balance('1'), 'paid:1200.00:200.00:1000.00:0.00', 'collect again: the last ₹50 makes it paid; invoice_balance agrees');
select is(pg_temp.err(pg_temp.as_user('104', format($q$ select public.add_invoice_item(%L, %L, '{"item_type":"other","description":"After refund","unit_price":1}'::jsonb, gen_random_uuid(), %s)::text $q$,
                                                    'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('1'), pg_temp.ver('1')))),
  'error:P0001:INVOICE_LOCKED', 'a refunded bill''s lines stay locked (D-4: refund or void, then bill again)');
create temp table c143_v7 as select pg_temp.ver('7') as v;
select is((pg_temp.refund('103', '7', 50, (select v from c143_v7))::jsonb ->> 'row_version')::bigint, (select v from c143_v7) + 1, 'refund: the admin refunds too, and the version moves');
create temp table c143_v7b as select pg_temp.ver('7') as v;
select is(pg_temp.status('7') || ':' || ((pg_temp.refund('103', '7', 50, (select v from c143_v7b))::jsonb ->> 'row_version')::bigint - (select v from c143_v7b)),
  'issued:1', 'refund: a second refund that leaves the status issued still moves the version (a stale screen is told)');
-- A full refund leaves nothing held: the bill can then be cancelled.
select is((pg_temp.refund('101', '6', 300, pg_temp.ver('6'))::jsonb ->> 'net_paid') || ':' || pg_temp.status('6'), '0.00:issued', 'refund: the whole ₹300 refunded, nothing held');
select is(pg_temp.cancel('104', '6', pg_temp.ver('6'))::jsonb ->> 'invoice_status', 'cancelled', 'cancel: a fully refunded bill can be cancelled');

-- 6. void_invoice ---------------------------------------------------------------------------------------------------------------------------------
select is((pg_temp.refund('101', '3', 50, pg_temp.ver('3'))::jsonb ->> 'net_paid'), '150.00', 'void setup: ₹50 of the ₹200 collected on bill 3 refunded');
create temp table c143_v3 as select pg_temp.ver('3') as v;
select pg_temp.fresh();
create temp table c143_void as select pg_temp.void('103', '3', 'card', (select v from c143_v3)) as out;
select is((select (out::jsonb ->> 'invoice_status') || ':' || (out::jsonb ->> 'refund_amount') || ':' || (out::jsonb ->> 'refunded_total') || ':' || (out::jsonb ->> 'net_paid')
                  || ':' || (out::jsonb ->> 'balance_due') from c143_void),
  'void:150.00:200.00:0.00:0', 'void: a partly refunded bill refunds only the rest (₹150), then it is void with nothing held and no balance');
select is((select string_agg(r.amount::text || ':' || r.kind || ':' || r.payment_method, ',' order by r.recorded_at, r.amount) from public.invoice_refunds r where r.invoice_id = pg_temp.inv('3')),
  '50.00:refund:cash,150.00:void:cash', 'void: one void row for what was still held, after the earlier refund (by the method that collected it: 10-06 L-2, the given card is ignored)');
select is((select a.actor_role || ':' || (a.metadata ->> 'amount') || ':' || (a.metadata ->> 'reason') || ':' || (a.metadata ->> 'new_status')
             from public.audit_logs a where a.action = 'invoice.void' and a.entity_id = pg_temp.inv('3')),
  'admin:150.00:duplicate:void', 'void: one invoice.void audit row with the amount returned');
select is(pg_temp.signals(), 1, 'void: one billing signal for the transaction');
select is((pg_temp.void('101', '9', null, pg_temp.ver('9'))::jsonb ->> 'refund_amount') || ':' || pg_temp.refunds('9'), '200.00:1:200.00',
  'void: money held and no method is refunded by the method that collected it (10-06 L-2; before: METHOD_INVALID)');
select is((select (r::jsonb ->> 'invoice_status') || ':' || coalesce(r::jsonb ->> 'refund_id', 'none') || ':' || (r::jsonb ->> 'refund_amount')
             from (select pg_temp.void('101', '8', null, pg_temp.ver('8')) r) x), 'void:none:0', 'void: nothing held needs no method and writes no refund row');
select is((select (out::jsonb ->> 'existing') from (select pg_temp.bill('104', '8') as out) x), 'false', 'void frees the visit: a new bill is created for it');

-- 7. Closed bills ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.pay('104', '4', 10)) || ' ' || pg_temp.err(pg_temp.pay('104', '3', 10)),
  'error:P0001:INVOICE_NOT_PAYABLE error:P0001:INVOICE_NOT_PAYABLE', 'a cancelled and a void bill refuse a payment');
select is(pg_temp.err(pg_temp.as_user('104', format($q$ select public.add_invoice_item(%L, %L, '{"item_type":"other","description":"Closed","unit_price":1}'::jsonb, gen_random_uuid(), %s)::text $q$,
                                                    'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('3'), pg_temp.ver('3')))),
  'error:P0001:INVOICE_LOCKED', 'a void bill refuses a line edit');
select is(pg_temp.err(pg_temp.refund('101', '3', 1, pg_temp.ver('3'))) || ' ' || pg_temp.err(pg_temp.void('101', '4', 'cash', pg_temp.ver('4')))
          || ' ' || pg_temp.err(pg_temp.cancel('101', '3', pg_temp.ver('3'))),
  'error:P0001:INVOICE_NOT_REFUNDABLE error:P0001:INVOICE_NOT_REFUNDABLE error:P0001:INVOICE_NOT_REFUNDABLE', 'a closed bill refuses refund, void and cancel');

-- 8. Reads ----------------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.balance('7'), '400.00:100.00:300.00:100.00', 'invoice_balance: total - payments + refunds (₹400 paid, ₹100 refunded, ₹100 due)');
select is(pg_temp.balance('3'), '200.00:200.00:0.00:0', 'invoice_balance: a void bill has no balance');
update public.visits set status = 'completed' where id = pg_temp.visit('7');
select is(pg_temp.as_user('104', $q$ select (v -> 'invoice')::text from jsonb_array_elements(public.today_board('c1430000-0000-4000-8000-00000000000a', 'front') -> 'visits') v
                                       where v ->> 'id' = 'c1430000-0000-4000-8000-000000002007' $q$),
  jsonb_build_object('id', pg_temp.inv('7'), 'paid', 300.00, 'total_amount', 400.00, 'row_version', pg_temp.ver('7'))::text,
  'today_board: the invoice part carries its id and the paid amount net of refunds');
update public.visits set status = 'completed' where id = pg_temp.visit('3');
select is(pg_temp.as_user('104', $q$ select (v -> 'invoice')::text from jsonb_array_elements(public.today_board('c1430000-0000-4000-8000-00000000000a', 'front') -> 'visits') v
                                       where v ->> 'id' = 'c1430000-0000-4000-8000-000000002003' $q$),
  'null', 'today_board: a void bill is not the visit''s invoice (F-4: the visit shows Bill again)');
select is(pg_temp.as_user('102', format($q$ select (public.sign_and_bill_context(%L, %L) -> 'invoice' ->> 'paid') $q$, 'c1430000-0000-4000-8000-00000000000a', pg_temp.visit('7'))),
  '300.00', 'sign_and_bill_context: paid is net of refunds (F-5), read by the visit''s doctor (refund rows visible to the own-visit doctor)');
create temp table c143_sheet as select pg_temp.as_user('104', format($q$ select public.invoice_sheet(%L, %L)::text $q$, 'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('3'))) as out;
select is((select (out::jsonb -> 'invoice' ->> 'status') || ':' || (out::jsonb -> 'invoice' ->> 'balance_due') || ':' || jsonb_array_length(out::jsonb -> 'items')
                  || ':' || jsonb_array_length(out::jsonb -> 'payments') || ':' || jsonb_array_length(out::jsonb -> 'refunds') from c143_sheet),
  'void:0:1:1:2', 'invoice_sheet: the receptionist reads the void bill with its line, payment and two refunds');
select is((select string_agg(k, ',' order by k) from c143_sheet, jsonb_object_keys(out::jsonb -> 'invoice') k)
          || '|' || (select string_agg(k, ',' order by k) from c143_sheet, jsonb_object_keys(out::jsonb -> 'refunds' -> 0) k)
          || '|' || (select string_agg(k, ',' order by k) from c143_sheet, jsonb_object_keys(out::jsonb -> 'payments' -> 0) k),
  'balance_due,created_at,discount,id,invoice_number,net_paid,paid_total,refunded_total,row_version,status,subtotal,tax,total_amount,visit_id|amount,id,kind,payment_method,reason,recorded_at|amount,id,payment_method,recorded_at',
  'invoice_sheet: the shape allow-list (no patient field, no payment notes or reference)');
select is(coalesce(pg_temp.as_user('102', format($q$ select public.invoice_sheet(%L, %L)::text $q$, 'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('3'))), 'null')
          || ' ' || coalesce(pg_temp.as_user('105', format($q$ select public.invoice_sheet(%L, %L)::text $q$, 'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('3'))), 'null')
          || ' ' || coalesce(pg_temp.as_user('201', format($q$ select public.invoice_sheet(%L, %L)::text $q$, 'c1430000-0000-4000-8000-00000000000b', pg_temp.inv('3')), 'b'), 'null')
          || ' ' || coalesce(pg_temp.as_user('101', format($q$ select public.invoice_sheet(%L, %L)::text $q$, 'c1430000-0000-4000-8000-00000000000b', pg_temp.inv('5'))), 'null'),
  'null null null null', 'invoice_sheet: NULL for the doctor and the nurse (no billing:view), for clinic B reading A''s bill, and for a tenant that is not the active clinic');
select is(pg_temp.as_user('105', format($q$ select count(*)::text from public.invoice_refunds where invoice_id = %L $q$, pg_temp.inv('3'))), '0',
  'RLS: the nurse reads no refund rows');
select is(pg_temp.as_user('201', format($q$ select count(*)::text from public.invoice_refunds where invoice_id = %L $q$, pg_temp.inv('3')), 'b'), '0',
  'RLS: clinic B reads none of clinic A''s refund rows');

-- 9. The correction actions are command-only ------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.as_user('101', format($q$ select public.log_audit(%L, 'invoice.refund', 'invoice', %L, '{}'::jsonb)::text $q$, 'c1430000-0000-4000-8000-00000000000a', pg_temp.inv('1')))),
  'error:P0001:INPUT_INVALID', 'a member cannot plant invoice.refund through log_audit');
select is((select count(*)::integer from unnest(array['invoice.cancel', 'invoice.refund', 'invoice.void']) a where a = any (private.audit_client_actions())), 0,
  'none of the three correction actions is in the client allow-list');

select * from finish();
rollback;

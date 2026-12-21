-- invoice_item_commands.test.sql — V2-10 10-03 (D-4; migration 000142; threats T-10-01 tampering a paid bill through a direct line write, T-10-05 lost update).
-- public.add_invoice_item / update_invoice_item / remove_invoice_item / set_invoice_discount: an invoice's lines change only through these commands,
-- each refusing a stale screen (ROW_CHANGED, after the request-id replay) and refusing once money was taken (INVOICE_LOCKED).
--   1. catalog: DEFINER, search_path and lock_timeout pinned, EXECUTE for authenticated only; the private helpers have no API grant;
--   2. direct writes: authenticated holds no INSERT/UPDATE/DELETE on invoice_items, the write policies are gone, a receptionist's direct insert, update
--      and delete are refused (42501); SELECT stays;
--   3. add: happy (line, totals, version +1, audit, one billing signal, the integrity trigger still stamps total_price on the definer path); stale refused
--      with no row, audit or signal; replay with a stale version answers the stored result; INVOICE_LOCKED after a partial payment, on a paid and on a
--      cancelled invoice; another clinic INVOICE_NOT_FOUND; doctor and nurse refused; a ₹0 line still moves the version; the 50-line cap; item reasons;
--   4. update, remove, discount: happy with audit, stale refused, locked after payment; the last line cannot go; F-2: a change that would leave the
--      discount above the subtotal is DISCOUNT_EXCEEDS_SUBTOTAL (P0001), never the 23514 CHECK; one signal per transaction;
--   5. log_audit no longer accepts invoice.item_add / invoice.item_remove from a member (command-only).
-- Every call runs under the real principal. The file rolls back. Synthetic data only.
begin;
select plan(59);

insert into auth.users (id, email) values
  ('c1420000-0000-4000-8000-000000000101', 'c142-owner-a@example.test'),
  ('c1420000-0000-4000-8000-000000000102', 'c142-doctor-a@example.test'),
  ('c1420000-0000-4000-8000-000000000104', 'c142-receptionist-a@example.test'),
  ('c1420000-0000-4000-8000-000000000105', 'c142-nurse-a@example.test'),
  ('c1420000-0000-4000-8000-000000000201', 'c142-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c1420000-0000-4000-8000-00000000000a', 'Synthetic 000142 Clinic A'),
  ('c1420000-0000-4000-8000-00000000000b', 'Synthetic 000142 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1420000-0000-4000-8000-000000000101', 'c1420000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1420000-0000-4000-8000-000000000102', 'c1420000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A'),
  ('c1420000-0000-4000-8000-000000000104', 'c1420000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1420000-0000-4000-8000-000000000105', 'c1420000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse A'),
  ('c1420000-0000-4000-8000-000000000201', 'c1420000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1420000-0000-4000-8000-000000001001', 'c1420000-0000-4000-8000-00000000000a', 'Synthetic Line Patient A', '+919000014201', 'c1420000-0000-4000-8000-000000000101'),
  ('c1420000-0000-4000-8000-000000001002', 'c1420000-0000-4000-8000-00000000000b', 'Synthetic Line Patient B', '+919000014202', 'c1420000-0000-4000-8000-000000000201');
-- One visit per invoice (one live invoice per visit); 2005 is clinic B's.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by)
select ('c1420000-0000-4000-8000-00000000200' || n)::uuid,
       case when n = 5 then 'c1420000-0000-4000-8000-00000000000b'::uuid else 'c1420000-0000-4000-8000-00000000000a'::uuid end,
       case when n = 5 then 'c1420000-0000-4000-8000-000000001002'::uuid else 'c1420000-0000-4000-8000-000000001001'::uuid end,
       case when n = 5 then 'c1420000-0000-4000-8000-000000000201'::uuid else 'c1420000-0000-4000-8000-000000000102'::uuid end,
       'walk_in', 'waiting',
       case when n = 5 then 'c1420000-0000-4000-8000-000000000201'::uuid else 'c1420000-0000-4000-8000-000000000104'::uuid end
  from generate_series(1, 9) n;
-- 3001 two lines, discount 50 (add, stale, replay); 3002 one line with a partial payment; 3003 paid; 3004 cancelled; 3005 clinic B;
-- 3006 two lines (update, remove); 3007 two lines with discount 600 (F-2); 3008 one line (last line, ₹0 line, discount); 3009 50 lines (cap).
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, discount, total_amount, status) values
  ('c1420000-0000-4000-8000-000000003001', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002001', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-1', 700, 50, 650, 'issued'),
  ('c1420000-0000-4000-8000-000000003002', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002002', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-2', 400, 0, 400, 'issued'),
  ('c1420000-0000-4000-8000-000000003003', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002003', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-3', 300, 0, 300, 'issued'),
  ('c1420000-0000-4000-8000-000000003004', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002004', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-4', 300, 0, 300, 'cancelled'),
  ('c1420000-0000-4000-8000-000000003005', 'c1420000-0000-4000-8000-00000000000b', 'c1420000-0000-4000-8000-000000002005', 'c1420000-0000-4000-8000-000000001002', 'INV-C142-5', 300, 0, 300, 'issued'),
  ('c1420000-0000-4000-8000-000000003006', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002006', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-6', 700, 0, 700, 'issued'),
  ('c1420000-0000-4000-8000-000000003007', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002007', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-7', 700, 600, 100, 'issued'),
  ('c1420000-0000-4000-8000-000000003008', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002008', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-8', 100, 0, 100, 'issued'),
  ('c1420000-0000-4000-8000-000000003009', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000002009', 'c1420000-0000-4000-8000-000000001001', 'INV-C142-9', 500, 0, 500, 'issued');
insert into public.invoice_items (id, tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price) values
  ('c1420000-0000-4000-8000-000000005011', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003001', 'consultation', 'OPD Consultation Fee', 500, 1, 500),
  ('c1420000-0000-4000-8000-000000005012', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003001', 'procedure', 'Wound Dressing', 200, 1, 200),
  ('c1420000-0000-4000-8000-000000005021', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003002', 'consultation', 'OPD Consultation Fee', 400, 1, 400),
  ('c1420000-0000-4000-8000-000000005031', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003003', 'consultation', 'OPD Consultation Fee', 300, 1, 300),
  ('c1420000-0000-4000-8000-000000005041', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003004', 'consultation', 'OPD Consultation Fee', 300, 1, 300),
  ('c1420000-0000-4000-8000-000000005051', 'c1420000-0000-4000-8000-00000000000b', 'c1420000-0000-4000-8000-000000003005', 'consultation', 'OPD Consultation Fee', 300, 1, 300),
  ('c1420000-0000-4000-8000-000000005061', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003006', 'consultation', 'OPD Consultation Fee', 500, 1, 500),
  ('c1420000-0000-4000-8000-000000005062', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003006', 'procedure', 'Wound Dressing', 200, 1, 200),
  ('c1420000-0000-4000-8000-000000005071', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003007', 'consultation', 'OPD Consultation Fee', 500, 1, 500),
  ('c1420000-0000-4000-8000-000000005072', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003007', 'procedure', 'Wound Dressing', 200, 1, 200),
  ('c1420000-0000-4000-8000-000000005081', 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003008', 'consultation', 'OPD Consultation Fee', 100, 1, 100);
insert into public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
select 'c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003009', 'other', 'Synthetic line ' || n, 10, 1, 10 from generate_series(1, 50) n;
insert into public.payments (tenant_id, invoice_id, amount, payment_method, recorded_by) values
  ('c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003002', 100, 'cash', 'c1420000-0000-4000-8000-000000000104'),
  ('c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003003', 300, 'cash', 'c1420000-0000-4000-8000-000000000104');
update public.invoices set status = 'paid' where id = 'c1420000-0000-4000-8000-000000003003';

-- A new transaction as far as the billing signal can tell (clinic_versions.test.sql): the once-per-transaction marker cleared, the messages gone.
create function pg_temp.fresh() returns void language sql as $f$
  update public.clinic_versions set last_xact = null;
  delete from realtime.messages;
$f$;
create function pg_temp.signals() returns integer language sql as $f$
  select count(*)::integer from realtime.messages where topic = 'today:c1420000-0000-4000-8000-00000000000a' and payload ->> 'domain' = 'billing'
$f$;
-- Runs p_sql as p_user with clinic p_active active: the result text, or 'error:<sqlstate>:<message>' (the subtransaction rolled back).
create function pg_temp.as_user(p_user text, p_sql text, p_active text default 'a') returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', ('c1420000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', ('c1420000-0000-4000-8000-00000000000' || p_active)::uuid)::text, true);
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
create function pg_temp.inv(p text) returns uuid language sql as $f$ select ('c1420000-0000-4000-8000-00000000300' || p)::uuid $f$;
create function pg_temp.item(p text) returns uuid language sql as $f$ select ('c1420000-0000-4000-8000-00000000' || p)::uuid $f$;
create function pg_temp.ver(p text) returns bigint language sql as $f$ select i.row_version from public.invoices i where i.id = pg_temp.inv(p) $f$;
create function pg_temp.lines(p text) returns integer language sql as $f$ select count(*)::integer from public.invoice_items it where it.invoice_id = pg_temp.inv(p) $f$;
create function pg_temp.audits(p_action text, p text) returns integer language sql as $f$
  select count(*)::integer from public.audit_logs a where a.action = p_action and a.entity_id = pg_temp.inv(p)
$f$;
create function pg_temp.add(p_user text, p text, p_item jsonb, p_version bigint, p_request uuid default gen_random_uuid(), p_tenant text default 'a') returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.add_invoice_item(%L, %L, %L::jsonb, %L, %L)::text $q$,
         ('c1420000-0000-4000-8000-00000000000' || p_tenant)::uuid, pg_temp.inv(p), p_item, p_request, p_version), p_tenant)
$f$;
create function pg_temp.upd(p_user text, p text, p_item_id text, p_item jsonb, p_version bigint) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.update_invoice_item(%L, %L, %L, %L::jsonb, %L, %L)::text $q$,
         'c1420000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), pg_temp.item(p_item_id), p_item, gen_random_uuid(), p_version))
$f$;
create function pg_temp.rem(p_user text, p text, p_item_id text, p_version bigint) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.remove_invoice_item(%L, %L, %L, %L, %L)::text $q$,
         'c1420000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), pg_temp.item(p_item_id), gen_random_uuid(), p_version))
$f$;
create function pg_temp.disc(p_user text, p text, p_discount numeric, p_version bigint) returns text language sql as $f$
  select pg_temp.as_user(p_user, format($q$ select public.set_invoice_discount(%L, %L, %L, %L, %L)::text $q$,
         'c1420000-0000-4000-8000-00000000000a'::uuid, pg_temp.inv(p), p_discount, gen_random_uuid(), p_version))
$f$;
-- The error's sqlstate and reason only ('error:P0001:ROW_CHANGED').
create function pg_temp.err(p_out text) returns text language sql as $f$ select case when p_out like 'error:%' then p_out else 'ok' end $f$;

-- 1. Catalog ------------------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(p.proname || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, ','), ' ' order by p.proname)
             from pg_proc p where p.oid in ('public.add_invoice_item(uuid,uuid,jsonb,uuid,bigint)'::regprocedure, 'public.update_invoice_item(uuid,uuid,uuid,jsonb,uuid,bigint)'::regprocedure,
                                            'public.remove_invoice_item(uuid,uuid,uuid,uuid,bigint)'::regprocedure, 'public.set_invoice_discount(uuid,uuid,numeric,uuid,bigint)'::regprocedure)),
  'add_invoice_item:true:search_path="",lock_timeout=2s remove_invoice_item:true:search_path="",lock_timeout=2s set_invoice_discount:true:search_path="",lock_timeout=2s update_invoice_item:true:search_path="",lock_timeout=2s',
  'the four line commands are SECURITY DEFINER with search_path and lock_timeout pinned');
select is((select string_agg(distinct a.grantee::regrole::text || ':' || a.privilege_type, ',')
             from pg_proc p cross join lateral aclexplode(p.proacl) a
            where p.oid in ('public.add_invoice_item(uuid,uuid,jsonb,uuid,bigint)'::regprocedure, 'public.update_invoice_item(uuid,uuid,uuid,jsonb,uuid,bigint)'::regprocedure,
                            'public.remove_invoice_item(uuid,uuid,uuid,uuid,bigint)'::regprocedure, 'public.set_invoice_discount(uuid,uuid,numeric,uuid,bigint)'::regprocedure)
              and a.grantee <> p.proowner),
  'authenticated:EXECUTE', 'EXECUTE on the four commands is granted to authenticated only (not PUBLIC, anon or service_role)');
select is((select count(*)::integer from pg_proc p where p.oid in ('public.add_invoice_item(uuid,uuid,jsonb,uuid,bigint)'::regprocedure, 'public.update_invoice_item(uuid,uuid,uuid,jsonb,uuid,bigint)'::regprocedure,
                            'public.remove_invoice_item(uuid,uuid,uuid,uuid,bigint)'::regprocedure, 'public.set_invoice_discount(uuid,uuid,numeric,uuid,bigint)'::regprocedure)
              and pg_get_function_arguments(p.oid) ~ 'p_client_request_id uuid, p_expected_version bigint DEFAULT NULL::bigint$'), 4,
  'each command takes a required p_client_request_id and p_expected_version last, DEFAULT NULL');
select is((select string_agg(r || ':' || has_function_privilege(r, f, 'EXECUTE'), ',' order by r, f)
             from unnest(array['anon', 'authenticated', 'service_role']) r,
                  unnest(array['private.invoice_lines_open(uuid,uuid,bigint)', 'private.invoice_lines_result(uuid,uuid)']) f),
  'anon:false,anon:false,authenticated:false,authenticated:false,service_role:false,service_role:false', 'the private steps have no API grant');
select throws_ok($$ set local role anon; select public.add_invoice_item('c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003001', '{}'::jsonb, gen_random_uuid()) $$,
  '42501', null, 'anon cannot execute add_invoice_item');

-- 2. Direct writes ------------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(p || ':' || has_table_privilege('authenticated', 'public.invoice_items', p), ',' order by p) from unnest(array['DELETE', 'INSERT', 'SELECT', 'UPDATE']) p),
  'DELETE:false,INSERT:false,SELECT:true,UPDATE:false', 'authenticated holds SELECT on invoice_items and no INSERT, UPDATE or DELETE');
select is((select string_agg(polname, ',' order by polname) from pg_policy where polrelid = 'public.invoice_items'::regclass), 'invoice_items_select',
  'only the select policy is left on invoice_items (the insert, update and delete policies are dropped)');
select is(pg_temp.err(pg_temp.as_user('104', $q$ insert into public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
                                                 values ('c1420000-0000-4000-8000-00000000000a', 'c1420000-0000-4000-8000-000000003002', 'other', 'Direct', 1, 1, 1) returning id::text $q$)),
  'error:42501:permission denied for table invoice_items', 'a receptionist''s direct line insert on a partly paid invoice is refused (42501, T-10-01)');
select is(pg_temp.err(pg_temp.as_user('104', $q$ update public.invoice_items set unit_price = 1 where id = 'c1420000-0000-4000-8000-000000005021' returning id::text $q$)),
  'error:42501:permission denied for table invoice_items', 'a receptionist''s direct line update is refused (42501)');
select is(pg_temp.err(pg_temp.as_user('104', $q$ delete from public.invoice_items where id = 'c1420000-0000-4000-8000-000000005021' returning id::text $q$)),
  'error:42501:permission denied for table invoice_items', 'a receptionist''s direct line delete is refused (42501)');
select is(pg_temp.as_user('104', $q$ select count(*)::text from public.invoice_items where invoice_id = 'c1420000-0000-4000-8000-000000003001' $q$), '2',
  'the receptionist still reads the lines (SELECT stays)');

-- 3. add_invoice_item ---------------------------------------------------------------------------------------------------------------------------
create temp table c142_v as select pg_temp.ver('1') as v1;
select pg_temp.fresh();
create temp table c142_add as
  select pg_temp.add('104', '1', '{"item_type":"procedure","description":"Nebulization","unit_price":150,"quantity":2}', (select v1 from c142_v),
                     'c1420000-0000-4000-8000-00000000a001') as out;
select is((select (out::jsonb - 'item_id' - 'versions')::text from c142_add),
  jsonb_build_object('invoice_id', pg_temp.inv('1'), 'invoice_number', 'INV-C142-1', 'invoice_status', 'issued', 'subtotal', 1000.00, 'discount', 50.00, 'tax', 0.00,
                     'total_amount', 950.00, 'paid_total', 0, 'balance_due', 950.00, 'items_count', 3, 'row_version', (select v1 from c142_v) + 1, 'replayed', false,
                     'item_type', 'procedure', 'unit_price', 150.00, 'quantity', 2, 'total_price', 300.00)::text,
  'add: the result is the invoice header after the write (totals by the sync trigger, version +1) and the new line, scalars only');
select is((select it.total_price::text || ':' || it.description from public.invoice_items it where it.id = ((select out from c142_add)::jsonb ->> 'item_id')::uuid), '300.00:Nebulization',
  'add: the line is stored with total_price = unit_price x quantity (the integrity trigger runs on the definer path)');
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.invoice_items'::regclass and tgname = 'invoice_items_integrity_guard'), 'O',
  'the integrity trigger is still enabled on invoice_items');
select is((select a.actor_role || ':' || (a.metadata ->> 'item_id') || ':' || (a.metadata ->> 'line_total') || ':' || (a.metadata ->> 'total_amount')
             from public.audit_logs a where a.action = 'invoice.item_add' and a.entity_id = pg_temp.inv('1')),
  'receptionist:' || ((select out from c142_add)::jsonb ->> 'item_id') || ':300.00:950.00', 'add: one invoice.item_add audit row as the receptionist, with the line and the new total');
select is(pg_temp.signals(), 1, 'add: one billing signal for the transaction (the line insert and the invoice update share it)');
select is((select (out::jsonb #>> '{versions,billing}') is not null from c142_add), true, 'add: the result carries the billing version it raised');

select pg_temp.fresh();
select is(pg_temp.err(pg_temp.add('104', '1', '{"item_type":"procedure","description":"Stale","unit_price":10,"quantity":1}', (select v1 from c142_v))),
  'error:P0001:ROW_CHANGED', 'add: a stale version is refused with ROW_CHANGED');
select is(pg_temp.lines('1') || ':' || pg_temp.audits('invoice.item_add', '1') || ':' || pg_temp.signals(), '3:1:0',
  'add: the stale refusal wrote no line, no audit row and no signal');
select is((pg_temp.add('104', '1', '{"item_type":"procedure","description":"Nebulization","unit_price":150,"quantity":2}', (select v1 from c142_v),
                       'c1420000-0000-4000-8000-00000000a001')::jsonb - 'replayed')::text,
  ((select out from c142_add)::jsonb - 'replayed')::text, 'add: the same request id with the stale version replays the stored result (replay before the version compare)');
select is(pg_temp.lines('1') || ':' || pg_temp.audits('invoice.item_add', '1'), '3:1', 'add: the replay wrote nothing');

select is(pg_temp.err(pg_temp.add('104', '2', '{"item_type":"procedure","description":"After payment","unit_price":10,"quantity":1}', pg_temp.ver('2'))),
  'error:P0001:INVOICE_LOCKED', 'add: INVOICE_LOCKED on an issued invoice with a partial payment (D-4)');
select is(pg_temp.err(pg_temp.add('104', '3', '{"item_type":"procedure","description":"Paid","unit_price":10,"quantity":1}', pg_temp.ver('3'))),
  'error:P0001:INVOICE_LOCKED', 'add: INVOICE_LOCKED on a paid invoice');
select is(pg_temp.err(pg_temp.add('104', '4', '{"item_type":"procedure","description":"Cancelled","unit_price":10,"quantity":1}', pg_temp.ver('4'))),
  'error:P0001:INVOICE_LOCKED', 'add: INVOICE_LOCKED on a cancelled invoice');
select is(pg_temp.err(pg_temp.add('104', '2', '{"item_type":"procedure","description":"Stale and locked","unit_price":10,"quantity":1}', pg_temp.ver('2') - 1)),
  'error:P0001:ROW_CHANGED', 'add: a stale version on a locked invoice is ROW_CHANGED first (the screen then shows the locked bill)');
select is(pg_temp.err(pg_temp.add('201', '1', '{"item_type":"procedure","description":"Other clinic","unit_price":10,"quantity":1}', null, gen_random_uuid(), 'b')),
  'error:P0002:INVOICE_NOT_FOUND', 'add: clinic B''s owner cannot reach clinic A''s invoice (INVOICE_NOT_FOUND)');
select is(pg_temp.err(pg_temp.as_user('101', format($q$ select public.add_invoice_item('c1420000-0000-4000-8000-00000000000b', %L, '{"description":"x","unit_price":1}'::jsonb, gen_random_uuid())::text $q$, pg_temp.inv('5')))),
  'error:P0002:INVOICE_NOT_FOUND', 'add: clinic A''s owner naming clinic B as the tenant is refused (not the active clinic)');
select is(pg_temp.err(pg_temp.add('101', '5', '{"item_type":"procedure","description":"Other clinic","unit_price":10,"quantity":1}', null)),
  'error:P0002:INVOICE_NOT_FOUND', 'add: clinic B''s invoice id under clinic A is INVOICE_NOT_FOUND');
select is(pg_temp.err(pg_temp.add('102', '1', '{"item_type":"procedure","description":"Doctor","unit_price":10,"quantity":1}', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.upd('102', '1', '5011', '{"quantity":2}', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.rem('102', '1', '5012', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.disc('102', '1', 10, pg_temp.ver('1'))),
  'error:42501:FORBIDDEN error:42501:FORBIDDEN error:42501:FORBIDDEN error:42501:FORBIDDEN', 'a doctor is refused every line command (FORBIDDEN, PO-3)');
select is(pg_temp.err(pg_temp.add('105', '1', '{"item_type":"procedure","description":"Nurse","unit_price":10,"quantity":1}', pg_temp.ver('1'))),
  'error:42501:FORBIDDEN', 'a nurse is refused (FORBIDDEN)');
select is(pg_temp.err(pg_temp.add('104', '9', '{"item_type":"other","description":"Line 51","unit_price":10,"quantity":1}', pg_temp.ver('9'))),
  'error:P0001:ITEM_COUNT_INVALID', 'add: a 51st line is refused (ITEM_COUNT_INVALID)');
select is(pg_temp.err(pg_temp.add('104', '1', '{"item_type":"other","description":"Too dear","unit_price":1000001,"quantity":1}', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.add('104', '1', '{"item_type":"other","description":"","unit_price":1,"quantity":1}', pg_temp.ver('1')))
          || ' ' || pg_temp.err(pg_temp.add('104', '1', '{"item_type":"other","description":"Half","unit_price":1,"quantity":1.5}', pg_temp.ver('1'))),
  'error:P0001:ITEM_PRICE_INVALID error:P0001:ITEM_DESCRIPTION_INVALID error:P0001:ITEM_QUANTITY_INVALID', 'add: the item reasons of create_invoice (price, description, quantity)');
create temp table c142_v8 as select pg_temp.ver('8') as v;
select is((pg_temp.add('104', '8', '{"item_type":"other","description":"Free review","unit_price":0,"quantity":1}', (select v from c142_v8))::jsonb ->> 'row_version')::bigint,
  (select v from c142_v8) + 1, 'add: a ₹0 line still moves the invoice version (the totals do not change)');

-- 4. update_invoice_item ------------------------------------------------------------------------------------------------------------------------
create temp table c142_v6 as select pg_temp.ver('6') as v;
select pg_temp.fresh();
create temp table c142_upd as select pg_temp.upd('104', '6', '5062', '{"quantity":3}', (select v from c142_v6)) as out;
select is((select (out::jsonb ->> 'total_price') || ':' || (out::jsonb ->> 'quantity') || ':' || (out::jsonb ->> 'total_amount') || ':' || (out::jsonb ->> 'row_version') from c142_upd),
  '600.00:3:1100.00:' || ((select v from c142_v6) + 1), 'update: the quantity changes, the line and invoice totals follow, the version moves');
select is((select (a.metadata -> 'fields_changed')::text || ':' || (a.metadata ->> 'line_total') from public.audit_logs a where a.action = 'invoice.item_update' and a.entity_id = pg_temp.inv('6')),
  '["quantity"]:600.00', 'update: one invoice.item_update audit row naming the changed field');
select is(pg_temp.signals(), 1, 'update: one billing signal for the transaction');
select is((pg_temp.upd('104', '6', '5062', '{"description":"Wound Dressing (large)"}', pg_temp.ver('6'))::jsonb ->> 'row_version')::bigint, (select v from c142_v6) + 2,
  'update: a description-only change still moves the version');
select is((select description from public.invoice_items where id = pg_temp.item('5062')), 'Wound Dressing (large)', 'update: the description is stored');
select is(pg_temp.err(pg_temp.upd('104', '6', '5062', '{"quantity":1}', (select v from c142_v6))), 'error:P0001:ROW_CHANGED', 'update: a stale version is refused');
select is(pg_temp.err(pg_temp.upd('104', '2', '5021', '{"quantity":2}', pg_temp.ver('2'))), 'error:P0001:INVOICE_LOCKED', 'update: INVOICE_LOCKED after a partial payment');
select is(pg_temp.err(pg_temp.upd('104', '6', '5062', '{"item_type":"medicine"}', pg_temp.ver('6')))
          || ' ' || pg_temp.err(pg_temp.upd('104', '6', '5011', '{"quantity":2}', pg_temp.ver('6'))),
  'error:P0001:INPUT_INVALID error:P0002:INVOICE_ITEM_NOT_FOUND', 'update: item_type cannot change (INPUT_INVALID); a line of another invoice is INVOICE_ITEM_NOT_FOUND');

-- 5. remove_invoice_item ------------------------------------------------------------------------------------------------------------------------
create temp table c142_v6b as select pg_temp.ver('6') as v;
select is(pg_temp.err(pg_temp.rem('104', '6', '5062', (select v from c142_v6b) - 1)), 'error:P0001:ROW_CHANGED', 'remove: a stale version is refused');
select is(pg_temp.lines('6'), 2, 'remove: the stale refusal removed nothing');
select pg_temp.fresh();
select is((select (r::jsonb ->> 'items_count') || ':' || (r::jsonb ->> 'total_amount') || ':' || (r::jsonb ->> 'item_id') from (select pg_temp.rem('104', '6', '5062', (select v from c142_v6b)) r) x),
  '1:500.00:' || pg_temp.item('5062'), 'remove: the line goes, the totals follow');
select is((select (a.metadata ->> 'item_id') || ':' || (a.metadata ->> 'line_total') from public.audit_logs a where a.action = 'invoice.item_remove' and a.entity_id = pg_temp.inv('6')),
  pg_temp.item('5062') || ':600.00', 'remove: one invoice.item_remove audit row with the removed line');
select is(pg_temp.signals(), 1, 'remove: one billing signal for the transaction');
select is(pg_temp.err(pg_temp.rem('104', '6', '5061', pg_temp.ver('6'))), 'error:P0001:ITEM_COUNT_INVALID', 'remove: the last line cannot be removed (cancel the bill instead)');
select is(pg_temp.err(pg_temp.rem('104', '2', '5021', pg_temp.ver('2'))), 'error:P0001:INVOICE_LOCKED', 'remove: INVOICE_LOCKED after a partial payment');

-- 6. F-2: never below the discount (a named reason, not the 23514 CHECK) -----------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.rem('104', '7', '5072', pg_temp.ver('7'))), 'error:P0001:DISCOUNT_EXCEEDS_SUBTOTAL',
  'F-2: removing a line that would leave the discount (600) above the subtotal (500) is DISCOUNT_EXCEEDS_SUBTOTAL');
select is(pg_temp.err(pg_temp.upd('104', '7', '5071', '{"unit_price":300}', pg_temp.ver('7'))), 'error:P0001:DISCOUNT_EXCEEDS_SUBTOTAL',
  'F-2: lowering a price below the discount is DISCOUNT_EXCEEDS_SUBTOTAL');
select is(pg_temp.err(pg_temp.disc('104', '7', 700.01, pg_temp.ver('7'))), 'error:P0001:DISCOUNT_EXCEEDS_SUBTOTAL',
  'F-2: a discount above the subtotal is DISCOUNT_EXCEEDS_SUBTOTAL');
select is((select i.subtotal::text || ':' || i.discount::text || ':' || i.total_amount::text from public.invoices i where i.id = pg_temp.inv('7')) || ':' || pg_temp.lines('7'),
  '700.00:600.00:100.00:2', 'F-2: the refused changes left the invoice and its lines as they were');

-- 7. set_invoice_discount -----------------------------------------------------------------------------------------------------------------------
create temp table c142_v8b as select pg_temp.ver('8') as v;
select pg_temp.fresh();
select is((select (r::jsonb ->> 'discount') || ':' || (r::jsonb ->> 'total_amount') || ':' || (r::jsonb ->> 'row_version') from (select pg_temp.disc('104', '8', 25.50, (select v from c142_v8b)) r) x),
  '25.50:74.50:' || ((select v from c142_v8b) + 1), 'discount: set, the total follows (100 - 25.50), the version moves');
select is((select (a.metadata ->> 'discount') || ':' || (a.metadata ->> 'total_amount') from public.audit_logs a where a.action = 'invoice.discount_set' and a.entity_id = pg_temp.inv('8')),
  '25.50:74.50', 'discount: one invoice.discount_set audit row');
select is(pg_temp.signals(), 1, 'discount: one billing signal for the transaction');
select is(pg_temp.err(pg_temp.disc('104', '8', 10, (select v from c142_v8b))) || ' ' || pg_temp.err(pg_temp.disc('104', '8', -1, pg_temp.ver('8')))
          || ' ' || pg_temp.err(pg_temp.disc('104', '8', 1.005, pg_temp.ver('8'))),
  'error:P0001:ROW_CHANGED error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID', 'discount: a stale version, a negative and a 3-decimal amount are refused');
select is(pg_temp.err(pg_temp.disc('104', '2', 10, pg_temp.ver('2'))), 'error:P0001:INVOICE_LOCKED', 'discount: INVOICE_LOCKED after a partial payment');

-- 8. The line actions are command-only -----------------------------------------------------------------------------------------------------------
select is(pg_temp.err(pg_temp.as_user('104', format($q$ select public.log_audit(%L, 'invoice.item_add', 'invoice', %L, '{}'::jsonb)::text $q$, 'c1420000-0000-4000-8000-00000000000a', pg_temp.inv('1'))))
          || ' ' || pg_temp.err(pg_temp.as_user('104', format($q$ select public.log_audit(%L, 'invoice.item_remove', 'invoice', %L, '{}'::jsonb)::text $q$, 'c1420000-0000-4000-8000-00000000000a', pg_temp.inv('1')))),
  'error:P0001:INPUT_INVALID error:P0001:INPUT_INVALID', 'a member cannot plant invoice.item_add or invoice.item_remove through log_audit');
select is((select count(*)::integer from unnest(array['invoice.item_add', 'invoice.item_update', 'invoice.item_remove', 'invoice.discount_set']) a
            where a = any (private.audit_client_actions())), 0, 'none of the four line actions is in the client allow-list');

select * from finish();
rollback;

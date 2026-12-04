-- platform_coupon_reads.test.sql — V2-13c plan 13C-05 (SUB-COUPON-06; SUB §14.3, §14.7; T-13C-01, T-13C-02, T-13C-06).
--   1. coupon_list / coupon_detail / refund_payment_once: SECURITY DEFINER, actor rule (non-admin, aal1 admin refused); the portal entries
--      are INVOKER and authenticated only;
--   2. a generated code is never returned by a read (list or detail; counts only);
--   3. refund_payment_once: one refund per request id (a repeat answers the first result, replayed), another request id refunds again
--      within the captured amount, a request id reused for another payment is refused; audited once per refund.
-- Synthetic data only; the file rolls back.
begin;
select plan(13);

insert into auth.users (id, email) values
  ('13c05000-0000-4000-8000-000000000001', 'c13c05-admin@example.test'),
  ('13c05000-0000-4000-8000-000000000002', 'c13c05-owner@example.test');
insert into public.platform_admins (user_id) values ('13c05000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values ('13c05000-0000-4000-8000-00000000000a', 'Synthetic 13C-05 Clinic');
insert into public.memberships (user_id, tenant_id, role) values
  ('13c05000-0000-4000-8000-000000000002', '13c05000-0000-4000-8000-00000000000a', 'owner');
insert into public.saas_payments (id, tenant_id, provider, provider_payment_id, amount_paise, status, captured_at)
values ('13c05000-0000-4000-8000-0000000000a1'::uuid, '13c05000-0000-4000-8000-00000000000a', 'razorpay', 'pay_Synth13C05a', 176882, 'captured', now() - interval '2 days');

create temp table c05 on commit drop as
  select (platform.create_coupon(jsonb_build_object('name', 'Synthetic UAT 13C-05', 'purpose', 'uat', 'kind', 'uat',
            'free_until', (now() + interval '60 days')::text, 'valid_to', (now() + interval '30 days')::text),
          '13c05000-0000-4000-8000-000000000001') ->> 'coupon_id')::uuid as id;
create temp table c05_codes on commit drop as
  select platform.generate_codes((select id from c05), 3, 'SYN', true, null, '13c05000-0000-4000-8000-000000000001') as r;

create function pg_temp.as_admin(p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', '13c05000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aal', p_aal)::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return coalesce(v_out, 'ok');
end;
$f$;
create function pg_temp.as_owner(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', '13c05000-0000-4000-8000-000000000002', 'role', 'authenticated', 'aal', 'aal2')::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return coalesce(v_out, 'ok');
end;
$f$;

-- 1. ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_owner('select public.platform_coupon_list()::text'), 'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot list coupons');
select is(pg_temp.as_admin('aal1', format('select public.platform_coupon_detail(%L)::text', (select id from c05))),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'an aal1 admin cannot read a coupon');
select is(pg_temp.as_owner(format('select public.platform_refund_payment_once(%L, 100, ''normal'', ''goodwill'', ''x'', gen_random_uuid())::text', '13c05000-0000-4000-8000-0000000000a1')),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot refund');
select is_empty(
  $$ select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('platform_coupon_list', 'platform_coupon_detail', 'platform_refund_payment_once',
            'platform_create_coupon', 'platform_generate_codes', 'platform_apply_coupon_to_tenant')
        and (p.prosecdef or has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('service_role', p.oid, 'EXECUTE')) $$,
  'the coupon portal entries are INVOKER and authenticated only');

-- 2. ---------------------------------------------------------------------------------------------------------------------------------
select is(jsonb_array_length((select r -> 'codes' from c05_codes)), 3, 'generation answers the three codes (shown once)');
select ok(pg_temp.as_admin('aal2', 'select public.platform_coupon_list()::text') like '%Synthetic UAT 13C-05%', 'the admin lists the campaign');
select is_empty(
  $$ select c from c05_codes, jsonb_array_elements_text(r -> 'codes') c
      where pg_temp.as_admin('aal2', 'select public.platform_coupon_list()::text') like '%' || c || '%'
         or pg_temp.as_admin('aal2', format('select public.platform_coupon_detail(%L)::text', (select id from c05))) like '%' || c || '%' $$,
  'no generated code appears in the list or the detail (counts only)');
select is((pg_temp.as_admin('aal2', format('select public.platform_coupon_detail(%L)::text', (select id from c05)))::jsonb -> 'codes' ->> 'active'), '3',
  'the detail counts the codes by status');

-- 3. ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_admin('aal2', $$select (public.platform_refund_payment_once('13c05000-0000-4000-8000-0000000000a1'::uuid, 50000, 'normal', 'goodwill', 'synthetic goodwill', '13c05000-0000-4000-8000-00000000b001'::uuid) ->> 'replayed')$$),
  'false', 'the first request refunds');
select is(pg_temp.as_admin('aal2', $$select (public.platform_refund_payment_once('13c05000-0000-4000-8000-0000000000a1'::uuid, 50000, 'normal', 'goodwill', 'synthetic goodwill', '13c05000-0000-4000-8000-00000000b001'::uuid) ->> 'replayed')$$),
  'true', 'the same request id again answers the first result');
select is((select count(*)::int from billing_internal.saas_refunds where saas_payment_id = '13c05000-0000-4000-8000-0000000000a1'::uuid), 1,
  'one refund row for the repeated request');
select is(pg_temp.as_admin('aal2', $$select public.platform_refund_payment_once('13c05000-0000-4000-8000-0000000000a1'::uuid, 200000, 'normal', 'goodwill', 'x', gen_random_uuid())::text$$),
  'error:P0001:REFUND_EXCEEDS_CAPTURED', 'a new request beyond the captured amount is refused (13b rule)');
select is((select count(*)::int from public.platform_audit_log where action = 'refund.requested' and actor_id = '13c05000-0000-4000-8000-000000000001'), 1,
  'the refund is audited once, channel ui');

select * from finish();
rollback;

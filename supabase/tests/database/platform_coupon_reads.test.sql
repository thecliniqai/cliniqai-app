-- platform_coupon_reads.test.sql — V2-13c plan 13C-05 (SUB-COUPON-06; SUB §14.3, §14.7; T-13C-01, T-13C-02, T-13C-06).
--   1. coupon_list / coupon_detail / refund_payment_once: SECURITY DEFINER, actor rule (non-admin, aal1 admin refused); the portal entries
--      are INVOKER and authenticated only;
--   2. a generated code is never returned by a read (list or detail; counts only);
--   3. refund_payment_once: a ui caller without a recent step-up (no fresh amr) is refused; a payment of another clinic is not found;
--      one refund per request id (a repeat answers the first result, replayed; the same id with other terms or another payment is
--      refused), another request id refunds again within the captured amount; audited once per refund with channel ui; coupon_detail
--      is audited.
--   4. my_saas_refunds (13b-ii FF-17): the clinic owner sees its two refunds (no ids); a member of another clinic sees none; anon cannot
--      call it.
-- Synthetic data only; the file rolls back.
begin;
select plan(22);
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
  ('13c05000-0000-4000-8000-000000000001', 'c13c05-admin@example.test'),
  ('13c05000-0000-4000-8000-000000000002', 'c13c05-owner@example.test');
insert into public.platform_admins (user_id) values ('13c05000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values ('13c05000-0000-4000-8000-00000000000a', 'Synthetic 13C-05 Clinic');
insert into auth.users (id, email) values ('13c05000-0000-4000-8000-000000000003', 'c13c05-other@example.test');
insert into public.tenants (id, name) values ('13c05000-0000-4000-8000-00000000000c', 'Synthetic 13C-05 Other Clinic');
insert into public.memberships (user_id, tenant_id, role) values
  ('13c05000-0000-4000-8000-000000000002', '13c05000-0000-4000-8000-00000000000a', 'owner'),
  ('13c05000-0000-4000-8000-000000000003', '13c05000-0000-4000-8000-00000000000c', 'owner');
insert into public.saas_payments (id, tenant_id, provider, provider_payment_id, amount_paise, status, captured_at)
values ('13c05000-0000-4000-8000-0000000000a1'::uuid, '13c05000-0000-4000-8000-00000000000a', 'razorpay', 'pay_Synth13C05a', 176882, 'captured', now() - interval '2 days'),
       ('13c05000-0000-4000-8000-0000000000a2'::uuid, '13c05000-0000-4000-8000-00000000000a', 'razorpay', 'pay_Synth13C05b', 176882, 'captured', now() - interval '1 day');

create temp table c05 on commit drop as
  select (platform.create_coupon(jsonb_build_object('name', 'Synthetic UAT 13C-05', 'purpose', 'uat', 'kind', 'uat',
            'free_until', (now() + interval '60 days')::text, 'valid_to', (now() + interval '30 days')::text),
          '13c05000-0000-4000-8000-000000000001') ->> 'coupon_id')::uuid as id;
create temp table c05_codes on commit drop as
  select platform.generate_codes((select id from c05), 3, 'SYN', true, null, '13c05000-0000-4000-8000-000000000001') as r;

-- p_fresh: the JWT carries a password amr from now (the admin has no factor in this file, so that is the D-11 'sensitive' proof).
create function pg_temp.as_admin(p_aal text, p_sql text, p_fresh boolean default true) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', '13c05000-0000-4000-8000-000000000001', 'session_id', '13c05000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aal', p_aal,
      'amr', case when p_fresh then json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))))
                  else json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 3600)) end)::text, true);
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
create function pg_temp.as_owner(p_sql text, p_user text default '13c05000-0000-4000-8000-000000000002') returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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
select is(pg_temp.as_owner(format('select public.platform_refund_payment_once(%L, %L, 100, ''normal'', ''goodwill'', ''x'', gen_random_uuid())::text', '13c05000-0000-4000-8000-00000000000a', '13c05000-0000-4000-8000-0000000000a1')),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot refund');
select is_empty(
  $$ select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('platform_coupon_list', 'platform_coupon_detail', 'platform_refund_payment_once',
            'platform_create_coupon', 'platform_generate_codes', 'platform_apply_coupon_to_tenant', 'platform_register_provider_offer',
            'platform_set_coupon_status', 'platform_revoke_redemption')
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
select ok((select count(*) from public.platform_audit_log where action = 'coupon.detail' and channel = 'ui'
            and actor_id = '13c05000-0000-4000-8000-000000000001' and payload ->> 'coupon_id' = (select id from c05)::text) > 0,
  'the detail read is audited (coupon.detail, channel ui)');

-- 3. ---------------------------------------------------------------------------------------------------------------------------------
create function pg_temp.refund(p_payment text, p_amount bigint, p_request text, p_fresh boolean default true, p_code text default 'goodwill',
                               p_tenant text default '13c05000-0000-4000-8000-00000000000a') returns text language sql as $f$
  select pg_temp.as_admin('aal2', format('select public.platform_refund_payment_once(%L, %L, %s, ''normal'', %L, ''synthetic goodwill'', %L)::text',
                                         p_tenant, p_payment, p_amount, p_code, p_request), p_fresh) $f$;
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 50000, '13c05000-0000-4000-8000-00000000b001', false),
  'error:P0001:RECENT_AUTH_REQUIRED', 'an aal2 admin session without a recent step-up cannot refund (direct PostgREST call)');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 50000, '13c05000-0000-4000-8000-00000000b001', true, 'goodwill', '13c05000-0000-4000-8000-00000000000b'),
  'error:P0002:PAYMENT_NOT_FOUND', 'a payment named with another clinic is not found');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 50000, '13c05000-0000-4000-8000-00000000b001')::jsonb ->> 'replayed',
  'false', 'the first request refunds');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 50000, '13c05000-0000-4000-8000-00000000b001')::jsonb ->> 'replayed',
  'true', 'the same request id again answers the first result');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 60000, '13c05000-0000-4000-8000-00000000b001'),
  'error:P0001:INPUT_INVALID', 'the same request id with another amount is refused');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a2', 50000, '13c05000-0000-4000-8000-00000000b001'),
  'error:P0001:INPUT_INVALID', 'the same request id for another payment is refused');
select is((select count(*)::int from billing_internal.saas_refunds where saas_payment_id = '13c05000-0000-4000-8000-0000000000a1'::uuid), 1,
  'one refund row for the repeated request');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 30000, '13c05000-0000-4000-8000-00000000b002')::jsonb ->> 'replayed',
  'false', 'another request id refunds again within the captured amount');
select is(pg_temp.refund('13c05000-0000-4000-8000-0000000000a1', 200000, '13c05000-0000-4000-8000-00000000b003'),
  'error:P0001:REFUND_EXCEEDS_CAPTURED', 'a new request beyond what is left is refused (13b rule)');
select is((select count(*)::int from public.platform_audit_log where action = 'refund.requested' and channel = 'ui'
             and actor_id = '13c05000-0000-4000-8000-000000000001'), 2,
  'each refund is audited once, channel ui');

-- 4. ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_owner($$select string_agg((e ->> 'amount_paise') || ':' || (e ->> 'status'), ',' order by (e ->> 'amount_paise')::int)
                              || '|' || bool_and((select array_agg(k order by k) from jsonb_object_keys(e) k)
                                                 = array['amount_paise', 'created_at', 'credit_note_number', 'processed_at', 'speed_processed',
                                                         'speed_requested', 'status'])::text
                              from jsonb_array_elements(public.my_saas_refunds()) e$$),
  '30000:requested,50000:requested|true', 'the owner lists the clinic''s refunds with exactly the public keys (no ids, reason or provider ids)');
select is(pg_temp.as_owner('select public.my_saas_refunds()::text', '13c05000-0000-4000-8000-000000000003'), '[]',
  'the owner of another clinic sees none');
select ok(not has_function_privilege('anon', 'public.my_saas_refunds()', 'EXECUTE'), 'anon cannot list refunds');

select * from finish();
rollback;

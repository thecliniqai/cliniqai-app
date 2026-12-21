-- owner_onboarding.test.sql — V2-13b plan 13B-02 (migration 000181; SUB §4, §5.1, §5.4; AUTH §3.1, §3.3; D-8, D-9, D-10, D-18).
--   1. grants: billing_internal functions and the ledger are out of reach for anon/authenticated; the caller-bound reads and the
--      profile command are authenticated only; the system entries are service_role only;
--   2. billing profile: owner saves (insert, then update with the version), ROW_CHANGED on a stale version, INPUT_INVALID on a bad
--      GSTIN / a GSTIN of another state, receptionist FORBIDDEN, another clinic's id FORBIDDEN; RLS: owner reads it, receptionist
--      and clinic B read nothing; audit row; settings version raised;
--   3. D-8: an unverified email cannot create a clinic; a user with an incomplete clinic cannot create a second; an owner whose
--      clinic consumed a trial (ledger, filled by the trigger) and a removed member are refused; a platform `charge` grant allows one
--      clinic with trial_eligible = false and is consumed; the eligibility read answers each case;
--   4. begin_checkout: stores the subscription and price on the incomplete clinic; a second one within 60 min is refused; a price
--      without a provider plan id is refused unless allowed (Fake); a clinic past incomplete is refused;
--   5. housekeeping with p_now: a created checkout older than 60 min is listed and cleared (event), a fresh one is not;
--   6. my_billing_overview: owner gets the clinic's state, receptionist NULL; signup_open needs the setting AND the supplier GSTIN.
-- Synthetic data only; the file rolls back.
begin;
select plan(40);
-- V2-14 000201 (D-9, SEC-14-019): the sensitive commands refuse a JWT whose session is not live. Every user this file creates gets a
-- live auth.sessions row with id = user id, and the claims below carry it as session_id (rolled back with the file).
create function pg_temp.b3_live_session() returns trigger language plpgsql as $b3$
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (new.id, new.id, now(), now()) on conflict do nothing;
  return new;
end
$b3$;
create trigger b3_live_session after insert on auth.users for each row execute function pg_temp.b3_live_session();

insert into auth.users (id, email, email_confirmed_at) values
  ('13b02000-0000-4000-8000-000000000101', '13b02-owner-a@example.test', now()),
  ('13b02000-0000-4000-8000-000000000102', '13b02-recep-a@example.test', now()),
  ('13b02000-0000-4000-8000-000000000201', '13b02-owner-b@example.test', now()),
  ('13b02000-0000-4000-8000-000000000301', '13b02-repeat@example.test', now()),
  ('13b02000-0000-4000-8000-000000000401', '13b02-removed@example.test', now()),
  ('13b02000-0000-4000-8000-000000000501', '13b02-fresh@example.test', now()),
  ('13b02000-0000-4000-8000-000000000701', '13b02-platform@example.test', now());
insert into public.platform_admins (user_id, granted_by) values ('13b02000-0000-4000-8000-000000000701', '13b02000-0000-4000-8000-000000000701');
insert into auth.users (id, email) values ('13b02000-0000-4000-8000-000000000601', '13b02-unverified@example.test');
insert into public.tenants (id, name) values
  ('13b02000-0000-4000-8000-00000000000a', 'Synthetic 13B-02 Clinic A'),
  ('13b02000-0000-4000-8000-00000000000b', 'Synthetic 13B-02 Clinic B'),
  ('13b02000-0000-4000-8000-00000000000c', 'Synthetic 13B-02 Clinic C (repeat owner)');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('13b02000-0000-4000-8000-000000000101', '13b02000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner A'),
  ('13b02000-0000-4000-8000-000000000102', '13b02000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Recep A'),
  ('13b02000-0000-4000-8000-000000000201', '13b02000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B'),
  ('13b02000-0000-4000-8000-000000000301', '13b02000-0000-4000-8000-00000000000c', 'owner', 'active', 'Synthetic Repeat Owner');
insert into public.memberships (user_id, tenant_id, role, status, removed_at, full_name) values
  ('13b02000-0000-4000-8000-000000000401', '13b02000-0000-4000-8000-00000000000b', 'doctor', 'removed', now(), 'Synthetic Removed');
update public.plan_prices pp set provider_plan_id = NULL from public.plans p where p.id = pp.plan_id and p.code = 'standard';

create function pg_temp.exec_as(p_user uuid, p_header uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated')::text end, true);
  perform set_config('request.headers',
    case when p_header is null then '' else json_build_object('x-clinicos-tenant', p_header)::text end, true);
  begin
    if p_user is null then set local role anon; else set local role authenticated; end if;
    execute p_sql into v_out;
    reset role;
  exception
    when insufficient_privilege then v_out := 'denied:' || sqlerrm;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
create function pg_temp.a(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('13b02000-0000-4000-8000-000000000' || p_user)::uuid, '13b02000-0000-4000-8000-00000000000a', p_sql) $f$;
create function pg_temp.u(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('13b02000-0000-4000-8000-000000000' || p_user)::uuid, null, p_sql) $f$;
create function pg_temp.save(p_user text, p_tenant text, p_gstin text, p_state text, p_version int) returns text language sql as $f$
  select pg_temp.a(p_user, format(
    $s$select public.save_billing_profile(%L::uuid, 'Synthetic Clinic Pvt Ltd', %L, %L, '1 Synthetic Road', 'billing@example.test', false, true, %L::int)::text$s$,
    p_tenant, p_gstin, p_state, p_version)) $f$;

-- 1. Grants ---------------------------------------------------------------------------------------------------------------------
select is(
  array[has_function_privilege('authenticated', 'billing_internal.begin_checkout(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.stale_checkouts(timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.checkout_expired(uuid, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.gstin_valid(text)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_housekeeping_system(text, uuid, text, timestamptz)', 'EXECUTE'),
        has_table_privilege('authenticated', 'billing_internal.billing_owner_ledger', 'SELECT'),
        has_function_privilege('anon', 'public.save_billing_profile(uuid, text, text, text, text, text, boolean, boolean, integer)', 'EXECUTE'),
        has_function_privilege('anon', 'public.my_billing_overview()', 'EXECUTE')],
  array[false, false, false, false, false, false, false, false, false],
  'clients cannot reach the checkout, housekeeping, ledger or grant functions; anon cannot call the caller-bound ones');
select is(
  array[has_function_privilege('authenticated', 'public.save_billing_profile(uuid, text, text, text, text, text, boolean, boolean, integer)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.my_billing_overview()', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.my_clinic_creation_eligibility()', 'EXECUTE'),
        has_function_privilege('service_role', 'public.billing_begin_checkout_system(uuid, text, uuid, boolean, timestamptz)', 'EXECUTE'),
        has_function_privilege('service_role', 'public.billing_housekeeping_system(text, uuid, text, timestamptz)', 'EXECUTE')],
  array[true, true, true, true, true], 'authenticated holds the caller-bound entries; service_role the system entries');
select is(
  array[billing_internal.gstin_valid('27AAPFU0939F1ZV'), billing_internal.gstin_valid('27AAPFU0939F1ZW'),
        billing_internal.gstin_valid('27aapfu0939f1zv'), billing_internal.gstin_valid('27AAPFU0939F1Z')],
  array[true, false, false, false], 'gstin_valid: the check character, upper case and length');

-- 2. Billing profile ------------------------------------------------------------------------------------------------------------
select is(pg_temp.save('102', '13b02000-0000-4000-8000-00000000000a', null, '27', null) like 'denied:%', true,
  'a receptionist cannot save the billing profile (FORBIDDEN)');
select is(pg_temp.save('101', '13b02000-0000-4000-8000-00000000000b', null, '27', null) like 'denied:%', true,
  'the owner of A cannot write clinic B''s profile');
select is(pg_temp.save('101', '13b02000-0000-4000-8000-00000000000a', '27AAPFU0939F1ZW', '27', null) like '%INPUT_INVALID%', true,
  'a GSTIN with a wrong check character is refused');
select is(pg_temp.save('101', '13b02000-0000-4000-8000-00000000000a', '27AAPFU0939F1ZV', '29', null) like '%INPUT_INVALID%', true,
  'a GSTIN of another state than the place of supply is refused');
select is((pg_temp.save('101', '13b02000-0000-4000-8000-00000000000a', '27AAPFU0939F1ZV', '27', null)::jsonb ->> 'version')::int, 1,
  'the owner saves the profile (version 1)');
select is(pg_temp.save('101', '13b02000-0000-4000-8000-00000000000a', null, '27', 7) like '%ROW_CHANGED%', true,
  'a stale expected version is refused with ROW_CHANGED');
select is((pg_temp.save('101', '13b02000-0000-4000-8000-00000000000a', null, '27', 1)::jsonb ->> 'version')::int, 2,
  'the current version updates it (version 2, GSTIN cleared)');
select is((select gstin from public.billing_profiles where tenant_id = '13b02000-0000-4000-8000-00000000000a'), null,
  'the stored profile has the cleared GSTIN');
select is(pg_temp.a('101', $s$select count(*)::text from public.billing_profiles$s$), '1', 'the owner reads the profile under RLS');
select is(pg_temp.a('102', $s$select count(*)::text from public.billing_profiles$s$), '0', 'the receptionist reads no profile');
select is(pg_temp.exec_as('13b02000-0000-4000-8000-000000000201', '13b02000-0000-4000-8000-00000000000b',
  $s$select count(*)::text from public.billing_profiles$s$), '0', 'clinic B''s owner reads none of clinic A''s profile');
select is((select count(*)::int from public.audit_logs where tenant_id = '13b02000-0000-4000-8000-00000000000a' and action = 'billing.profile_saved'), 2,
  'each save writes one billing.profile_saved audit row');

-- 3. D-8 clinic creation ----------------------------------------------------------------------------------------------------------
select is(pg_temp.u('601', $s$select public.my_clinic_creation_eligibility()$s$), 'email_unverified', 'an unverified user: email_unverified');
select is(pg_temp.u('601', $s$select public.create_clinic_with_owner('Synthetic Unverified')::text$s$) like '%EMAIL_UNVERIFIED%', true,
  'an unverified email cannot create a clinic (no mandate for an unverified email)');
select is(pg_temp.u('501', $s$select public.my_clinic_creation_eligibility()$s$), 'allowed', 'a new verified user may create a clinic');
select is(pg_temp.u('501', $s$select public.create_clinic_with_owner('Synthetic Fresh Clinic') is not null$s$), 'true',
  'a new verified user creates a clinic');
select is((select s.trial_eligible from public.tenant_subscriptions s join public.memberships m on m.tenant_id = s.tenant_id
            where m.user_id = '13b02000-0000-4000-8000-000000000501'), true, 'and it is trial-eligible');
update public.memberships set status = 'suspended' where user_id = '13b02000-0000-4000-8000-000000000501';
select is(pg_temp.u('501', $s$select public.create_clinic_with_owner('Synthetic Second')::text$s$) like '%INCOMPLETE_CLINIC_EXISTS%'
          or pg_temp.u('501', $s$select public.create_clinic_with_owner('Synthetic Second')::text$s$) like '%NEW_CLINIC_NOT_ALLOWED%', true,
  'a user who already owned a clinic cannot create a second one');
update public.memberships set status = 'active' where user_id = '13b02000-0000-4000-8000-000000000501';
select is(pg_temp.u('501', $s$select public.create_clinic_with_owner('Synthetic Second')::text$s$) like '%INCOMPLETE_CLINIC_EXISTS%', true,
  'an owner holding an incomplete clinic cannot create another (INCOMPLETE_CLINIC_EXISTS)');

-- The repeat owner's clinic C starts its trial: the trigger marks the ledger.
update public.tenant_subscriptions set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true where tenant_id = '13b02000-0000-4000-8000-00000000000c';
select isnt((select trial_consumed_at from billing_internal.billing_owner_ledger where owner_user_id = '13b02000-0000-4000-8000-000000000301'), null,
  'trialing marks the owner in the ledger (trial_consumed_at)');
delete from public.memberships where user_id = '13b02000-0000-4000-8000-000000000301';
select is(pg_temp.u('301', $s$select public.my_clinic_creation_eligibility()$s$), 'not_allowed', 'an owner who used a trial: not_allowed (neutral page)');
select is(pg_temp.u('301', $s$select public.create_clinic_with_owner('Synthetic Repeat')::text$s$) like '%NEW_CLINIC_NOT_ALLOWED%', true,
  'an owner who used a trial cannot create another clinic without a grant');
select is(pg_temp.u('401', $s$select public.my_clinic_creation_eligibility()$s$), 'not_allowed', 'a removed member: not_allowed (neutral page)');
select is((platform.grant_owner_new_clinic('13b02000-0000-4000-8000-000000000301', false, 'Synthetic second clinic, pays at once',
  '13b02000-0000-4000-8000-000000000701') ->> 'grant'), 'charge',
  'a platform admin grants one more clinic with an immediate charge');
select is((select count(*)::int from public.platform_audit_log where action = 'billing.owner_new_clinic_granted'
            and payload ->> 'user_id' = '13b02000-0000-4000-8000-000000000301'), 1, 'the grant is audited');
select is(pg_temp.u('301', $s$select public.create_clinic_with_owner('Synthetic Repeat Granted') is not null$s$), 'true',
  'with the grant the repeat owner creates the clinic');
select is((select s.trial_eligible from public.tenant_subscriptions s join public.memberships m on m.tenant_id = s.tenant_id
            where m.user_id = '13b02000-0000-4000-8000-000000000301'), false, 'which starts without a trial (trial_eligible false)');
select is((select new_clinic_grant from billing_internal.billing_owner_ledger where owner_user_id = '13b02000-0000-4000-8000-000000000301'), null,
  'and the grant is consumed');

-- 4. begin_checkout ---------------------------------------------------------------------------------------------------------------
select throws_ok($s$select billing_internal.begin_checkout('13b02000-0000-4000-8000-00000000000a', 'sub_T13b02A',
  (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1), false,
  '2026-12-01 10:00+05:30')$s$, 'P0001', 'PRICE_NOT_PURCHASABLE', 'a price without a provider plan id is refused (D-18)');
select is((billing_internal.begin_checkout('13b02000-0000-4000-8000-00000000000a', 'sub_T13b02A',
  (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1), true,
  '2026-12-01 10:00+05:30') ->> 'provider_subscription_id'), 'sub_T13b02A', 'the Fake path stores the created subscription');
select throws_ok($s$select billing_internal.begin_checkout('13b02000-0000-4000-8000-00000000000a', 'sub_T13b02A2',
  (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1), true,
  '2026-12-01 10:30+05:30')$s$, 'P0001', 'CHECKOUT_IN_PROGRESS', 'a second checkout within 60 minutes is refused');
select throws_ok($s$select billing_internal.begin_checkout('13b02000-0000-4000-8000-00000000000c', 'sub_T13b02C',
  (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1), true,
  '2026-12-01 10:00+05:30')$s$, 'P0001', 'NOT_INCOMPLETE', 'a clinic past incomplete is refused');

-- 5. Housekeeping -------------------------------------------------------------------------------------------------------------------
select is((select count(*)::int from billing_internal.stale_checkouts('2026-12-01 10:30+05:30') where tenant_id = '13b02000-0000-4000-8000-00000000000a'), 0,
  'a 30-minute-old checkout is not stale');
select is(billing_internal.checkout_expired('13b02000-0000-4000-8000-00000000000a', 'sub_T13b02A', '2026-12-01 11:05+05:30'), true,
  'after 60 minutes the checkout is cleared');
select is((select provider_subscription_id from public.tenant_subscriptions where tenant_id = '13b02000-0000-4000-8000-00000000000a'), null,
  'the clinic holds no provider subscription any more (Try again creates a fresh one)');

-- 6. Overview -------------------------------------------------------------------------------------------------------------------------
update public.platform_settings set public_signup_open = true, supplier_gstin = null;
select is(pg_temp.a('101', $s$select concat_ws('|', public.my_billing_overview() ->> 'status', public.my_billing_overview() ->> 'signup_open', public.my_billing_overview() -> 'profile' ->> 'version')$s$),
  'incomplete|false|2', 'the owner reads the overview; signup stays closed without the supplier GSTIN (D-10)');
select is(pg_temp.a('102', $s$select coalesce(public.my_billing_overview()::text, 'null')$s$), 'null', 'the receptionist gets no billing overview');

select * from finish();
rollback;

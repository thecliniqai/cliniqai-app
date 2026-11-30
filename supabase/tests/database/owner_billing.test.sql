-- owner_billing.test.sql — V2-13b plan 13B-05 (migration 000194; SUB §5.3, §6.3, §8.2; 13B-01 FF-4, E-12).
--   1. grants: the commands are service_role only (through the session-checked actions);
--   2. cancel in trial: access to trial_end exactly, cancel_source owner, event, version + 1; a stale version is ROW_CHANGED; a second
--      cancel is NOT_CANCELLABLE; locked at trial_end exactly;
--   3. resume after the cancel: begin_replacement stores the pending subscription; complete_replacement from an authenticated snapshot of
--      it moves the mapping, clears the owner's cancel (the provider's later `active` applies again) and gives access to trial_end + 24 h;
--      a snapshot of another subscription is refused;
--   4. cancel in a paid period: access to current_period_end; change method is refused while cancelling;
--   5. re-purchase from expired: MODE_NOT_ALLOWED from active; from expired an active snapshot with its first charge applies T8.
-- Synthetic data only; the file rolls back.
begin;
select plan(17);

insert into public.tenants (id, name) values
  ('13b05000-0000-4000-8000-00000000000a', 'Synthetic 13B-05 trial'),
  ('13b05000-0000-4000-8000-00000000000b', 'Synthetic 13B-05 paid'),
  ('13b05000-0000-4000-8000-00000000000c', 'Synthetic 13B-05 expired');
update public.tenant_subscriptions s set status = 'trialing', trial_start = '2026-11-10 15:20+05:30', trial_end = '2026-11-24 10:00+05:30',
       access_ends_at = '2026-11-25 10:00+05:30', trial_consumed = true, provider_subscription_id = 'sub_T13b05A', provider_status = 'authenticated',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1)
 where s.tenant_id = '13b05000-0000-4000-8000-00000000000a';
update public.tenant_subscriptions s set status = 'active', trial_start = '2026-10-01', trial_end = '2026-10-15', trial_consumed = true,
       current_period_start = '2026-11-15 10:00+05:30', current_period_end = '2026-12-15 10:00+05:30', access_ends_at = '2026-12-16 10:00+05:30',
       provider_subscription_id = 'sub_T13b05B', provider_status = 'active', provider_paid_count = 2,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1)
 where s.tenant_id = '13b05000-0000-4000-8000-00000000000b';
update public.tenant_subscriptions s set status = 'expired', trial_start = '2026-09-01', trial_end = '2026-09-15', trial_consumed = true,
       current_period_start = '2026-10-15 10:00+05:30', current_period_end = '2026-11-15 10:00+05:30', access_ends_at = '2026-11-15 10:00+05:30',
       expired_at = '2026-11-15 10:00+05:30', cancel_at_period_end = true, canceled_at = '2026-11-01', cancel_source = 'owner',
       provider_subscription_id = 'sub_T13b05C', provider_status = 'cancelled', provider_paid_count = 2,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1)
 where s.tenant_id = '13b05000-0000-4000-8000-00000000000c';

create function pg_temp.snap(p_sub text, p_status text, p_paid int, p_cur_start timestamptz default null, p_cur_end timestamptz default null)
returns jsonb language sql as $$
  select jsonb_build_object('provider', 'razorpay', 'subscription_id', p_sub, 'tenant_id', null, 'plan_id', 'plan_T13b05',
    'status', p_status, 'authenticated_at', '2026-11-20T05:00:00Z', 'start_at', '2026-11-24T04:30:00Z', 'current_start', p_cur_start,
    'current_end', p_cur_end, 'charge_at', null, 'ended_at', null, 'paid_count', p_paid,
    'latest_payment', case when p_paid > 0 then jsonb_build_object('id', 'pay_T13b05x', 'status', 'captured', 'amount_paise', 176882,
                       'at', p_cur_start) end,
    'mandate', jsonb_build_object('method', 'card', 'display', '…4242'), 'fetched_at', '2026-11-20T05:00:00Z') $$;
create function pg_temp.v(p text) returns int language sql as $$
  select version from public.tenant_subscriptions where tenant_id = ('13b05000-0000-4000-8000-00000000000' || p)::uuid $$;

-- 1. ---------------------------------------------------------------------------------------------------------------------------------
select is(array[has_function_privilege('authenticated', 'billing_internal.owner_cancel(uuid, uuid, timestamptz, integer)', 'EXECUTE'),
                has_function_privilege('authenticated', 'billing_internal.complete_replacement(uuid, jsonb, timestamptz)', 'EXECUTE'),
                has_function_privilege('authenticated', 'public.billing_owner_command_system(text, uuid, uuid, jsonb, timestamptz)', 'EXECUTE')],
  array[false, false, false], 'the owner commands are not callable by clients (service role behind the actions)');

-- 2. Cancel in trial ------------------------------------------------------------------------------------------------------------------
select throws_ok($s$select billing_internal.owner_cancel('13b05000-0000-4000-8000-00000000000a', null, '2026-11-20 10:00+05:30', 99)$s$,
  'P0001', 'ROW_CHANGED', 'a stale version is refused');
select is((billing_internal.owner_cancel('13b05000-0000-4000-8000-00000000000a', null, '2026-11-20 10:00+05:30', pg_temp.v('a')) ->> 'access_ends_at')::timestamptz,
  '2026-11-24 10:00+05:30'::timestamptz, 'trial cancel: access to trial_end exactly (no buffer)');
select is((select cancel_source || '|' || cancel_at_period_end from public.tenant_subscriptions where tenant_id = '13b05000-0000-4000-8000-00000000000a'),
  'owner|true', 'cancel_source owner');
select throws_ok($s$select billing_internal.owner_cancel('13b05000-0000-4000-8000-00000000000a', null, '2026-11-20 10:05+05:30')$s$,
  'P0001', 'NOT_CANCELLABLE', 'a second cancel is refused');
select is(billing_internal.tenant_access_level('13b05000-0000-4000-8000-00000000000a', '2026-11-24 10:00+05:30'), 'locked', 'locked at trial_end exactly');

-- 3. Resume after the cancel -----------------------------------------------------------------------------------------------------------
select is((billing_internal.begin_replacement('13b05000-0000-4000-8000-00000000000a', 'sub_T13b05A2', 'resume', '2026-11-21 10:00+05:30') ->> 'mode'),
  'resume', 'a resume stores the pending subscription');
select throws_ok($s$select billing_internal.complete_replacement('13b05000-0000-4000-8000-00000000000a', pg_temp.snap('sub_T13b05Other', 'authenticated', 0), '2026-11-21 10:01+05:30')$s$,
  'P0001', 'PROVIDER_SUBSCRIPTION_MISMATCH', 'a snapshot of another subscription is refused');
select is((billing_internal.complete_replacement('13b05000-0000-4000-8000-00000000000a', pg_temp.snap('sub_T13b05A2', 'authenticated', 0), '2026-11-21 10:01+05:30')
           ->> 'old_subscription_id'), 'sub_T13b05A', 'the authenticated replacement completes and names the old subscription');
select is((select provider_subscription_id || '|' || cancel_at_period_end || '|' || coalesce(cancel_source, '-') || '|' || status
             from public.tenant_subscriptions where tenant_id = '13b05000-0000-4000-8000-00000000000a'),
  'sub_T13b05A2|false|-|trialing', 'the mapping moved, the owner''s cancel is cleared (FF-4), still trialing');
select is(billing_internal.tenant_access_level('13b05000-0000-4000-8000-00000000000a', '2026-11-24 12:00+05:30'), 'full', 'access to trial_end + 24 h again');

-- 4. Paid cancel -------------------------------------------------------------------------------------------------------------------------
select is((billing_internal.owner_cancel('13b05000-0000-4000-8000-00000000000b', null, '2026-11-20 10:00+05:30') ->> 'access_ends_at')::timestamptz,
  '2026-12-15 10:00+05:30'::timestamptz, 'paid cancel: access to current_period_end');
select throws_ok($s$select billing_internal.begin_replacement('13b05000-0000-4000-8000-00000000000b', 'sub_T13b05B2', 'change_method', '2026-11-20 11:00+05:30')$s$,
  'P0001', 'MODE_NOT_ALLOWED', 'change method is refused while cancelling (resume instead)');
select is(billing_internal.apply_provider_state('13b05000-0000-4000-8000-00000000000b',
  pg_temp.snap('sub_T13b05B', 'active', 3, '2026-12-15 10:00+05:30', '2027-01-15 10:00+05:30') || jsonb_build_object('fetched_at', '2026-12-15T05:00:00Z'),
  null, '2026-12-15 10:30+05:30') ->> 'transition', 'CHARGE_AFTER_CANCEL', 'a charge after the owner''s cancel is reported, access not extended (E-12)');

-- 5. Re-purchase ----------------------------------------------------------------------------------------------------------------------------
select throws_ok($s$select billing_internal.begin_replacement('13b05000-0000-4000-8000-00000000000b', 'sub_T13b05B3', 'repurchase', '2026-11-20 11:00+05:30')$s$,
  'P0001', 'MODE_NOT_ALLOWED', 're-purchase is only for an expired or archived clinic');
select is((billing_internal.begin_replacement('13b05000-0000-4000-8000-00000000000c', 'sub_T13b05C2', 'repurchase', '2026-11-20 11:00+05:30') ->> 'mode'),
  'repurchase', 'an expired clinic starts a re-purchase');
select is((billing_internal.complete_replacement('13b05000-0000-4000-8000-00000000000c',
  pg_temp.snap('sub_T13b05C2', 'active', 1, '2026-11-20 11:01+05:30', '2026-12-20 11:01+05:30') || jsonb_build_object('fetched_at', '2026-11-20T05:35:00Z'),
  '2026-11-20 11:02+05:30') -> 'applied' ->> 'transition'), 'T8', 'the first charge in the snapshot applies T8 (expired → active)');

select * from finish();
rollback;

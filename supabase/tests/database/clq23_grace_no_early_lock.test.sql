-- clq23_grace_no_early_lock.test.sql — CLQ-23 (migration 000208; SUB §6.2, §6.3 T3/T4/T5/T8, §8.2).
--   1. grants: the new functions and the claim table are not reachable by clients;
--   2. the staging defect: a trial past trial_end + 24 h with NO lifecycle job is `full` (T3 grace), not locked; it locks at the grace end;
--      resolve_entitlement gives it the base plan (no longer a trial);
--   3. lifecycle_settle writes the due time rules of one clinic with their events, and is idempotent;
--   4. my_billing_overview shows the effective state ("Payment due") to the owner;
--   5. pay now from an expired clinic (re-purchase): the client_request_id claim makes a double click one subscription; the provider's
--      snapshot of the PENDING subscription (webhook / status check) completes it (sync_apply) and the clinic is active (T8);
--   6. pay now from past due (method change at once): complete_replacement applies the charged snapshot at once (T4);
--   7. the status-check throttle (one provider fetch per clinic per 10 s).
-- Synthetic data only; the file rolls back.
begin;
select plan(36);

insert into public.tenants (id, name) values
  ('c1230000-0000-4000-8000-0000000000a1', 'Synthetic CLQ23 trial'),
  ('c1230000-0000-4000-8000-0000000000b1', 'Synthetic CLQ23 expired'),
  ('c1230000-0000-4000-8000-0000000000c1', 'Synthetic CLQ23 past due'),
  ('c1230000-0000-4000-8000-0000000000d1', 'Synthetic CLQ23 recovered');
create function pg_temp.std_price() returns uuid language sql stable as
  $$ select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' order by pp.active_from limit 1 $$;
-- A: trial ended 24 Nov 10:00 IST, access_ends_at = + 24 h; no charge, no job.
update public.tenant_subscriptions s set status = 'trialing', plan_price_id = pg_temp.std_price(), trial_start = '2026-11-10 15:20+05:30',
       trial_end = '2026-11-24 10:00+05:30', access_ends_at = '2026-11-25 10:00+05:30', trial_consumed = true,
       provider_subscription_id = 'sub_Clq23A', provider_status = 'authenticated'
 where s.tenant_id = 'c1230000-0000-4000-8000-0000000000a1';
-- B: expired yesterday (grace ran out), relative to now() (the owner command entry checks p_now against now()).
update public.tenant_subscriptions s set status = 'expired', plan_price_id = pg_temp.std_price(), trial_start = now() - interval '20 days',
       trial_end = now() - interval '6 days', trial_consumed = true, past_due_since = now() - interval '6 days',
       grace_until = now() - interval '2 days', expired_at = now() - interval '2 days', access_ends_at = now() - interval '2 days',
       provider_subscription_id = 'sub_Clq23B0', provider_status = 'halted'
 where s.tenant_id = 'c1230000-0000-4000-8000-0000000000b1';
-- C: past due inside the grace (the job ran T3).
update public.tenant_subscriptions s set status = 'past_due', plan_price_id = pg_temp.std_price(), trial_start = now() - interval '16 days',
       trial_end = now() - interval '2 days', trial_consumed = true, past_due_since = now() - interval '2 days',
       grace_until = now() + interval '2 days', access_ends_at = now() + interval '2 days',
       provider_subscription_id = 'sub_Clq23C0', provider_status = 'pending'
 where s.tenant_id = 'c1230000-0000-4000-8000-0000000000c1';

create function pg_temp.snap(p_sub text, p_status text, p_paid int, p_start timestamptz, p_end timestamptz)
returns jsonb language sql stable as $$
  select jsonb_build_object('provider', 'razorpay', 'subscription_id', p_sub, 'tenant_id', null, 'plan_id', 'plan_Clq23',
    'status', p_status, 'authenticated_at', now(), 'start_at', p_start, 'current_start', p_start, 'current_end', p_end,
    'charge_at', p_end, 'ended_at', null, 'paid_count', p_paid,
    'latest_payment', case when p_paid > 0 then jsonb_build_object('id', 'pay_' || p_sub, 'status', 'captured', 'amount_paise', 176882,
                       'at', p_start) end,
    'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'), 'fetched_at', now()) $$;
create function pg_temp.cmd(p_action text, p_tenant text, p_args jsonb default '{}') returns jsonb language sql volatile as
  $$ select public.billing_owner_command_system(p_action, p_tenant::uuid, null, p_args, now()) $$;
create function pg_temp.st(p_tenant text) returns text language sql stable as
  $$ select status || '|' || coalesce(provider_subscription_id, '-') from public.tenant_subscriptions where tenant_id = p_tenant::uuid $$;

grant execute on function pg_temp.snap(text, text, int, timestamptz, timestamptz), pg_temp.cmd(text, text, jsonb), pg_temp.st(text)
  to service_role;

-- 1. ---------------------------------------------------------------------------------------------------------------------------------
select is(array[has_function_privilege('authenticated', 'billing_internal.effective_state(jsonb, jsonb, timestamptz)', 'EXECUTE'),
                has_function_privilege('authenticated', 'billing_internal.lifecycle_settle(uuid, timestamptz)', 'EXECUTE'),
                has_function_privilege('authenticated', 'billing_internal.claim_replacement(uuid, text, uuid, timestamptz)', 'EXECUTE'),
                has_function_privilege('authenticated', 'billing_internal.status_check_allowed(uuid, timestamptz)', 'EXECUTE'),
                has_function_privilege('authenticated', 'billing_internal.complete_replacement_settled(uuid, jsonb, text, timestamptz)', 'EXECUTE'),
                has_function_privilege('anon', 'billing_internal.claim_replacement(uuid, text, uuid, timestamptz)', 'EXECUTE')],
  array[false, false, false, false, false, false], 'the CLQ-23 functions are not callable by clients (the service role, behind the session-checked actions)');
select is(array[has_table_privilege('authenticated', 'billing_internal.owner_billing_requests', 'SELECT'),
                has_table_privilege('service_role', 'billing_internal.owner_billing_requests', 'SELECT')],
  array[false, false], 'owner_billing_requests: no API role reads or writes it');

-- 2. The staging defect ---------------------------------------------------------------------------------------------------------------
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000a1', '2026-11-25 09:59+05:30'), 'full', 'inside the buffer: full');
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000a1', '2026-11-25 10:00+05:30'), 'full',
  'CLQ-23: trial end + 24 h, no charge, no job → still full (T3: past due with the 4-day grace)');
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000a1', '2026-11-28 09:59+05:30'), 'full', 'full to the grace end');
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000a1', '2026-11-28 10:00+05:30'), 'locked',
  'locked exactly at trial_end + first_charge_grace_days');
select is((select status from public.tenant_subscriptions where tenant_id = 'c1230000-0000-4000-8000-0000000000a1'), 'trialing',
  'reading the access level writes nothing (the stored row is still trialing)');
select is(billing_internal.effective_state(
            (select to_jsonb(s) from public.tenant_subscriptions s where s.tenant_id = 'c1230000-0000-4000-8000-0000000000a1'),
            billing_internal.lifecycle_cfg('c1230000-0000-4000-8000-0000000000a1'), '2026-11-26 10:00+05:30') ->> 'status',
  'past_due', 'its effective status is past_due ("Payment due"), not trialing');
select is((billing_internal.resolve_entitlement('c1230000-0000-4000-8000-0000000000a1', 'ai.scribe', '2026-11-26 10:00+05:30')).enabled
              is not distinct from coalesce((select bool_or(pe.enabled) from public.plan_entitlements pe join public.plans p on p.id = pe.plan_id
                                              where p.code = 'standard' and pe.key = 'ai.scribe'), false),
  true, 'resolve_entitlement: an ended trial (effective past_due) gets the base plan''s entitlement, not the trial plan''s');

-- 3. lifecycle_settle -----------------------------------------------------------------------------------------------------------------
select is(billing_internal.lifecycle_settle('c1230000-0000-4000-8000-0000000000a1', '2026-11-26 10:00+05:30') -> 0 ->> 'transition', 'T3',
  'settle writes T3 for the one clinic');
select is((select row(status, past_due_since, grace_until, access_ends_at)::text from public.tenant_subscriptions
            where tenant_id = 'c1230000-0000-4000-8000-0000000000a1'),
  row('past_due', '2026-11-24 10:00+05:30'::timestamptz, '2026-11-28 10:00+05:30'::timestamptz, '2026-11-28 10:00+05:30'::timestamptz)::text,
  'past_due since the anchor, grace and access to anchor + 4 days');
select is((select count(*)::int from public.subscription_events where tenant_id = 'c1230000-0000-4000-8000-0000000000a1'
              and type = 'payment.failed' and (payload ->> 'settled')::boolean and payload ->> 'rule' = 'time'), 1, 'one payment.failed event, marked settled');
select is(billing_internal.lifecycle_settle('c1230000-0000-4000-8000-0000000000a1', '2026-11-26 10:00+05:30'), '[]'::jsonb, 'settling again changes nothing');
select is(billing_internal.lifecycle_settle('c1230000-0000-4000-8000-0000000000a1', '2026-11-29 10:00+05:30') -> 0 ->> 'transition', 'T5',
  'after the grace: T5');
select is((select status || '|' || expired_at::text from public.tenant_subscriptions where tenant_id = 'c1230000-0000-4000-8000-0000000000a1'),
  'expired|' || '2026-11-28 10:00+05:30'::timestamptz::text, 'expired at the grace end');

-- 4. my_billing_overview: the effective state -----------------------------------------------------------------------------------------
-- (covered with a real session by tests/e2e/billing/payment-due.spec.ts; here the function's shape for a stale row)
update public.tenant_subscriptions set status = 'trialing', trial_end = now() - interval '2 days', access_ends_at = now() - interval '1 day',
       past_due_since = null, grace_until = null, expired_at = null, archive_at = null, purge_at = null
 where tenant_id = 'c1230000-0000-4000-8000-0000000000a1';
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000a1', now()), 'full', 'a stale trial 2 days after its end is full');

-- 5. Pay now from expired (re-purchase) -----------------------------------------------------------------------------------------------
set local role service_role;
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1231"}') ->> 'state', 'claimed', 'the first click claims');
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1231"}') ->> 'state', 'in_progress',
  'the same request again while it creates the subscription: in progress (no second subscription)');
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1232"}') ->> 'state', 'in_progress',
  'another request of the clinic meanwhile: in progress');
select throws_ok($s$select pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1', '{"mode": "repurchase", "client_request_id": "nope"}')$s$,
  'P0001', 'INPUT_INVALID', 'a malformed client_request_id is refused');
select is(pg_temp.cmd('begin_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "subscription_id": "sub_Clq23B1", "client_request_id": "00000000-0000-4000-8000-0000000c1231"}') ->> 'mode', 'repurchase',
  'the provider subscription is stored as pending');
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1231"}'),
  '{"mode": "repurchase", "state": "existing", "subscription_id": "sub_Clq23B1"}'::jsonb, 'a double click gets the same subscription back');
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1233"}') ->> 'subscription_id', 'sub_Clq23B1',
  'a new click (another tab) while the checkout is open: the same subscription');
select is(public.billing_sync_apply_system(pg_temp.snap('sub_Clq23B1', 'active', 1, now(), now() + interval '1 month'), null, now()) ->> 'outcome',
  'replaced', 'the provider snapshot of the pending subscription completes the re-purchase (webhook / status check)');
select is(pg_temp.st('c1230000-0000-4000-8000-0000000000b1'), 'active|sub_Clq23B1', 'T8: active on the new subscription, access restored');
select is(billing_internal.tenant_access_level('c1230000-0000-4000-8000-0000000000b1', now()), 'full', 'the clinic is full again');
select is((select count(*)::int from billing_internal.subscriptions_to_cancel where provider_subscription_id = 'sub_Clq23B0'), 1,
  'the old subscription is queued for cancellation');
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000b1',
  '{"mode": "repurchase", "client_request_id": "00000000-0000-4000-8000-0000000c1231"}') ->> 'state', 'done',
  'the same request after completion: done (never a second subscription)');

-- 6. Pay now from past due (method change at once, T4) --------------------------------------------------------------------------------
select is(pg_temp.cmd('claim_replacement', 'c1230000-0000-4000-8000-0000000000c1',
  '{"mode": "change_method", "client_request_id": "00000000-0000-4000-8000-0000000c1234"}') ->> 'state', 'claimed', 'past due: claimed');
select is(pg_temp.cmd('replacement_terms', 'c1230000-0000-4000-8000-0000000000c1', '{"mode": "change_method"}') ->> 'start_at', null,
  'past due: the new subscription starts at once (its first charge is the failed debit)');
select lives_ok($s$select pg_temp.cmd('begin_replacement', 'c1230000-0000-4000-8000-0000000000c1',
  '{"mode": "change_method", "subscription_id": "sub_Clq23C1", "client_request_id": "00000000-0000-4000-8000-0000000c1234"}')$s$, 'begun');
select is(pg_temp.cmd('complete_replacement', 'c1230000-0000-4000-8000-0000000000c1',
  jsonb_build_object('snapshot', pg_temp.snap('sub_Clq23C1', 'active', 1, now(), now() + interval '1 month'))) -> 'applied' ->> 'transition', 'T4',
  'the charged snapshot applies at once: T4');

-- 6b. Review M1: the old subscription's retry recovered the clinic while the pay-now checkout was open --------------------------------
reset role;
update public.tenant_subscriptions s set status = 'past_due', plan_price_id = pg_temp.std_price(), trial_start = now() - interval '16 days',
       trial_end = now() - interval '2 days', trial_consumed = true, past_due_since = now() - interval '2 days',
       grace_until = now() + interval '2 days', access_ends_at = now() + interval '2 days',
       provider_subscription_id = 'sub_Clq23D0', provider_status = 'pending'
 where s.tenant_id = 'c1230000-0000-4000-8000-0000000000d1';
set local role service_role;
select lives_ok($s$select pg_temp.cmd('begin_replacement', 'c1230000-0000-4000-8000-0000000000d1',
  '{"mode": "change_method", "subscription_id": "sub_Clq23D1"}')$s$, 'pay now begun from past due');
reset role;
-- The old subscription's bank retry succeeds first (T4 by its webhook).
update public.tenant_subscriptions set status = 'active', past_due_since = null, grace_until = null, current_period_start = now(),
       current_period_end = now() + interval '1 month', access_ends_at = now() + interval '1 month 1 day', provider_paid_count = 1
 where tenant_id = 'c1230000-0000-4000-8000-0000000000d1';
set local role service_role;
select is(pg_temp.cmd('complete_replacement', 'c1230000-0000-4000-8000-0000000000d1',
  jsonb_build_object('snapshot', pg_temp.snap('sub_Clq23D1', 'active', 1, now(), now() + interval '1 month'))) ->> 'old_at_cycle_end', 'false',
  'the old subscription is cancelled now, not at cycle end (no further retries or renewals on it)');
reset role;
select is((select count(*)::int from billing_internal.reconcile_findings where tenant_id = 'c1230000-0000-4000-8000-0000000000d1'
            and details ->> 'reason' = 'pay_now_after_recovery'), 1, 'the possible double charge is a divergence the PO is alerted to');
set local role service_role;

-- 7. The status-check throttle ----------------------------------------------------------------------------------------------------------
select is(array[(pg_temp.cmd('status_check', 'c1230000-0000-4000-8000-0000000000c1') ->> 'allowed')::boolean,
                (pg_temp.cmd('status_check', 'c1230000-0000-4000-8000-0000000000c1') ->> 'allowed')::boolean],
  array[true, false], 'one provider fetch per clinic per 10 s');
reset role;

select * from finish();
rollback;

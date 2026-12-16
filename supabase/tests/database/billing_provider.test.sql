-- billing_provider.test.sql — V2-13b plan 13B-01 (migration 000180; SUB §6.2, §6.3, §10.1; D-5; threats T-13B-01, T-13B-03).
-- The provider seam in the database:
--   1. grants: the new billing_internal functions and the event table are service_role only; the public entries are service_role
--      only; authenticated cannot reach any of them;
--   2. T1 from an `authenticated` snapshot: incomplete → trialing, trial_end = the provider's start_at, access_ends_at = trial_end +
--      24 h, version + 1, provider fields, one subscription_events row (actor provider, the event id), billing/settings versions
--      raised once, access level `full` at p_now;
--   3. the same snapshot again changes nothing (no second event row, no version bump); an older snapshot is `stale`;
--   4. a snapshot naming another clinic's subscription, or whose notes name another clinic, is refused and moves nothing;
--   5. out of order: `charged` (active) applied before `authenticated` converges on active, the late authenticated is `stale`;
--   6. record_webhook_event: new → one tenant-less billing.sync_subscription job; the replayed id → duplicate, still one job; an
--      unknown type is recorded, marked ignored and enqueues nothing; refund.* is recorded unprocessed;
--   7. sync_apply: an unknown subscription and a refused snapshot mark the event and return an outcome; a malformed snapshot raises.
-- Synthetic data only; the file rolls back.
begin;
select plan(41);

-- Fixtures ---------------------------------------------------------------------------------------------------------------------
insert into public.tenants (id, name) values
  ('13b01000-0000-4000-8000-00000000000a', 'Synthetic 13B-01 Clinic A'),
  ('13b01000-0000-4000-8000-00000000000b', 'Synthetic 13B-01 Clinic B'),
  ('13b01000-0000-4000-8000-00000000000c', 'Synthetic 13B-01 Clinic C');
update public.plan_prices pp set provider_plan_id = 'plan_T13b01Standard'
  from public.plans p where p.id = pp.plan_id and p.code = 'standard';
update public.tenant_subscriptions set provider_subscription_id = 'sub_T13b01A' where tenant_id = '13b01000-0000-4000-8000-00000000000a';
update public.tenant_subscriptions set provider_subscription_id = 'sub_T13b01B' where tenant_id = '13b01000-0000-4000-8000-00000000000b';
update public.tenant_subscriptions set provider_subscription_id = 'sub_T13b01C' where tenant_id = '13b01000-0000-4000-8000-00000000000c';

-- A provider snapshot (lib/billing/snapshot.ts shape).
create function pg_temp.snap(p_sub text, p_tenant text, p_status text, p_paid int, p_fetched timestamptz,
                             p_cur_start timestamptz default null, p_cur_end timestamptz default null,
                             p_pay_status text default null, p_pay_at timestamptz default null)
returns jsonb language sql as $$
  select jsonb_build_object(
    'provider', 'razorpay', 'subscription_id', p_sub, 'tenant_id', p_tenant, 'plan_id', 'plan_T13b01Standard',
    'status', p_status, 'authenticated_at', null, 'start_at', '2026-11-24T04:30:00Z',
    'current_start', p_cur_start, 'current_end', p_cur_end, 'charge_at', '2026-11-24T04:30:00Z', 'ended_at', null,
    'paid_count', p_paid,
    'latest_payment', case when p_pay_status is null then null else
      jsonb_build_object('id', 'pay_T13b01x', 'status', p_pay_status, 'amount_paise', 176882, 'at', p_pay_at) end,
    'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'),
    'fetched_at', p_fetched)
$$;

-- 1. Grants --------------------------------------------------------------------------------------------------------------------
select has_table('billing_internal', 'provider_webhook_events', 'billing_internal.provider_webhook_events exists');
select is(
  array[has_function_privilege('authenticated', 'billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.record_webhook_event(text, text, text, jsonb, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.sync_apply(jsonb, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.provider_next_state(jsonb, jsonb, jsonb, timestamptz)', 'EXECUTE'),
        has_function_privilege('anon', 'billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz)', 'EXECUTE')],
  array[false, false, false, false, false], 'authenticated and anon cannot execute the new billing_internal functions');
select is(
  array[has_function_privilege('service_role', 'billing_internal.apply_provider_state(uuid, jsonb, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('service_role', 'billing_internal.record_webhook_event(text, text, text, jsonb, timestamptz)', 'EXECUTE'),
        has_function_privilege('service_role', 'billing_internal.sync_apply(jsonb, text, timestamptz)', 'EXECUTE')],
  array[true, true, true], 'service_role executes the provider seam');
select is(
  array[has_function_privilege('service_role', 'public.billing_webhook_record_system(text, text, text, jsonb)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_webhook_record_system(text, text, text, jsonb)', 'EXECUTE'),
        has_function_privilege('anon', 'public.billing_webhook_record_system(text, text, text, jsonb)', 'EXECUTE'),
        has_function_privilege('service_role', 'public.billing_sync_apply_system(jsonb, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_sync_apply_system(jsonb, text, timestamptz)', 'EXECUTE'),
        has_function_privilege('anon', 'public.billing_sync_apply_system(jsonb, text, timestamptz)', 'EXECUTE')],
  array[true, false, false, true, false, false], 'the public entries are service_role only');
select is(
  array[has_table_privilege('authenticated', 'billing_internal.provider_webhook_events', 'SELECT'),
        has_table_privilege('anon', 'billing_internal.provider_webhook_events', 'SELECT'),
        has_table_privilege('service_role', 'billing_internal.provider_webhook_events', 'SELECT'),
        has_table_privilege('service_role', 'billing_internal.provider_webhook_events', 'INSERT'),
        has_table_privilege('service_role', 'billing_internal.provider_webhook_events', 'UPDATE'),
        has_table_privilege('service_role', 'billing_internal.provider_webhook_events', 'DELETE')],
  array[false, false, true, true, true, false], 'provider_webhook_events: no tenant access; service_role SELECT/INSERT/UPDATE only');
select is((select relrowsecurity from pg_class where oid = 'billing_internal.provider_webhook_events'::regclass), true,
  'provider_webhook_events has RLS on (no policy)');
select is((select prosecdef from pg_proc where oid = 'public.billing_sync_apply_system(jsonb, text, timestamptz)'::regprocedure), false,
  'billing_sync_apply_system is SECURITY INVOKER (the service role reaches billing_internal by its own grants)');

-- An authenticated caller is refused at the entry.
set local role authenticated;
select throws_ok($$ select public.billing_webhook_record_system('evtT13b01Z', 'subscription.authenticated', 'sub_T13b01A', '{}'::jsonb) $$,
  '42501', null, 'authenticated cannot call billing_webhook_record_system');
reset role;

-- 2. T1 --------------------------------------------------------------------------------------------------------------------------
insert into billing_internal.provider_webhook_events (event_id, event_type, provider_subscription_id, payload)
values ('evtT13b01A1', 'subscription.authenticated', 'sub_T13b01A', '{}');
select is(
  billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000a',
    pg_temp.snap('sub_T13b01A', '13b01000-0000-4000-8000-00000000000a', 'authenticated', 0, '2026-11-10T09:50:00Z'),
    'evtT13b01A1', '2026-11-10T09:50:00Z') ->> 'transition',
  'T1', 'an authenticated snapshot on an incomplete clinic is T1');
select is(
  (select row(status, trial_start, trial_end, access_ends_at, trial_consumed, provider_status, provider_paid_count, version,
              mandate_method, mandate_display, plan_price_id is not null)::text
     from public.tenant_subscriptions where tenant_id = '13b01000-0000-4000-8000-00000000000a'),
  row('trialing', '2026-11-10T09:50:00Z'::timestamptz, '2026-11-24T04:30:00Z'::timestamptz, '2026-11-25T04:30:00Z'::timestamptz,
      true, 'authenticated', 0, 2, 'upi', '…@okfake', true)::text,
  'T1: trialing, trial_end = start_at (24 Nov 10:00 IST), access_ends_at = + 24 h buffer, trial consumed, version 2, mandate, price');
select is(billing_internal.tenant_access_level('13b01000-0000-4000-8000-00000000000a', '2026-11-10T10:00:00Z'), 'full',
  'the clinic''s access level is full after T1');
select is(billing_internal.tenant_access_level('13b01000-0000-4000-8000-00000000000a', '2026-11-28T04:30:00Z'), 'locked',
  'and locked once the first-charge grace passes without a charge (timestamp rule; CLQ-23: never at the buffer)');
select is(
  (select row(type, from_status, to_status, actor_type, provider_event_id, payload ->> 'transition')::text
     from public.subscription_events where tenant_id = '13b01000-0000-4000-8000-00000000000a'),
  row('trial.started', 'incomplete', 'trialing', 'provider', 'evtT13b01A1', 'T1')::text,
  'one subscription_events row: trial.started by the provider, with the event id');
select is(
  (select array_agg(domain || ':' || version order by domain) from public.clinic_versions
    where tenant_id = '13b01000-0000-4000-8000-00000000000a' and domain in ('billing', 'settings')),
  array['billing:1', 'settings:1'], 'the billing and settings versions were raised once');
select isnt((select processed_at from billing_internal.provider_webhook_events where event_id = 'evtT13b01A1'), null,
  'the event row is marked processed');

-- 3. Duplicate and older snapshots --------------------------------------------------------------------------------------------
select is(
  billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000a',
    pg_temp.snap('sub_T13b01A', '13b01000-0000-4000-8000-00000000000a', 'authenticated', 0, '2026-11-10T09:51:00Z'),
    'evtT13b01A1', '2026-11-10T09:51:00Z') ->> 'outcome',
  'noop', 'the same provider state again is a no-op');
select is(
  billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000a',
    pg_temp.snap('sub_T13b01A', '13b01000-0000-4000-8000-00000000000a', 'cancelled', 0, '2026-11-10T09:00:00Z'),
    null, '2026-11-10T09:52:00Z') ->> 'outcome',
  'stale', 'a snapshot fetched before the applied one is stale (no-op)');
select is(
  (select row(status, version, cancel_at_period_end)::text from public.tenant_subscriptions
    where tenant_id = '13b01000-0000-4000-8000-00000000000a'),
  row('trialing', 2, false)::text, 'neither the duplicate nor the older snapshot changed the row or its version');
select is((select count(*)::int from public.subscription_events where tenant_id = '13b01000-0000-4000-8000-00000000000a'), 1,
  'still exactly one event row');

-- 4. Another clinic's subscription -------------------------------------------------------------------------------------------
select throws_ok(
  $$ select billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000b',
       pg_temp.snap('sub_T13b01A', null, 'authenticated', 0, '2026-11-10T10:00:00Z'), null, '2026-11-10T10:00:00Z') $$,
  'P0001', 'PROVIDER_SUBSCRIPTION_MISMATCH', 'clinic A''s subscription applied to clinic B is refused');
select throws_ok(
  $$ select billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000b',
       pg_temp.snap('sub_T13b01B', '13b01000-0000-4000-8000-00000000000a', 'authenticated', 0, '2026-11-10T10:00:00Z'),
       null, '2026-11-10T10:00:00Z') $$,
  'P0001', 'PROVIDER_SUBSCRIPTION_MISMATCH', 'clinic B''s subscription whose notes name clinic A is refused');
select is(
  (select row(status, version)::text from public.tenant_subscriptions where tenant_id = '13b01000-0000-4000-8000-00000000000b'),
  row('incomplete', 1)::text, 'clinic B did not move');
select throws_ok(
  $$ select billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000b',
       jsonb_set(pg_temp.snap('sub_T13b01B', null, 'authenticated', 0, '2026-11-10T10:00:00Z'), '{status}', '"granted"'),
       null, '2026-11-10T10:00:00Z') $$,
  'P0001', 'SNAPSHOT_INVALID', 'a snapshot with an unknown provider status is refused');

-- 5. Out of order: charged before authenticated (clinic C) ----------------------------------------------------------------------
select is(
  billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000c',
    pg_temp.snap('sub_T13b01C', null, 'active', 1, '2026-11-24T05:00:00Z', '2026-11-24T04:30:00Z', '2026-12-24T04:30:00Z',
                 'captured', '2026-11-24T04:31:00Z'),
    null, '2026-11-24T05:00:00Z') ->> 'transition',
  'T2', 'a charged (active) snapshot seen first moves incomplete straight to active');
select is(
  billing_internal.apply_provider_state('13b01000-0000-4000-8000-00000000000c',
    pg_temp.snap('sub_T13b01C', null, 'authenticated', 0, '2026-11-10T09:50:00Z'), null, '2026-11-24T05:01:00Z') ->> 'outcome',
  'stale', 'the late authenticated snapshot is stale');
select is(
  (select row(status, current_period_end, access_ends_at, provider_paid_count, version)::text
     from public.tenant_subscriptions where tenant_id = '13b01000-0000-4000-8000-00000000000c'),
  row('active', '2026-12-24T04:30:00Z'::timestamptz, '2026-12-25T04:30:00Z'::timestamptz, 1, 2)::text,
  'converged on active: period to 24 Dec, access to + 24 h buffer, one version bump');

-- 6. record_webhook_event -----------------------------------------------------------------------------------------------------
select is(
  billing_internal.record_webhook_event('evtT13b01B1', 'subscription.authenticated', 'sub_T13b01B',
    '{"event":"subscription.authenticated"}', now()) ->> 'status',
  'new', 'a new event id is recorded');
select is(
  (select row(kind, tenant_id, payload ->> 'subscription_id', payload ->> 'event_id', status)::text
     from ops.jobs where dedupe_key = 'billing.sync:sub_T13b01B:evtT13b01B1'),
  row('billing.sync_subscription', null::uuid, 'sub_T13b01B', 'evtT13b01B1', 'pending')::text,
  'one tenant-less billing.sync_subscription job with the subscription and event ids');
select is(
  billing_internal.record_webhook_event('evtT13b01B1', 'subscription.authenticated', 'sub_T13b01B',
    '{"event":"subscription.authenticated"}', now()) ->> 'status',
  'duplicate', 'the replayed event id is a duplicate');
select is((select count(*)::int from ops.jobs where dedupe_key like 'billing.sync:sub_T13b01B:%'), 1,
  'the replay enqueued nothing more');
select is((select count(*)::int from billing_internal.provider_webhook_events where event_id = 'evtT13b01B1'), 1,
  'and recorded nothing more');
select is(
  billing_internal.record_webhook_event('evtT13b01U1', 'account.updated', null, '{"event":"account.updated"}', now()) ->> 'enqueued',
  'false', 'an unknown event type enqueues nothing');
select is(
  (select row(processed_at is not null, last_error)::text from billing_internal.provider_webhook_events where event_id = 'evtT13b01U1'),
  row(true, 'ignored_event_type')::text, 'it is recorded and marked ignored');
select is(
  (select row(billing_internal.record_webhook_event('evtT13b01R1', 'refund.processed', null, '{}', now()) ->> 'enqueued',
              (select processed_at from billing_internal.provider_webhook_events where event_id = 'evtT13b01R1'))::text),
  row('false', null::timestamptz)::text, 'a refund event is recorded unprocessed for 13B-07');
select throws_ok(
  $$ select billing_internal.record_webhook_event('evt with spaces', 'subscription.charged', null, '{}', now()) $$,
  'P0001', 'WEBHOOK_EVENT_INVALID', 'an event id outside the shape is refused');

-- 7. sync_apply -----------------------------------------------------------------------------------------------------------------
insert into billing_internal.provider_webhook_events (event_id, event_type, provider_subscription_id, payload)
values ('evtT13b01N1', 'subscription.charged', 'sub_T13b01Nobody', '{}'), ('evtT13b01X1', 'subscription.charged', 'sub_T13b01B', '{}');
select is(
  billing_internal.sync_apply(pg_temp.snap('sub_T13b01Nobody', null, 'active', 1, now(), now(), now() + interval '30 days'),
                              'evtT13b01N1', now()) ->> 'outcome',
  'unknown_subscription', 'a subscription no clinic has stored is not applied');
select is((select last_error from billing_internal.provider_webhook_events where event_id = 'evtT13b01N1'), 'subscription_unknown',
  'and its event says so');
select is(
  billing_internal.sync_apply(pg_temp.snap('sub_T13b01B', '13b01000-0000-4000-8000-00000000000a', 'authenticated', 0, now()),
                              'evtT13b01X1', now()) ->> 'outcome',
  'refused', 'a snapshot whose notes name another clinic is refused by sync_apply');
select is(
  (select row((select status from public.tenant_subscriptions where tenant_id = '13b01000-0000-4000-8000-00000000000b'),
              (select last_error from billing_internal.provider_webhook_events where event_id = 'evtT13b01X1'))::text),
  row('incomplete', 'PROVIDER_SUBSCRIPTION_MISMATCH')::text, 'nothing moved and the event records the refusal');
select throws_ok(
  $$ select billing_internal.sync_apply('{"provider":"razorpay"}'::jsonb, null, now()) $$,
  'P0001', 'SNAPSHOT_INVALID', 'a malformed snapshot raises');

-- The service-role entry runs the same path.
set local role service_role;
select is(
  public.billing_webhook_record_system('evtT13b01S1', 'subscription.activated', 'sub_T13b01C', '{"event":"subscription.activated"}') ->> 'status',
  'new', 'billing_webhook_record_system records as the service role');
reset role;

select * from finish();
rollback;

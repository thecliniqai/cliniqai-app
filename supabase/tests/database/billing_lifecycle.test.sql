-- billing_lifecycle.test.sql — V2-13b plan 13B-03 (migration 000192; SUB §6.2, §6.3, §10.2; D-16, D-17, A13; T-13B-10, T-13B-12).
-- Time travel with p_now through the access rule and lifecycle_tick:
--   1. grants: the tick, notice, reconcile and cfg functions are out of reach for clients; the system entries are service_role only;
--   2. a cancelled trial locks at trial_end exactly (no buffer), and the tick stores expired (T7) at that instant, not a second before;
--   3. an active cancelling subscription locks at current_period_end; the tick stores T6;
--   4. no charge by the anchor + buffer → past_due (T3) with 4 days grace (first charge); locked at least(grace_until, halted_at); T5;
--   5. buffer 0 and grace 0: a missed renewal locks at the period end itself;
--   6. comp on a trialing clinic (D-17): T3 still happens at trial_end + buffer, access stays full under comp;
--   7. at expired: share links revoked except prescription verification links (SUB-D6), queued messages and reminders cancelled,
--      one access.locked event; a second tick at the same instant changes nothing (idempotent);
--   8. A13: trialing without trial_start is refused by the CHECK;
--   9. notices_due: the debit notice 3 days before (IST day), claimed once (dedupe), released and re-claimable;
--  10. alerts: debit_without_gstin fires with a debit due within 5 days and no supplier GSTIN, not with one; payment_after_cancel fires
--      on a payment.after_cancel event; billing_divergence on a reconcile finding.
-- Synthetic data only; the file rolls back.
begin;
select plan(37);

insert into public.tenants (id, name) values
  ('13b03000-0000-4000-8000-00000000000a', 'Synthetic 13B-03 A trial cancelled'),
  ('13b03000-0000-4000-8000-00000000000b', 'Synthetic 13B-03 B active cancelling'),
  ('13b03000-0000-4000-8000-00000000000c', 'Synthetic 13B-03 C no charge'),
  ('13b03000-0000-4000-8000-00000000000d', 'Synthetic 13B-03 D zero buffer'),
  ('13b03000-0000-4000-8000-00000000000e', 'Synthetic 13B-03 E comp trial');
update public.platform_settings set pending_charge_buffer_hours = 24, supplier_gstin = null;
update public.tenant_subscriptions set status = 'trialing', trial_start = '2026-11-10 15:20+05:30', trial_end = '2026-11-24 10:00+05:30',
       access_ends_at = '2026-11-24 10:00+05:30', cancel_at_period_end = true, canceled_at = '2026-11-12 09:00+05:30', cancel_source = 'owner',
       trial_consumed = true
 where tenant_id = '13b03000-0000-4000-8000-00000000000a';
update public.tenant_subscriptions set status = 'active', trial_start = '2026-10-01 10:00+05:30', trial_end = '2026-10-15 10:00+05:30',
       current_period_start = '2026-11-15 10:00+05:30', current_period_end = '2026-12-15 10:00+05:30',
       access_ends_at = '2026-12-15 10:00+05:30', cancel_at_period_end = true, cancel_source = 'owner', trial_consumed = true
 where tenant_id = '13b03000-0000-4000-8000-00000000000b';
update public.tenant_subscriptions set status = 'trialing', trial_start = '2026-11-10 15:20+05:30', trial_end = '2026-11-24 10:00+05:30',
       access_ends_at = '2026-11-25 10:00+05:30', trial_consumed = true
 where tenant_id in ('13b03000-0000-4000-8000-00000000000c', '13b03000-0000-4000-8000-00000000000e');
update public.tenant_subscriptions set comp_until = '2027-03-01 00:00+05:30' where tenant_id = '13b03000-0000-4000-8000-00000000000e';
update public.tenant_subscriptions set status = 'active', trial_start = '2026-10-01 10:00+05:30', trial_end = '2026-10-15 10:00+05:30',
       current_period_start = '2026-11-15 10:00+05:30', current_period_end = '2026-12-15 10:00+05:30',
       access_ends_at = '2026-12-15 10:00+05:30', trial_consumed = true
 where tenant_id = '13b03000-0000-4000-8000-00000000000d';
insert into public.document_share_tokens (tenant_id, token_hash, resource_type, expires_at) values
  ('13b03000-0000-4000-8000-00000000000a', repeat('a', 64), 'patient_document', '2026-12-30'),
  ('13b03000-0000-4000-8000-00000000000a', repeat('b', 64), 'prescription', '2026-12-30');

create function pg_temp.level(p text, p_now timestamptz) returns text language sql as $$
  select billing_internal.tenant_access_level(('13b03000-0000-4000-8000-00000000000' || p)::uuid, p_now) $$;
create function pg_temp.status(p text) returns text language sql as $$
  select status from public.tenant_subscriptions where tenant_id = ('13b03000-0000-4000-8000-00000000000' || p)::uuid $$;
create function pg_temp.ticked(p_now timestamptz, p text) returns text language sql as $$
  select coalesce(string_agg(x ->> 'transition', ','), '')
    from jsonb_array_elements(billing_internal.lifecycle_tick(p_now)) x
   where x ->> 'tenant_id' = '13b03000-0000-4000-8000-00000000000' || p $$;

-- 1. Grants ---------------------------------------------------------------------------------------------------------------------
select is(
  array[has_function_privilege('authenticated', 'billing_internal.lifecycle_tick(timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.tick_next_state(jsonb, jsonb, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'billing_internal.notices_due(timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_tick_system(timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_notices_system(text, uuid, text, date, timestamptz)', 'EXECUTE'),
        has_function_privilege('authenticated', 'public.billing_reconcile_system(text, uuid, jsonb, timestamptz)', 'EXECUTE'),
        has_table_privilege('authenticated', 'billing_internal.billing_notices', 'SELECT'),
        has_function_privilege('anon', 'public.billing_tick_system(timestamptz)', 'EXECUTE')],
  array[false, false, false, false, false, false, false, false], 'clients reach none of the lifecycle functions or tables');
select is(
  array[has_function_privilege('service_role', 'public.billing_tick_system(timestamptz)', 'EXECUTE'),
        has_function_privilege('service_role', 'public.billing_notices_system(text, uuid, text, date, timestamptz)', 'EXECUTE'),
        has_function_privilege('service_role', 'public.billing_reconcile_system(text, uuid, jsonb, timestamptz)', 'EXECUTE')],
  array[true, true, true], 'the job entries are service_role');

-- 2. Trial cancelled: locked at trial_end exactly ---------------------------------------------------------------------------------
select is(pg_temp.level('a', '2026-11-24 09:59:59+05:30'), 'full', 'trial cancelled: full one second before trial_end');
select is(pg_temp.level('a', '2026-11-24 10:00:00+05:30'), 'locked', 'trial cancelled: locked at trial_end exactly (no buffer)');
select is(pg_temp.ticked('2026-11-24 09:59:59+05:30', 'a'), '', 'the tick before trial_end moves nothing');
select is(pg_temp.ticked('2026-11-24 10:00:00+05:30', 'a'), 'T7', 'the tick at trial_end stores expired (T7)');
select is(pg_temp.status('a'), 'expired', 'clinic A is expired');

-- 7. Locking side effects at expired ------------------------------------------------------------------------------------------------
select is((select count(*)::int from public.document_share_tokens where tenant_id = '13b03000-0000-4000-8000-00000000000a' and revoked_at is not null
            and resource_type = 'patient_document'), 1, 'the patient share link is revoked at expired');
select is((select revoked_at from public.document_share_tokens where tenant_id = '13b03000-0000-4000-8000-00000000000a' and resource_type = 'prescription'),
  null, 'the prescription verification link is kept (SUB-D6: metadata only while expired)');
select is((select count(*)::int from public.subscription_events where tenant_id = '13b03000-0000-4000-8000-00000000000a' and type = 'access.locked'), 1,
  'one access.locked event with the counts');
select is((select count(*)::int from public.subscription_events where tenant_id = '13b03000-0000-4000-8000-00000000000a' and type = 'trial.ended'
            and actor_type = 'system'), 1, 'one trial.ended event by the system');
select is(pg_temp.ticked('2026-11-24 10:00:00+05:30', 'a'), '', 'a second tick at the same instant changes nothing (idempotent)');

-- 4. No charge by anchor + buffer → past_due, then grace end -------------------------------------------------------------------------
select is(pg_temp.ticked('2026-11-25 09:59:00+05:30', 'c'), '', 'within the 24 h buffer nothing moves');
select is(pg_temp.level('c', '2026-11-25 09:59:00+05:30'), 'full', 'and access is full (a charge may be in flight)');
select is(pg_temp.ticked('2026-11-25 10:00:00+05:30', 'c'), 'T3', 'no charge by anchor + buffer: T3 past_due');
-- 6. Comp on a trialing clinic (D-17): the same tick moved E.
select is(pg_temp.status('e'), 'past_due', 'a comped trial still moves at trial_end + buffer (D-17)');
select is(pg_temp.level('e', '2026-12-10 10:00:00+05:30'), 'full', 'and stays full under comp');
select is((select grace_until from public.tenant_subscriptions where tenant_id = '13b03000-0000-4000-8000-00000000000c'),
  '2026-11-28 10:00+05:30'::timestamptz, 'first-charge grace: 4 days from the anchor');
select is(pg_temp.level('c', '2026-11-28 09:59:59+05:30'), 'full', 'past_due: full until grace_until');
select is(pg_temp.level('c', '2026-11-28 10:00:00+05:30'), 'locked', 'past_due: locked at grace_until');
-- The provider reported halted (apply_provider_state stores halted_at and access_ends_at = least(grace, halted)).
update public.tenant_subscriptions set halted_at = '2026-11-27 10:00+05:30', access_ends_at = '2026-11-27 10:00+05:30'
 where tenant_id = '13b03000-0000-4000-8000-00000000000c';
select is(pg_temp.level('c', '2026-11-27 10:00:00+05:30'), 'locked', 'past_due: locked at least(grace_until, halted_at)');
select is(pg_temp.ticked('2026-11-27 10:00:00+05:30', 'c'), 'T5', 'the tick stores T5 at the halt');

-- 5. Buffer 0 and grace 0 -------------------------------------------------------------------------------------------------------------
update public.platform_settings set pending_charge_buffer_hours = 0;
update public.plans set renewal_grace_days = 0 where code = 'standard';
update public.tenant_subscriptions set plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1),
       access_ends_at = '2026-12-15 10:00+05:30' where tenant_id = '13b03000-0000-4000-8000-00000000000d';
-- 3. Active cancelling -------------------------------------------------------------------------------------------------------------
select is(pg_temp.level('b', '2026-12-15 09:59:59+05:30'), 'full', 'active cancelling: full before the period end');
select is(pg_temp.level('b', '2026-12-15 10:00:00+05:30'), 'locked', 'active cancelling: locked at current_period_end');
select is(pg_temp.ticked('2026-12-15 10:00:00+05:30', 'b'), 'T6', 'the tick stores T6');

select is(pg_temp.status('d'), 'past_due', 'buffer 0: T3 at the period end itself (the same tick as B)');
select is(pg_temp.level('d', '2026-12-15 10:00:00+05:30'), 'locked', 'grace 0: locked at once');
update public.platform_settings set pending_charge_buffer_hours = 24;

-- 8. A13 -----------------------------------------------------------------------------------------------------------------------------
select throws_ok($s$update public.tenant_subscriptions set trial_start = null where tenant_id = '13b03000-0000-4000-8000-00000000000e' and status = 'past_due';
                    update public.tenant_subscriptions set status = 'trialing', trial_start = null where tenant_id = '13b03000-0000-4000-8000-00000000000e'$s$,
  '23514', null, 'trialing without trial_start is refused (A13)');

-- 9. Notices ---------------------------------------------------------------------------------------------------------------------------
insert into public.tenants (id, name) values ('13b03000-0000-4000-8000-00000000000f', 'Synthetic 13B-03 F notices');
update public.tenant_subscriptions set status = 'active', trial_start = '2026-10-01 10:00+05:30', trial_end = '2026-10-15 10:00+05:30',
       current_period_start = '2026-11-24 10:00+05:30', current_period_end = '2026-12-24 10:00+05:30',
       access_ends_at = '2026-12-25 10:00+05:30', trial_consumed = true
 where tenant_id = '13b03000-0000-4000-8000-00000000000f';
select is((select count(*)::int from billing_internal.notices_due('2026-12-21 09:00+05:30') where tenant_id = '13b03000-0000-4000-8000-00000000000f' and notice = 'debit_3d'),
  1, 'the debit notice is due 3 IST days before the debit');
select is((select count(*)::int from billing_internal.notices_due('2026-12-20 23:59+05:30') where tenant_id = '13b03000-0000-4000-8000-00000000000f'),
  0, 'not on the day before');
set local role service_role;
select is(public.billing_notices_system('claim', '13b03000-0000-4000-8000-00000000000f', 'debit_3d', '2026-12-21', now()), 'true'::jsonb, 'the first claim wins');
select is(public.billing_notices_system('claim', '13b03000-0000-4000-8000-00000000000f', 'debit_3d', '2026-12-21', now()), 'false'::jsonb, 'a second claim is refused (dedupe)');
select is(public.billing_notices_system('release', '13b03000-0000-4000-8000-00000000000f', 'debit_3d', '2026-12-21', now())
          || public.billing_notices_system('claim', '13b03000-0000-4000-8000-00000000000f', 'debit_3d', '2026-12-21', now()),
  '[true, true]'::jsonb, 'a released (unsent) claim can be claimed again');
reset role;

-- 10. Alerts -------------------------------------------------------------------------------------------------------------------------
update public.tenant_subscriptions set current_period_end = now() + interval '3 days', cancel_at_period_end = false,
       provider_subscription_id = 'sub_T13b03F'
 where tenant_id = '13b03000-0000-4000-8000-00000000000f';
select is((select firing from ops.alert_rule_debit_without_gstin('{"days": 5}')), true, 'a debit within 5 days without a supplier GSTIN fires (critical)');
update public.platform_settings set supplier_gstin = '29AAACC1206D1ZC';
select is((select firing from ops.alert_rule_debit_without_gstin('{"days": 5}')), false, 'with the supplier GSTIN it does not');

insert into public.subscription_events (tenant_id, subject, type, actor_type, payload)
values ('13b03000-0000-4000-8000-00000000000b', 'base', 'payment.after_cancel', 'provider', '{}');
select is((select firing from ops.alert_rule_payment_after_cancel('{"window_days": 7}')), true, 'a charge after the owner''s cancel fires (D-16)');
insert into billing_internal.reconcile_findings (kind, tenant_id, details) values ('divergence', '13b03000-0000-4000-8000-00000000000b', '{}');
select is((select firing from ops.alert_rule_billing_divergence('{"window_hours": 24}')), true, 'a reconcile correction fires billing_divergence');

select * from finish();
rollback;

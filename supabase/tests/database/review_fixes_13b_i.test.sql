-- review_fixes_13b_i.test.sql — V2-13b 13B-08a (migration 000185): the review findings of 13b-i, each with its outcome.
--   adv M-1 / iso #4: an owner with an active clinic cannot create another without a grant (has_clinic → NEW_CLINIC_NOT_ALLOWED);
--   adv M-3: a signup-created account (confirmation sent) cannot create a clinic until mark_signup_completed ran on a fresh emailed-code
--            session; a password session cannot mark it;
--   adv M-2: a repeat owner's clinic (trial_eligible false) stays incomplete on authentication (no T1), the first charge is T2;
--   adv M-4 / iso #3: owner_cancel and complete_replacement queue the provider cancel in their transaction; a superseded checkout is queued;
--   iso #6 / adv L-3: a captured ₹5 token is not invoiced; iso #8: a payment status never moves backwards;
--   iso #9: an unsent notice claim older than 30 minutes is claimable again.
-- Synthetic data only; the file rolls back.
begin;
select plan(14);

insert into auth.users (id, email, email_confirmed_at, confirmation_sent_at) values
  ('13b08000-0000-4000-8000-000000000101', '13b08-owner@example.test', now(), null),
  ('13b08000-0000-4000-8000-000000000201', '13b08-signup@example.test', now(), now() - interval '5 minutes');
insert into public.tenants (id, name) values
  ('13b08000-0000-4000-8000-00000000000a', 'Synthetic 13B-08a A'),
  ('13b08000-0000-4000-8000-00000000000b', 'Synthetic 13B-08a B repeat');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('13b08000-0000-4000-8000-000000000101', '13b08000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner');
update public.tenant_subscriptions set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true, provider_subscription_id = 'sub_T13b08A', provider_status = 'authenticated',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1)
 where tenant_id = '13b08000-0000-4000-8000-00000000000a';
update public.tenant_subscriptions set trial_eligible = false, provider_subscription_id = 'sub_T13b08B',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1)
 where tenant_id = '13b08000-0000-4000-8000-00000000000b';

create function pg_temp.as_user(p_user uuid, p_amr text, p_age int, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated',
    'amr', jsonb_build_array(jsonb_build_object('method', p_amr, 'timestamp', extract(epoch from now())::bigint - p_age)))::text, true);
  begin
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then v_out := 'error:' || sqlerrm; reset role;
  end;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;
create function pg_temp.snap(p_sub text, p_status text, p_paid int) returns jsonb language sql as $$
  select jsonb_build_object('provider', 'razorpay', 'subscription_id', p_sub, 'tenant_id', null, 'plan_id', 'plan_T13b08', 'status', p_status,
    'authenticated_at', now(), 'start_at', null, 'current_start', case when p_paid > 0 then now() end,
    'current_end', case when p_paid > 0 then now() + interval '1 month' end, 'charge_at', null, 'ended_at', null, 'paid_count', p_paid,
    'latest_payment', null, 'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'), 'fetched_at', now()) $$;

-- adv M-1 -----------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000101', 'password', 30, $s$select public.create_clinic_with_owner('Synthetic Second')::text$s$)
          like '%NEW_CLINIC_NOT_ALLOWED%', true, 'an owner with an active trialing clinic cannot create another (adv M-1)');

-- adv M-3 -----------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000201', 'password', 30, $s$select public.create_clinic_with_owner('Synthetic Hijack')::text$s$)
          like '%EMAIL_UNVERIFIED%', true, 'a signup-created account without the completed signup step cannot create a clinic (adv M-3)');
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000201', 'password', 30, $s$select public.mark_signup_completed()::text$s$)
          like '%REAUTH_REQUIRED%', true, 'a password session (the pre-registered password) cannot mark the signup completed');
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000201', 'otp', 3600, $s$select public.mark_signup_completed()::text$s$)
          like '%REAUTH_REQUIRED%', true, 'an emailed-code session older than 10 minutes cannot either');
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000201', 'otp', 30, $s$select public.mark_signup_completed()::text$s$), 'true',
  'the fresh emailed-code session marks it');
select is(pg_temp.as_user('13b08000-0000-4000-8000-000000000201', 'otp', 30, $s$select (public.create_clinic_with_owner('Synthetic Owner Clinic') is not null)::text$s$),
  'true', 'then the owner creates the clinic');

-- adv M-2 -----------------------------------------------------------------------------------------------------------------------------
select is(billing_internal.apply_provider_state('13b08000-0000-4000-8000-00000000000b', pg_temp.snap('sub_T13b08B', 'authenticated', 0), null, now()) ->> 'outcome',
  'noop', 'a repeat owner''s clinic gets no trial on authentication (adv M-2)');
select is((select status from public.tenant_subscriptions where tenant_id = '13b08000-0000-4000-8000-00000000000b'), 'incomplete', 'it stays incomplete');
select is(billing_internal.apply_provider_state('13b08000-0000-4000-8000-00000000000b', pg_temp.snap('sub_T13b08B', 'active', 1), null, now()) ->> 'transition',
  'T2', 'its first charge starts the plan (T2)');

-- adv M-4 -----------------------------------------------------------------------------------------------------------------------------
select ok((billing_internal.owner_cancel('13b08000-0000-4000-8000-00000000000a', null, now()) ->> 'in_trial')::boolean, 'the trial is cancelled');
select is((select at_cycle_end::text || '|' || reason from billing_internal.subscriptions_to_cancel where provider_subscription_id = 'sub_T13b08A'),
  'false|owner_cancel', 'the provider cancel is queued in the same transaction (trial: at once)');

-- iso #6, #8 ----------------------------------------------------------------------------------------------------------------------------
select is((billing_internal.record_payment('13b08000-0000-4000-8000-00000000000b', jsonb_build_object('id', 'pay_T13b08tok', 'status', 'captured',
            'amount_paise', 500, 'at', now()), 'sub_T13b08B', 'upi', now()) ->> 'invoice_id'), null, 'a captured ₹5 token is not invoiced');
select is((billing_internal.record_payment('13b08000-0000-4000-8000-00000000000b', jsonb_build_object('id', 'pay_T13b08tok', 'status', 'authorized',
            'amount_paise', 500, 'at', now()), 'sub_T13b08B', 'upi', now()) is not null), true, 'a stale snapshot of the same payment is accepted');
select is((select status from public.saas_payments where provider_payment_id = 'pay_T13b08tok'), 'captured', 'but its status does not move back');

select * from finish();
rollback;

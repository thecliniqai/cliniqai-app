-- review_fixes_13b_ii.test.sql — V2-13b 13B-08b (migration 000189): each review fix with the case that fails without it.
--   1. ADV-1/ISO-5: interleavings of two Starts: reserve/reserve (the first reservation is released before it is linked: its
--      begin_checkout is refused, the second links) and reserve+begin/reserve (the second is `in_progress`; the linked reservation stays
--      live and cannot be released); a code spends coupon.tenant; a deferred first debit with no live redemption → coupon_unbacked;
--   2. ADV-2: release_stale_reservations keeps the reservation of the clinic's current provider subscription;
--   3. ADV-3/ISO-4: resume carries an offer only before its first discounted cycle (or `forever`); after it, the remaining cycles are
--      forfeited;
--   4. ISO-3 (§14.6 carry rules): resume in the trial carries the same redemption and deferred debit; change method carries free time
--      and a `forever` offer and forfeits a repeating one; re-purchase after expiry does not revive a forfeited redemption;
--   5. ADV-4/ADV-8: a second refund under one receipt is imported (refund_duplicate); a receipt of another payment does not settle our
--      row (refund_receipt_mismatch); verify_payment flags a refunded-sum mismatch; ISO-2/ADV-9: a refused refund fails and frees headroom;
--   6. ISO-8/ADV-7: a cancel_race refund that cannot be made never rolls the payment back (cancel_race_manual);
--   7. ADV-5/ISO-10: D-10 with sign-up closed: a uat code that would not defer the debit is refused (preview, reserve, admin apply), other
--      kinds are refused for the admin too; CHECK free_until >= valid_to on uat coupons;
--   8. ADV-11/ISO-7: a UAT grant never shortens a stronger override; a forfeit removes only the coupon's own grants;
--   9. ISO-6: credit_note_reporting_due follows the ORIGINAL invoice's FY.
-- Synthetic data only; the file rolls back.
begin;
select plan(43);

insert into auth.users (id, email, email_confirmed_at)
select ('13b08000-0000-4000-8000-0000000001' || lpad(g::text, 2, '0'))::uuid, '13b08b-owner-' || g || '@example.test', now()
  from generate_series(1, 12) g;
insert into auth.users (id, email, email_confirmed_at) values ('13b08000-0000-4000-8000-000000000001', '13b08b-admin@example.test', now());
insert into public.platform_admins (user_id, granted_by) values ('13b08000-0000-4000-8000-000000000001', '13b08000-0000-4000-8000-000000000001');
insert into public.tenants (id, name)
select ('13b08000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid, 'Synthetic 13B-08b Clinic ' || g from generate_series(1, 12) g;
insert into public.memberships (user_id, tenant_id, role, status, full_name)
select ('13b08000-0000-4000-8000-0000000001' || lpad(g::text, 2, '0'))::uuid, ('13b08000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid,
       'owner', 'active', 'Synthetic Owner ' || g from generate_series(1, 12) g;
insert into public.billing_profiles (tenant_id, legal_name, state_code)
select ('13b08000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid, 'Synthetic 13B-08b ' || g || ' Pvt Ltd', '29' from generate_series(1, 12) g;
update public.platform_settings set supplier_gstin = '29AAACC1206D1ZC', supplier_state = '29', public_signup_open = true,
       offer_coupons_enabled = true, pending_charge_buffer_hours = 24, credit_notes_reported_through_fy = null;
delete from billing_internal.saas_invoice_sequences;

create function pg_temp.t(n int) returns uuid language sql as $$ select ('13b08000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.o(n int) returns uuid language sql as $$ select ('13b08000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.price() returns uuid language sql as $$ select billing_internal.standard_price('2026-11-10 15:20+05:30') $$;
create function pg_temp.coupon(p_name text, p_kind text, p_extra text, p_vals text, p_first boolean default false) returns uuid language plpgsql as $f$
declare v uuid;
begin
  execute format('insert into billing_internal.coupons (name, purpose, kind, valid_from, valid_to, first_subscription_only%s) values (%L, %L, %L, %L, %L, %s%s) returning id',
                 coalesce(', ' || p_extra, ''), p_name, case when p_kind = 'uat' then 'uat' else 'marketing' end, p_kind,
                 '2026-01-01 00:00+05:30', '2027-01-01 00:00+05:30', p_first::text, coalesce(', ' || p_vals, '')) into v;
  insert into billing_internal.coupon_applicability (coupon_id, plan_id) select v, p.id from public.plans p where p.code = 'standard';
  return v;
end;
$f$;
create function pg_temp.code(p_coupon uuid, p_code text) returns uuid language sql as $$
  insert into billing_internal.coupon_codes (coupon_id, code, single_use) values (p_coupon, p_code, false) returning id $$;
create function pg_temp.snap(p_sub text, p_status text, p_paid int, p_start timestamptz, p_cur_start timestamptz, p_cur_end timestamptz,
                             p_fetched timestamptz, p_pay jsonb default null, p_auth timestamptz default null) returns jsonb language sql as $$
  select jsonb_build_object('provider', 'razorpay', 'subscription_id', p_sub, 'status', p_status, 'paid_count', p_paid,
                            'start_at', p_start, 'current_start', p_cur_start, 'current_end', p_cur_end, 'authenticated_at', p_auth,
                            'latest_payment', p_pay, 'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'), 'fetched_at', p_fetched) $$;
-- The owner's Start trial with a code and the authorised mandate (T1).
create function pg_temp.checkout(n int, p_code text, p_sub text, p_now timestamptz) returns jsonb language plpgsql as $f$
declare v jsonb;
begin
  v := billing_internal.coupon_reserve(pg_temp.t(n), pg_temp.o(n), p_code, p_now);
  perform billing_internal.begin_checkout(pg_temp.t(n), p_sub, pg_temp.price(), true, p_now, (v ->> 'redemption_id')::uuid);
  perform billing_internal.apply_provider_state(pg_temp.t(n), pg_temp.snap(p_sub, 'authenticated', 0, (v ->> 'start_at')::timestamptz, null, null,
                                                p_now + interval '1 minute', null, p_now), null, p_now + interval '1 minute');
  return v;
end;
$f$;
create function pg_temp.red(n int) returns text language sql as $$
  select string_agg(r.status, ',' order by r.reserved_at) from billing_internal.coupon_redemptions r where r.tenant_id = pg_temp.t(n) $$;
create function pg_temp.err(p_sql text) returns text language plpgsql as $f$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlerrm;
end;
$f$;

select set_config('t.free', pg_temp.coupon('Synthetic 08b two months', 'free_cycles', 'free_cycles, duration, duration_cycles', '2, ''repeating'', 2')::text, true);
select pg_temp.code(current_setting('t.free')::uuid, 'FREEX001');
select pg_temp.code(current_setting('t.free')::uuid, 'FREEY001');
select set_config('t.ext', pg_temp.coupon('Synthetic 08b ten days', 'trial_extension', 'trial_extra_days, duration', '10, ''once''')::text, true);
select pg_temp.code(current_setting('t.ext')::uuid, 'TENDAYS1');

-- 1. Two Starts ------------------------------------------------------------------------------------------------------------------------
-- reserve / reserve: B's code releases A's still unlinked reservation; A's begin_checkout must not link anything.
select set_config('t.a1', billing_internal.coupon_reserve(pg_temp.t(1), pg_temp.o(1), 'FREEX001', '2026-11-10 15:20+05:30') ->> 'redemption_id', true);
select set_config('t.a2', billing_internal.coupon_reserve(pg_temp.t(1), pg_temp.o(1), 'TENDAYS1', '2026-11-10 15:20+05:30') ->> 'redemption_id', true);
select is(pg_temp.err(format($$select billing_internal.begin_checkout('%s', 'sub_T08bA1', '%s', true, '2026-11-10 15:20+05:30', '%s')$$,
            pg_temp.t(1), pg_temp.price(), current_setting('t.a1'))), 'COUPON_RESERVATION_INVALID',
  'reserve/reserve: the first Start''s released reservation is not linked to its subscription');
select is(pg_temp.err(format($$select billing_internal.begin_checkout('%s', 'sub_T08bA2', '%s', true, '2026-11-10 15:20+05:30', '%s')$$,
            pg_temp.t(1), pg_temp.price(), current_setting('t.a2'))), 'ok', 'the second Start links its own reservation');
select is((select string_agg(status || ':' || coalesce(provider_subscription_id, '-'), ',' order by reserved_at) from billing_internal.coupon_redemptions
            where tenant_id = pg_temp.t(1)), 'released:-,reserved:sub_T08bA2', 'one live reservation, linked to the live checkout');
-- reserve+begin / reserve: the second Start is in_progress and the linked reservation stays live.
select set_config('t.b1', billing_internal.coupon_reserve(pg_temp.t(2), pg_temp.o(2), 'FREEX001', '2026-11-10 15:20+05:30') ->> 'redemption_id', true);
select billing_internal.begin_checkout(pg_temp.t(2), 'sub_T08bB1', pg_temp.price(), true, '2026-11-10 15:20+05:30', current_setting('t.b1')::uuid);
select is(billing_internal.coupon_reserve(pg_temp.t(2), pg_temp.o(2), 'TENDAYS1', '2026-11-10 15:25+05:30') ->> 'status', 'in_progress',
  'reserve+begin/reserve: the second Start reserves and releases nothing while the checkout is open');
select is(pg_temp.red(2), 'reserved', 'the linked reservation is still live');
select is(billing_internal.coupon_release(pg_temp.t(2), current_setting('t.b1')::uuid, '2026-11-10 15:26+05:30'), false,
  'coupon_release refuses a reservation linked to a provider subscription');
select cmp_ok((select max(count) from private.rate_limit_buckets
                where bucket = 'coupon.tenant' and key_hash = private.rate_limit_key_hash('coupon.tenant', pg_temp.t(2)::text)), '>=', 1,
  'a code at Start spends the clinic''s coupon.tenant budget (ADV-6)');
-- A mandate whose first debit is deferred with no live redemption behind it: coupon_unbacked.
select billing_internal.begin_checkout(pg_temp.t(3), 'sub_T08bC1', pg_temp.price(), true, '2026-11-10 15:20+05:30', null);
select billing_internal.apply_provider_state(pg_temp.t(3), pg_temp.snap('sub_T08bC1', 'authenticated', 0, '2027-01-24 10:00+05:30', null, null,
         '2026-11-10 15:21+05:30', null, '2026-11-10 15:20+05:30'), null, '2026-11-10 15:21+05:30');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'coupon_unbacked' and tenant_id = pg_temp.t(3)), 1,
  'a deferred first debit with no live redemption is a coupon_unbacked finding');
select is((select firing from ops.alert_rule_coupon_unbacked('{"window_hours": 100000}')), true, 'the coupon_unbacked alert fires');

-- 2. release_stale_reservations ---------------------------------------------------------------------------------------------------------
update billing_internal.coupon_redemptions set reserved_until = '2026-11-10 15:00+05:30' where tenant_id = pg_temp.t(2);
select billing_internal.release_stale_reservations(now() + interval '1 day');
select is(pg_temp.red(2), 'reserved', 'a reservation of the clinic''s current provider subscription is never released as stale (ADV-2)');

-- 3./4. Carry rules ---------------------------------------------------------------------------------------------------------------------
-- Resume in the trial (free cycles) carries the same redemption and deferred debit.
select pg_temp.checkout(4, 'FREEX001', 'sub_T08bD1', '2026-11-10 15:20+05:30');
select set_config('t.d_red', (select id::text from billing_internal.coupon_redemptions where tenant_id = pg_temp.t(4) and status = 'applied'), true);
select billing_internal.owner_cancel(pg_temp.t(4), pg_temp.o(4), '2026-11-12 10:00+05:30');
select is((billing_internal.replacement_terms(pg_temp.t(4), 'resume', '2026-11-12 10:05+05:30') ->> 'start_at')::timestamptz,
  '2027-01-24 10:00+05:30'::timestamptz, 'resume in the trial: the new subscription starts at the deferred debit');
select billing_internal.begin_replacement(pg_temp.t(4), 'sub_T08bD2', 'resume', '2026-11-12 10:05+05:30');
select billing_internal.complete_replacement(pg_temp.t(4), pg_temp.snap('sub_T08bD2', 'authenticated', 0, '2027-01-24 10:00+05:30', null, null,
         '2026-11-12 10:06+05:30', null, '2026-11-12 10:06+05:30'), '2026-11-12 10:06+05:30');
select is((select id::text || ':' || status || ':' || provider_subscription_id from billing_internal.coupon_redemptions
            where tenant_id = pg_temp.t(4) and status = 'applied'), current_setting('t.d_red') || ':applied:sub_T08bD2',
  'resume carries the SAME redemption to the new subscription');
select is((select funded_until || '|' || access_ends_at from public.tenant_subscriptions where tenant_id = pg_temp.t(4)),
  ('2027-01-24 10:00+05:30'::timestamptz)::text || '|' || ('2027-01-25 10:00+05:30'::timestamptz)::text, 'the free time and its access carry');
-- Change method (trialing, free cycles): free time carries.
select is((billing_internal.replacement_terms(pg_temp.t(4), 'change_method', '2026-11-13 10:00+05:30') ->> 'start_at')::timestamptz,
  '2027-01-24 10:00+05:30'::timestamptz, 'change method carries the free time (same deferred debit)');
-- Percent coupons: forever carries, repeating forfeits; resume after a used cycle forfeits, before any carries.
select set_config('t.fv', pg_temp.coupon('Synthetic 08b forever', 'percent', 'percent_bp, duration', '1000, ''forever''')::text, true);
select set_config('t.rp', pg_temp.coupon('Synthetic 08b repeating', 'percent', 'percent_bp, duration, duration_cycles', '2000, ''repeating'', 3')::text, true);
update public.tenant_subscriptions s set status = 'active', trial_start = '2026-10-01', trial_end = '2026-10-15', trial_consumed = true,
       current_period_start = '2026-11-15 10:00+05:30', current_period_end = '2026-12-15 10:00+05:30', access_ends_at = '2026-12-16 10:00+05:30',
       plan_price_id = pg_temp.price(), provider_subscription_id = 'sub_T08b' || right(s.tenant_id::text, 2) || 'x', provider_status = 'active'
 where s.tenant_id in (pg_temp.t(5), pg_temp.t(6), pg_temp.t(7));
insert into billing_internal.coupon_redemptions (coupon_id, coupon_code_id, tenant_id, owner_user_id, channel, status, offer_id, cycles_total, cycles_used,
                                                 discount_base_paise, provider_subscription_id, plan_price_id)
values (current_setting('t.fv')::uuid, pg_temp.code(current_setting('t.fv')::uuid, 'FOREVER1'), pg_temp.t(5), pg_temp.o(5), 'checkout', 'applied',
        'offer_T08bFv', null, 2, 14990, 'sub_T08b05x', pg_temp.price()),
       (current_setting('t.rp')::uuid, pg_temp.code(current_setting('t.rp')::uuid, 'REPEAT01'), pg_temp.t(6), pg_temp.o(6), 'checkout', 'applied',
        'offer_T08bRp', 3, 1, 29980, 'sub_T08b06x', pg_temp.price()),
       (current_setting('t.rp')::uuid, pg_temp.code(current_setting('t.rp')::uuid, 'REPEAT02'), pg_temp.t(7), pg_temp.o(7), 'checkout', 'applied',
        'offer_T08bRp', 3, 0, 29980, 'sub_T08b07x', pg_temp.price());
select is(billing_internal.replacement_terms(pg_temp.t(5), 'change_method', now()) ->> 'offer_id', 'offer_T08bFv', 'change method carries a forever offer');
select is(billing_internal.replacement_terms(pg_temp.t(6), 'change_method', now()) ->> 'offer_id', null, 'change method does not carry a repeating offer');
update public.tenant_subscriptions set cancel_at_period_end = true, canceled_at = '2026-11-20', cancel_source = 'owner' where tenant_id in (pg_temp.t(6), pg_temp.t(7));
select is(billing_internal.replacement_terms(pg_temp.t(6), 'resume', now()) ->> 'offer_id', null,
  'resume after a discounted cycle was used does not carry the repeating offer (ADV-3)');
select is(billing_internal.replacement_terms(pg_temp.t(7), 'resume', now()) ->> 'offer_id', 'offer_T08bRp', 'resume before any discounted cycle carries it');
select billing_internal.begin_replacement(pg_temp.t(6), 'sub_T08b06y', 'resume', now());
select billing_internal.complete_replacement(pg_temp.t(6), pg_temp.snap('sub_T08b06y', 'authenticated', 0, '2026-12-15 10:00+05:30', null, null, now(), null, now()), now());
select is(pg_temp.red(6), 'forfeited', 'resume forfeits the remaining cycles of a used repeating offer');
update public.tenant_subscriptions set cancel_at_period_end = false, canceled_at = null, cancel_source = null where tenant_id = pg_temp.t(7);
select billing_internal.begin_replacement(pg_temp.t(7), 'sub_T08b07y', 'change_method', now());
select billing_internal.complete_replacement(pg_temp.t(7), pg_temp.snap('sub_T08b07y', 'authenticated', 0, '2026-12-15 10:00+05:30', null, null, now(), null, now()), now());
select is(pg_temp.red(7), 'forfeited', 'change method forfeits a repeating offer');
-- Re-purchase after expiry does not revive a forfeited redemption.
select pg_temp.checkout(8, 'FREEY001', 'sub_T08bH1', '2026-11-10 15:20+05:30');
select billing_internal.owner_cancel(pg_temp.t(8), pg_temp.o(8), '2026-11-12 10:00+05:30');
select billing_internal.lifecycle_tick('2026-11-24 10:00+05:30');
select is(pg_temp.red(8), 'forfeited', 'a trial cancelled with free cycles expires and forfeits the coupon');
select billing_internal.begin_replacement(pg_temp.t(8), 'sub_T08bH2', 'repurchase', now());
select billing_internal.complete_replacement(pg_temp.t(8), pg_temp.snap('sub_T08bH2', 'active', 1, now(), now(), now() + interval '1 month', now() + interval '1 minute',
         jsonb_build_object('id', 'pay_T08bH2', 'status', 'captured', 'amount_paise', 176882, 'at', now())), now() + interval '1 minute');
select is((select status || '|' || coalesce(funded_until::text, '-') from public.tenant_subscriptions where tenant_id = pg_temp.t(8)) || '|' || pg_temp.red(8),
  'active|-|forfeited', 're-purchase after expiry: active, no funded period, the forfeited coupon not revived');

-- 5. Refund settlement -------------------------------------------------------------------------------------------------------------------
update public.tenant_subscriptions set status = 'active', trial_start = now() - interval '40 days', trial_end = now() - interval '26 days',
       trial_consumed = true, current_period_start = now() - interval '1 day', current_period_end = now() + interval '29 days',
       access_ends_at = now() + interval '30 days', plan_price_id = pg_temp.price(), provider_subscription_id = 'sub_T08bP'
 where tenant_id = pg_temp.t(9);
select billing_internal.record_payment(pg_temp.t(9), jsonb_build_object('id', 'pay_T08bP1', 'status', 'captured', 'amount_paise', 176882, 'at', now() - interval '1 day'), 'sub_T08bP', 'upi', now());
select billing_internal.record_payment(pg_temp.t(9), jsonb_build_object('id', 'pay_T08bP2', 'status', 'captured', 'amount_paise', 176882, 'at', now() - interval '1 hour'), 'sub_T08bP', 'upi', now());
select set_config('t.rf', billing_internal.refund_request((select id from public.saas_payments where provider_payment_id = 'pay_T08bP1'), 1000, 'normal',
                  'goodwill', 'x', null, 'sql', now()) ->> 'refund_id', true);
select set_config('t.key', (select idempotency_key from billing_internal.saas_refunds where id = current_setting('t.rf')::uuid), true);
select is(billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_T08b1', 'payment_id', 'pay_T08bP1', 'amount', 1000, 'status', 'processed',
            'receipt', current_setting('t.key')), now()) ->> 'outcome', 'processed', 'our refund settles by its receipt');
select is(billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_T08b2', 'payment_id', 'pay_T08bP1', 'amount', 1000, 'status', 'processed',
            'receipt', current_setting('t.key')), now()) ->> 'imported', 'true', 'a second provider refund under the same receipt is imported, not swallowed (ADV-4)');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'refund_duplicate' and tenant_id = pg_temp.t(9)), 1, 'refund_duplicate finding');
select is((select refunded_paise from public.saas_payments where provider_payment_id = 'pay_T08bP1'), 2000::bigint, 'both refunds count against the payment');
select set_config('t.rf2', billing_internal.refund_request((select id from public.saas_payments where provider_payment_id = 'pay_T08bP1'), 500, 'normal',
                  'goodwill', 'y', null, 'sql', now()) ->> 'refund_id', true);
select is(billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_T08b3', 'payment_id', 'pay_T08bP2', 'amount', 500, 'status', 'processed',
            'receipt', (select idempotency_key from billing_internal.saas_refunds where id = current_setting('t.rf2')::uuid)), now()) ->> 'imported', 'true',
  'a receipt of another payment does not settle our row: imported on its own payment (ADV-8)');
select is((select status || '|' || count(*) over () from billing_internal.saas_refunds where id = current_setting('t.rf2')::uuid), 'requested|1',
  'our row on the first payment is untouched');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'refund_receipt_mismatch' and tenant_id = pg_temp.t(9)), 1,
  'refund_receipt_mismatch finding');
select is(billing_internal.refund_fail(current_setting('t.rf2')::uuid, 'provider_rejected', now()), true, 'a refused refund fails (ISO-2)');
select is((select status from billing_internal.saas_refunds where id = current_setting('t.rf2')::uuid) || '|' ||
          (select count(*) from billing_internal.reconcile_findings where kind = 'refund_failed' and tenant_id = pg_temp.t(9)) || '|' ||
          (select count(*) from public.subscription_events where tenant_id = pg_temp.t(9) and type = 'refund.failed'), 'failed|1|1',
  'failed, refund_failed finding, refund.failed event');
select is(pg_temp.err(format($$select billing_internal.refund_request('%s', 174882, 'normal', 'goodwill', 'z', null, 'sql', now())$$,
            (select id from public.saas_payments where provider_payment_id = 'pay_T08bP1'))), 'ok', 'its headroom is free again');
select is(billing_internal.refund_verify_payment('pay_T08bP2', 9999, now()), true, 'a provider refunded sum that differs from ours is flagged');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'refund_mismatch' and tenant_id = pg_temp.t(9)), 1, 'refund_mismatch finding');

-- 6. cancel_race refund that cannot be made --------------------------------------------------------------------------------------------
update public.tenant_subscriptions set status = 'active', trial_start = now() - interval '300 days', trial_end = now() - interval '286 days',
       trial_consumed = true, current_period_start = now() - interval '1 day', current_period_end = now() + interval '29 days',
       access_ends_at = now() + interval '29 days', plan_price_id = pg_temp.price(), provider_subscription_id = 'sub_T08bQ',
       cancel_at_period_end = true, cancel_source = 'owner', canceled_at = now() - interval '8 months'
 where tenant_id = pg_temp.t(10);
select is(pg_temp.err(format($$select billing_internal.record_payment('%s', jsonb_build_object('id', 'pay_T08bQ1', 'status', 'captured', 'amount_paise', 176882,
            'at', now() - interval '7 months'), 'sub_T08bQ', 'upi', now())$$, pg_temp.t(10))), 'ok', 'a too-old charge after cancel is still recorded (ISO-8)');
select is((select count(*)::int from public.saas_invoices i join public.saas_payments p on p.id = i.payment_id where p.provider_payment_id = 'pay_T08bQ1') || '|' ||
          (select count(*) from billing_internal.reconcile_findings where kind = 'cancel_race_manual' and tenant_id = pg_temp.t(10)), '1|1',
  'payment and invoice kept; a cancel_race_manual finding instead of the refund');

-- 7. D-10 with sign-up closed -------------------------------------------------------------------------------------------------------------
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, free_until, duration, valid_from, valid_to)
                   values ('Synthetic bad uat', 'uat', 'uat', '2026-12-01', 'once', '2026-01-01', '2027-01-01')$$, '23514', null,
  'CHECK: a uat coupon frees until at least its validity end');
with c as (insert into billing_internal.coupons (name, purpose, kind, free_until, duration, valid_from, valid_to, first_subscription_only)
            values ('Synthetic 08b short pilot', 'uat', 'uat', '2026-11-20 10:00+05:30', 'once', '2026-01-01', '2026-11-15', false) returning id),
     a as (insert into billing_internal.coupon_applicability (coupon_id, plan_id) select c.id, p.id from c, public.plans p where p.code = 'standard')
select set_config('t.uat', (select id::text from c), true);
select pg_temp.code(current_setting('t.uat')::uuid, 'SHORTUAT1');
update public.platform_settings set public_signup_open = false;
select is(billing_internal.coupon_preview(pg_temp.t(11), pg_temp.o(11), 'SHORTUAT1', '2026-11-10 15:20+05:30') ->> 'status', 'invalid',
  'sign-up closed: a uat code that would not defer the debit is refused in the preview (ADV-5)');
select is(billing_internal.coupon_reserve(pg_temp.t(11), pg_temp.o(11), 'SHORTUAT1', '2026-11-10 15:20+05:30') ->> 'status', 'invalid',
  '… and at Start');
select pg_temp.code(current_setting('t.free')::uuid, 'FREEZ001');
select is(pg_temp.err(format($$select platform.apply_coupon_to_tenant('%s', 'FREEZ001', 'x', '13b08000-0000-4000-8000-000000000001')$$, pg_temp.t(11))),
  'COUPON_SIGNUP_CLOSED', 'the admin apply applies the same D-10 gate (ISO-10)');
update public.platform_settings set public_signup_open = true;

-- 8. UAT grants --------------------------------------------------------------------------------------------------------------------------
insert into public.tenant_entitlement_overrides (tenant_id, key, enabled, limit_value, expires_at, reason, granted_by)
values (pg_temp.t(12), 'ai.scribe.monthly_drafts', true, 3000, '2028-01-01', 'pilot by admin', '13b08000-0000-4000-8000-000000000001');
select set_config('t.uat2', pg_temp.coupon('Synthetic 08b pilot', 'uat', 'free_until, duration, grant_entitlements',
                  '''2027-03-01 10:00+05:30'', ''once'', ''[{"key": "ai.scribe", "enabled": true}, {"key": "ai.scribe.monthly_drafts", "enabled": true, "limit_value": 1500}]''::jsonb')::text, true);
select pg_temp.code(current_setting('t.uat2')::uuid, 'PILOT0812');
select pg_temp.checkout(12, 'PILOT0812', 'sub_T08bU1', '2026-11-10 15:20+05:30');
select is((select string_agg(key || ':' || coalesce(limit_value::text, '-') || ':' || to_char(expires_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') || ':' || reason, ',' order by key)
             from public.tenant_entitlement_overrides where tenant_id = pg_temp.t(12)),
  'ai.scribe:-:2027-03-01:coupon:Synthetic 08b pilot,ai.scribe.monthly_drafts:3000:2028-01-01:pilot by admin',
  'a UAT grant never shortens or replaces a stronger admin override (ADV-11)');
select billing_internal.owner_cancel(pg_temp.t(12), pg_temp.o(12), '2026-11-12 10:00+05:30');
select billing_internal.lifecycle_tick('2026-11-24 10:00+05:30');
select is((select string_agg(key || ':' || reason, ',' order by key) from public.tenant_entitlement_overrides where tenant_id = pg_temp.t(12)),
  'ai.scribe.monthly_drafts:pilot by admin', 'the forfeit removes only the coupon''s own grant (ISO-7)');

-- 9. GST reporting anchors on the original invoice ---------------------------------------------------------------------------------------
insert into public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, issued_at, sac, place_of_supply, supplier, buyer, gross_paise,
                                  taxable_paise, tax_rate_bp, cgst_paise, sgst_paise, total_paise, pdf_sha256)
values ('13b08000-0000-4000-8000-0000000009a1', pg_temp.t(9), 'invoice', 'INV', '2025-26', 900001, 'CQ/2025-26/900001', '2026-03-20', '998314', '29', '{}', '{}',
        149900, 149900, 1800, 13491, 13491, 176882, repeat('0', 64));
insert into public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, credit_note_of, issued_at, sac, place_of_supply, supplier, buyer,
                                  gross_paise, taxable_paise, tax_rate_bp, cgst_paise, sgst_paise, total_paise, pdf_sha256)
values ('13b08000-0000-4000-8000-0000000009a2', pg_temp.t(9), 'credit_note', 'CN', '2026-27', 900001, 'CQ/CN/2026-27/900001',
        '13b08000-0000-4000-8000-0000000009a1', '2026-04-10', '998314', '29', '{}', '{}', 1000, 1000, 1800, 90, 90, 1180, repeat('0', 64));
select is((select details -> 'fys' from ops.alert_rule_credit_note_reporting_due('{"days_before": 30}')), '["2025-26"]'::jsonb,
  'a 2026-27 credit note against a 2025-26 invoice is due by 30 Nov 2026 (the invoice''s FY, ISO-6)');

select * from finish();
rollback;

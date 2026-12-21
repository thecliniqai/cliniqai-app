-- coupons.test.sql — V2-13b plan 13B-06 (migration 000192; SUB-COUPON-01/02/03/07; SUB §14.2-§14.6, §14.9 DB rows, §14.10; T-13B-08).
--   1. kind CHECKs; codes normalised (`uat-ab12` = `UATAB12`); per-supply-type offers (20 % → 141506 both; 50 % → 88442 intra /
--      88441 inter); register refuses a mismatched amount; enable refused without both offers; percent/amount refused while the
--      switch is off;
--   2. caps counting reservations (global, single-use code, per tenant, per owner → already_used); no stacking; first_subscription_only;
--      IST window boundaries; the D-10 gate lets only a uat code through while signup is closed;
--   3. lifecycle: trial + 2 free cycles → trialing to the natural anchor, access to funded_until + buffer, FUND at trial_end (active,
--      funded_by coupon), T3 at funded_until + buffer without a charge, the first charge ends the coupon (full invoice, RENEW);
--      trial extension keeps trialing to anchor + X days; cancel during the free period → locked at funded_until with no buffer and
--      the coupon forfeited; cancel during the trial with free cycles → T7 at trial_end; an expired coupon does not affect an applied
--      redemption; late UAT admission → start_at = trial_end; UAT grants expire at free_until;
--   4. a percent coupon's charge: the discount line (taxable = gross − discount, label without the code), cycle counting, the ended
--      redemption; a capture without the expected discount → invoice from the capture + invoice_mismatch, cycle not counted;
--   5. admin apply after the mandate → re-confirm task → the replacement applies it (funded_until on the new subscription);
--   6. security: no API role reads the coupon tables or calls the platform coupon RPCs (aal1 admin refused), the owner view has no
--      code or id, billing_coupon_system is service_role only.
-- Synthetic data only; the file rolls back.
begin;
select plan(81);

insert into auth.users (id, email, email_confirmed_at) values
  ('13b06000-0000-4000-8000-000000000001', '13b06-platform-admin@example.test', now()),
  ('13b06000-0000-4000-8000-000000000101', '13b06-owner-a@example.test', now()),
  ('13b06000-0000-4000-8000-000000000102', '13b06-owner-b@example.test', now()),
  ('13b06000-0000-4000-8000-000000000103', '13b06-owner-c@example.test', now()),
  ('13b06000-0000-4000-8000-000000000104', '13b06-owner-d@example.test', now()),
  ('13b06000-0000-4000-8000-000000000105', '13b06-owner-e@example.test', now()),
  ('13b06000-0000-4000-8000-000000000106', '13b06-owner-f@example.test', now()),
  ('13b06000-0000-4000-8000-000000000107', '13b06-owner-g@example.test', now()),
  ('13b06000-0000-4000-8000-000000000108', '13b06-tester-h@example.test', now()),
  ('13b06000-0000-4000-8000-000000000109', '13b06-owner-i@example.test', now()),
  ('13b06000-0000-4000-8000-000000000110', '13b06-owner-j@example.test', now());
insert into public.platform_admins (user_id, granted_by) values ('13b06000-0000-4000-8000-000000000001', '13b06000-0000-4000-8000-000000000001');
insert into public.tenants (id, name)
select ('13b06000-0000-4000-8000-0000000000' || x)::uuid, 'Synthetic 13B-06 Clinic ' || x
  from unnest(array['0a', '0b', '0c', '0d', '0e', '0f', '1a', '1b', '1c', '1d']) x;
insert into public.memberships (user_id, tenant_id, role, status, full_name)
select ('13b06000-0000-4000-8000-0000000001' || u)::uuid, ('13b06000-0000-4000-8000-0000000000' || t)::uuid, 'owner', 'active', 'Synthetic Owner ' || t
  from (values ('01', '0a'), ('02', '0b'), ('03', '0c'), ('04', '0d'), ('05', '0e'), ('06', '0f'), ('07', '1a'), ('08', '1b'), ('09', '1c'), ('10', '1d')) v(u, t);
insert into public.billing_profiles (tenant_id, legal_name, state_code)
select ('13b06000-0000-4000-8000-0000000000' || x)::uuid, 'Synthetic Clinic ' || x || ' Pvt Ltd', case when x = '0d' then '27' else '29' end
  from unnest(array['0a', '0b', '0c', '0d', '0e', '0f', '1a', '1b', '1c', '1d']) x;
update public.platform_settings set supplier_gstin = '29AAACC1206D1ZC', supplier_state = '29', supplier_legal_name = 'Synthetic Supplier Pvt Ltd',
       public_signup_open = true, offer_coupons_enabled = true, pending_charge_buffer_hours = 24;
delete from billing_internal.saas_invoice_sequences;

create function pg_temp.price() returns uuid language sql as $$ select billing_internal.standard_price('2026-11-10 15:20+05:30') $$;
create function pg_temp.t(p text) returns uuid language sql as $$ select ('13b06000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.o(p text) returns uuid language sql as $$ select ('13b06000-0000-4000-8000-0000000001' || p)::uuid $$;
create function pg_temp.actor() returns uuid language sql as $$ select '13b06000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.coupon(p_spec jsonb) returns uuid language sql as $$
  select (platform.create_coupon('{"valid_from": "2026-01-01T00:00:00+05:30", "valid_to": "2027-06-01T00:00:00+05:30"}'::jsonb || p_spec,
          pg_temp.actor()) ->> 'coupon_id')::uuid $$;
create function pg_temp.code(p_coupon uuid, p_code text) returns uuid language sql as $$
  insert into billing_internal.coupon_codes (coupon_id, code) values (p_coupon, billing_internal.normalise_code(p_code)) returning id $$;
create function pg_temp.snap(p_sub text, p_status text, p_paid int, p_start timestamptz, p_cur_start timestamptz, p_cur_end timestamptz,
                             p_fetched timestamptz, p_pay jsonb default null, p_auth timestamptz default null) returns jsonb language sql as $$
  select jsonb_build_object('provider', 'razorpay', 'subscription_id', p_sub, 'status', p_status, 'paid_count', p_paid,
                            'start_at', p_start, 'current_start', p_cur_start, 'current_end', p_cur_end, 'authenticated_at', p_auth,
                            'latest_payment', p_pay, 'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'),
                            'fetched_at', p_fetched) $$;
-- reserve + begin_checkout + T1 at p_now (the owner's Start trial with a code, then the authorised mandate)
create function pg_temp.checkout(p_tenant uuid, p_owner uuid, p_code text, p_sub text, p_now timestamptz) returns jsonb language plpgsql as $f$
declare v jsonb;
begin
  v := billing_internal.coupon_reserve(p_tenant, p_owner, p_code, p_now);
  if v ->> 'status' <> 'reserved' then return v; end if;
  perform billing_internal.begin_checkout(p_tenant, p_sub, pg_temp.price(), true, p_now, (v ->> 'redemption_id')::uuid);
  perform billing_internal.apply_provider_state(p_tenant, pg_temp.snap(p_sub, 'authenticated', 0, (v ->> 'start_at')::timestamptz, null, null,
                                                p_now + interval '1 minute', null, p_now), null, p_now + interval '1 minute');
  return v;
end;
$f$;
create function pg_temp.sub(p_tenant uuid) returns text language sql as $$
  select s.status || '|' || coalesce(to_char(s.trial_end at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'), '-') || '|' ||
         coalesce(to_char(s.access_ends_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'), '-') || '|' ||
         coalesce(to_char(s.funded_until at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'), '-') || '|' || coalesce(s.funded_by, '-')
    from public.tenant_subscriptions s where s.tenant_id = p_tenant $$;
create function pg_temp.red(p_tenant uuid) returns text language sql as $$
  select string_agg(r.status || ':' || r.cycles_used, ',' order by r.reserved_at) from billing_internal.coupon_redemptions r where r.tenant_id = p_tenant $$;
create function pg_temp.exec_as(p_user uuid, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', p_aal)::text, true);
  set local role authenticated;
  begin
    execute p_sql into v_out;
  exception when others then
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return v_out;
end;
$f$;

-- 1. Kinds, codes, offers -------------------------------------------------------------------------------------------------------------
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, percent_bp, duration, valid_from, valid_to)
                   values ('Synthetic bad', 'marketing', 'percent', 10000, 'once', now(), now() + interval '1 day')$$,
  '23514', null, 'percent_bp 10000 (100 %) is refused: use free_cycles');
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, free_cycles, duration, duration_cycles, valid_from, valid_to)
                   values ('Synthetic bad', 'marketing', 'free_cycles', 13, 'repeating', 13, now(), now() + interval '1 day')$$,
  '23514', null, 'more than 12 free cycles are refused');
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, percent_bp, free_cycles, duration, valid_from, valid_to)
                   values ('Synthetic bad', 'marketing', 'percent', 2000, 2, 'once', now(), now() + interval '1 day')$$,
  '23514', null, 'a percent coupon carrying a free-cycles field is refused (exactly the fields of the kind)');
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, percent_bp, duration, valid_from, valid_to)
                   values ('Synthetic bad', 'marketing', 'percent', 2000, 'repeating', now(), now() + interval '1 day')$$,
  '23514', null, 'repeating without duration_cycles is refused');
select throws_ok($$insert into billing_internal.coupons (name, purpose, kind, free_until, duration, valid_from, valid_to)
                   values ('Synthetic bad', 'uat', 'uat', now() + interval '2 years', 'once', now(), now() + interval '1 day')$$,
  '23514', null, 'a UAT free_until beyond valid_to + 12 months is refused');
select is(billing_internal.normalise_code(' uat-ab12 '), 'UATAB12', 'codes are normalised: upper case, no spaces or hyphens');

select set_config('t.free2', pg_temp.coupon('{"name": "Synthetic two free months", "purpose": "marketing", "kind": "free_cycles", "free_cycles": 2}')::text, true);
select pg_temp.code(current_setting('t.free2')::uuid, 'uat-ab12');
select throws_ok($$select pg_temp.code(current_setting('t.free2')::uuid, 'UATAB12')$$, '23505', null,
  '`uat-ab12` and `UATAB12` are the same code (UNIQUE on the normalised form)');

select is((select array[(x ->> 'total_intra')::bigint, (x ->> 'total_inter')::bigint, (x ->> 'offer_intra')::bigint]
             from billing_internal.coupon_pricing('percent', 2000, null, 149900, 1800, 176882) x),
  array[141506, 141506, 35376]::bigint[], '20 % off: ₹1,415.06 for both supply types, flat offer ₹353.76');
select is((select array[(x ->> 'total_intra')::bigint, (x ->> 'total_inter')::bigint, (x ->> 'offer_intra')::bigint, (x ->> 'offer_inter')::bigint]
             from billing_internal.coupon_pricing('percent', 5000, null, 149900, 1800, 176882) x),
  array[88442, 88441, 88440, 88441]::bigint[], '50 % off: ₹884.42 intra, ₹884.41 inter: one offer per supply type');

select set_config('t.pct', pg_temp.coupon('{"name": "Synthetic launch 20", "purpose": "marketing", "kind": "percent", "percent_bp": 2000,
                                             "duration": "repeating", "duration_cycles": 2, "max_redemptions": 50}')::text, true);
select is((select status from billing_internal.coupons where id = current_setting('t.pct')::uuid), 'paused', 'a percent coupon is created paused');
select throws_ok($$select platform.set_coupon_status(current_setting('t.pct')::uuid, 'active', 'launch', pg_temp.actor())$$,
  'P0001', 'OFFERS_MISSING', 'enabling a percent coupon without its offers is refused');
select throws_ok($$select platform.register_provider_offer(current_setting('t.pct')::uuid, pg_temp.price(), 'intra', 'offer_Synthetic20i', 35377,
                     'limited_cycles', 2, pg_temp.actor())$$, 'P0001', 'OFFER_AMOUNT_MISMATCH', 'an offer amount other than the computed one is refused');
select throws_ok($$select platform.register_provider_offer(current_setting('t.pct')::uuid, pg_temp.price(), 'intra', 'offer_Synthetic20i', 35376,
                     'forever', null, pg_temp.actor())$$, 'P0001', 'OFFER_TERMS_MISMATCH', 'offer terms other than the coupon''s duration are refused');
select lives_ok($$select platform.register_provider_offer(current_setting('t.pct')::uuid, pg_temp.price(), 'intra', 'offer_Synthetic20i', 35376,
                    'limited_cycles', 2, pg_temp.actor())$$, 'the intra offer registers');
select throws_ok($$select platform.set_coupon_status(current_setting('t.pct')::uuid, 'active', 'launch', pg_temp.actor())$$,
  'P0001', 'OFFERS_MISSING', 'one supply type is not enough');
select throws_ok($$select platform.register_provider_offer(current_setting('t.pct')::uuid, pg_temp.price(), 'intra', 'offer_Synthetic20j', 35376,
                     'limited_cycles', 2, pg_temp.actor())$$, 'P0001', 'OFFER_EXISTS', 'unique (coupon, price, supply type)');
select lives_ok($$select platform.register_provider_offer(current_setting('t.pct')::uuid, pg_temp.price(), 'inter', 'offer_Synthetic20i', 35376,
                    'limited_cycles', 2, pg_temp.actor())$$, 'equal amounts: the same Dashboard offer may be registered for both supply types');
select lives_ok($$select platform.set_coupon_status(current_setting('t.pct')::uuid, 'active', 'launch', pg_temp.actor())$$,
  'with both offers the coupon is enabled');
update public.platform_settings set offer_coupons_enabled = false;
select throws_ok($$select platform.create_coupon('{"name": "Synthetic off", "purpose": "marketing", "kind": "amount", "amount_off_paise": 10000,
                     "duration": "once", "valid_to": "2027-01-01T00:00:00Z"}'::jsonb, pg_temp.actor())$$,
  'P0001', 'OFFER_COUPONS_DISABLED', 'percent/amount coupons are refused while offer_coupons_enabled is false (D-15)');
update public.platform_settings set offer_coupons_enabled = true;

-- 2. Caps, stacking, windows, D-10 -------------------------------------------------------------------------------------------------------
select set_config('t.one', pg_temp.coupon('{"name": "Synthetic single slot", "purpose": "goodwill", "kind": "free_cycles", "free_cycles": 1,
                                            "max_redemptions": 1, "first_subscription_only": false}')::text, true);
select set_config('t.one_a', pg_temp.code(current_setting('t.one')::uuid, 'SLOTA001')::text, true);
select set_config('t.one_b', pg_temp.code(current_setting('t.one')::uuid, 'SLOTB001')::text, true);
select is(billing_internal.coupon_reserve(pg_temp.t('0f'), pg_temp.o('06'), 'slota001', '2026-11-10 15:20+05:30') ->> 'status', 'reserved',
  'the first checkout reserves the only slot');
select is(billing_internal.coupon_preview(pg_temp.t('1a'), pg_temp.o('07'), 'SLOTB001', '2026-11-10 15:21+05:30') ->> 'status', 'invalid',
  'a reservation holds the global slot: another clinic is refused (caps count reservations)');
select is(billing_internal.coupon_preview(pg_temp.t('1a'), pg_temp.o('07'), 'SLOTA001', '2026-11-10 15:21+05:30') ->> 'status', 'invalid',
  'a single-use code reserved by another clinic is refused');
update billing_internal.coupon_redemptions set reserved_until = '2026-11-10 15:00+05:30' where tenant_id = pg_temp.t('0f');
select is(billing_internal.release_stale_reservations('2026-11-10 16:30+05:30'), 1, 'a stale checkout reservation is released');
select is(billing_internal.coupon_preview(pg_temp.t('1a'), pg_temp.o('07'), 'SLOTB001', '2026-11-10 16:31+05:30') ->> 'status', 'ok',
  'the released slot is free again');
select throws_ok($$insert into billing_internal.coupon_redemptions (coupon_id, coupon_code_id, tenant_id, channel, status)
                   select current_setting('t.one')::uuid, current_setting('t.one_b')::uuid, pg_temp.t('1a'), 'checkout', s
                     from unnest(array['reserved', 'applied']) s$$,
  '23505', null, 'no stacking: two live redemptions for one clinic fail the partial unique index');

-- per owner / per tenant: the same owner on a second clinic of hers
select set_config('t.free1', pg_temp.coupon('{"name": "Synthetic one free month", "purpose": "partner", "kind": "free_cycles", "free_cycles": 1,
                                             "first_subscription_only": false}')::text, true);
select pg_temp.code(current_setting('t.free1')::uuid, 'PARTNERONE1');
update billing_internal.coupon_codes set single_use = false where code = 'PARTNERONE1';
select is(pg_temp.checkout(pg_temp.t('1b'), pg_temp.o('08'), 'PARTNERONE1', 'sub_T13b06H', '2026-11-10 15:20+05:30') ->> 'status', 'reserved',
  'a multi-use partner code is redeemed once');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values (pg_temp.o('08'), pg_temp.t('1c'), 'owner', 'active', 'Synthetic Owner I2');
select is(billing_internal.coupon_preview(pg_temp.t('1c'), pg_temp.o('08'), 'PARTNERONE1', '2026-11-10 15:22+05:30') ->> 'status', 'already_used',
  'the same owner again: "You have already used this offer" (max_per_owner = 1)');

-- first_subscription_only: an owner whose earlier clinic was charged
insert into billing_internal.billing_owner_ledger (owner_user_id, first_charge_at) values (pg_temp.o('10'), '2026-06-01')
  on conflict (owner_user_id) do update set first_charge_at = excluded.first_charge_at;
select is(billing_internal.coupon_preview(pg_temp.t('1d'), pg_temp.o('10'), 'UATAB12', '2026-11-10 15:22+05:30') ->> 'status', 'invalid',
  'first_subscription_only: an owner with a charged subscription is refused (uniform message)');

-- IST window boundaries
select set_config('t.win', pg_temp.coupon('{"name": "Synthetic December", "purpose": "marketing", "kind": "free_cycles", "free_cycles": 1}')::text, true);
update billing_internal.coupons set valid_from = '2026-12-01 00:00+05:30', valid_to = '2026-12-02 00:00+05:30' where id = current_setting('t.win')::uuid;
select pg_temp.code(current_setting('t.win')::uuid, 'DECEMBER01');
select is(array[billing_internal.coupon_preview(pg_temp.t('1d'), pg_temp.o('09'), 'DECEMBER01', '2026-11-30 23:59:59+05:30') ->> 'status',
                billing_internal.coupon_preview(pg_temp.t('1d'), pg_temp.o('09'), 'DECEMBER01', '2026-12-01 00:00+05:30') ->> 'status',
                billing_internal.coupon_preview(pg_temp.t('1d'), pg_temp.o('09'), 'DECEMBER01', '2026-12-02 00:00+05:30') ->> 'status'],
  array['invalid', 'ok', 'invalid'], 'the window is IST: valid from 1 Dec 00:00 IST, refused from 2 Dec 00:00 IST');

-- D-10: signup closed → only a uat code
update public.platform_settings set public_signup_open = false;
select is(billing_internal.coupon_reserve(pg_temp.t('1d'), pg_temp.o('09'), 'DECEMBER01', '2026-12-01 10:00+05:30') ->> 'status', 'signup_closed',
  'D-10: a non-UAT code cannot start a checkout while signup is closed');
select set_config('t.uat', pg_temp.coupon('{"name": "Synthetic pilot", "purpose": "uat", "kind": "uat", "free_until": "2027-03-01T10:00:00+05:30",
                                           "valid_to": "2027-02-15T00:00:00+05:30",
                                           "grant_entitlements": [{"key": "ai.scribe", "enabled": true}, {"key": "ai.scribe.monthly_drafts", "enabled": true, "limit_value": 1500}]}')::text, true);
insert into billing_internal.coupon_codes (coupon_id, code, assigned_email) values
  (current_setting('t.uat')::uuid, 'PILOTC0001', '13b06-owner-c@example.test'),
  (current_setting('t.uat')::uuid, 'PILOTH0001', '13b06-owner-f@example.test');
select is(billing_internal.coupon_preview(pg_temp.t('0a'), pg_temp.o('01'), 'PILOTC0001', '2026-11-10 15:20+05:30') ->> 'status', 'invalid',
  'an assigned UAT code is refused to another owner');

-- 3. Lifecycle ----------------------------------------------------------------------------------------------------------------------------
-- C: UAT tester, signup closed, real mandate; free until 1 Mar 2027 10:00 IST.
select is(pg_temp.checkout(pg_temp.t('0c'), pg_temp.o('03'), 'pilotc0001', 'sub_T13b06C', '2026-11-10 15:20+05:30') ->> 'start_at',
  to_char('2027-03-01 10:00+05:30'::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"'), 'D-10 accepts a valid uat code; start_at = free_until');
select is(pg_temp.sub(pg_temp.t('0c')), 'trialing|2026-11-24 10:00|2027-03-02 10:00|2027-03-01 10:00|-',
  'UAT: the trial keeps its anchor; access runs to free_until + 24 h (the first debit is scheduled there)');
select is((select string_agg(key || ':' || enabled || ':' || coalesce(limit_value::text, '-') || ':' ||
                             to_char(expires_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD'), ',' order by key)
             from public.tenant_entitlement_overrides where tenant_id = pg_temp.t('0c')),
  'ai.scribe:true:-:2027-03-01,ai.scribe.monthly_drafts:true:1500:2027-03-01', 'UAT grants are overrides expiring at free_until');
update public.platform_settings set public_signup_open = true;

-- A: two free months after the trial.
select is(pg_temp.checkout(pg_temp.t('0a'), pg_temp.o('01'), 'UATAB12', 'sub_T13b06A', '2026-11-10 15:20+05:30') ->> 'status', 'reserved',
  'checkout with a free-cycles code reserves it');
select is(pg_temp.sub(pg_temp.t('0a')), 'trialing|2026-11-24 10:00|2027-01-25 10:00|2027-01-24 10:00|-',
  'trial + 2 free cycles: trialing to the 24 Nov anchor, first debit 24 Jan 10:00 IST, access to 25 Jan with the buffer');
select is(pg_temp.red(pg_temp.t('0a')), 'applied:0', 'the redemption is applied with T1');
select is(billing_internal.tenant_access_level(pg_temp.t('0a'), '2026-12-20 10:00+05:30'), 'full',
  'access holds through the free period even if no tick ran (timestamps only)');
select is((select string_agg(x ->> 'transition', ',') from jsonb_array_elements(billing_internal.lifecycle_tick('2026-11-24 10:00+05:30')) x
            where (x ->> 'tenant_id')::uuid = pg_temp.t('0a')), 'FUND', 'the tick at trial_end starts the free period');
select is(pg_temp.sub(pg_temp.t('0a')), 'active|2026-11-24 10:00|2027-01-25 10:00|2027-01-24 10:00|coupon',
  'active, funded_by coupon, period to the deferred debit; the AI preview ended with the trial (paid plan)');
select is((select ok from (select (count(*) = 0) ok from jsonb_array_elements(billing_internal.lifecycle_tick('2026-11-24 10:00+05:30')) x
                             where (x ->> 'tenant_id')::uuid = pg_temp.t('0a')) y), true, 'a second tick at the same instant changes nothing');
-- An expired campaign (valid_to passed, paused) does not touch an applied redemption.
update billing_internal.coupons set valid_to = '2026-11-30 00:00+05:30', status = 'paused' where id = current_setting('t.free2')::uuid;
select is(billing_internal.tenant_access_level(pg_temp.t('0a'), '2027-01-25 09:59+05:30'), 'full', 'an expired coupon does not affect an applied redemption');
select is(billing_internal.tenant_access_level(pg_temp.t('0a'), '2027-01-28 10:00+05:30'), 'locked',
  'no charge by funded_until: access ends at funded_until + the first-charge grace (CLQ-23: never at the buffer, no tick needed)');
-- The first charge on 24 Jan: RENEW, funded_by cleared, a full invoice, the coupon ended.
select is(billing_internal.apply_provider_state(pg_temp.t('0a'), pg_temp.snap('sub_T13b06A', 'active', 1, '2027-01-24 10:00+05:30',
            '2027-01-24 10:00+05:30', '2027-02-24 10:00+05:30', '2027-01-24 10:10+05:30',
            jsonb_build_object('id', 'pay_T13b06A1', 'status', 'captured', 'amount_paise', 176882, 'at', '2027-01-24 10:05+05:30')),
          null, '2027-01-24 10:10+05:30') ->> 'transition', 'RENEW', 'the deferred first debit renews the period');
select is(pg_temp.sub(pg_temp.t('0a')), 'active|2026-11-24 10:00|2027-02-25 10:00|2027-01-24 10:00|-', 'funded_by cleared; paid to 24 Feb + buffer');
select is((billing_internal.record_payment(pg_temp.t('0a'), jsonb_build_object('id', 'pay_T13b06A1', 'status', 'captured', 'amount_paise', 176882,
            'at', '2027-01-24 10:05+05:30'), 'sub_T13b06A', 'upi', '2027-01-24 10:10+05:30') ->> 'total_paise')::bigint, 176882::bigint,
  'the first debit after the free months is the full ₹1,768.82 (no discount line)');
select is(pg_temp.red(pg_temp.t('0a')), 'ended:2', 'the free-cycles coupon ended with the first charge');

-- B: trial extension of 10 days keeps trialing (and the AI preview) to anchor + 10 days.
select set_config('t.ext', pg_temp.coupon('{"name": "Synthetic ten more days", "purpose": "marketing", "kind": "trial_extension", "trial_extra_days": 10}')::text, true);
select pg_temp.code(current_setting('t.ext')::uuid, 'TENMORE01');
select is(pg_temp.checkout(pg_temp.t('0b'), pg_temp.o('02'), 'TENMORE01', 'sub_T13b06B', '2026-11-10 15:20+05:30') ->> 'status', 'reserved', 'trial extension reserved');
select is(pg_temp.sub(pg_temp.t('0b')), 'trialing|2026-12-04 10:00|2026-12-05 10:00|-|-', 'trial extension: trialing to 4 Dec (anchor + 10 days)');
select is((select count(*)::int from jsonb_array_elements(billing_internal.lifecycle_tick('2026-11-24 10:00+05:30')) x
            where (x ->> 'tenant_id')::uuid = pg_temp.t('0b')), 0, 'no FUND and no T3 at the original anchor');

-- E: free cycles, cancelled during the trial → access ends at trial_end exactly, T7 (not FUND), coupon forfeited.
select set_config('t.free2b', pg_temp.coupon('{"name": "Synthetic two free months B", "purpose": "marketing", "kind": "free_cycles", "free_cycles": 2}')::text, true);
select pg_temp.code(current_setting('t.free2b')::uuid, 'TWOFREE02');
select pg_temp.code(current_setting('t.free2b')::uuid, 'TWOFREE03');
select is(pg_temp.checkout(pg_temp.t('0e'), pg_temp.o('05'), 'TWOFREE02', 'sub_T13b06E', '2026-11-10 15:20+05:30') ->> 'status', 'reserved', 'E reserved');
select is(billing_internal.owner_cancel(pg_temp.t('0e'), pg_temp.o('05'), '2026-11-15 10:00+05:30') ->> 'access_ends_at',
  to_char('2026-11-24 10:00+05:30'::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"'), 'cancel in the trial: access to trial_end exactly');
select is((select string_agg(x ->> 'transition', ',') from jsonb_array_elements(billing_internal.lifecycle_tick('2026-11-24 10:00+05:30')) x
            where (x ->> 'tenant_id')::uuid = pg_temp.t('0e')), 'T7', 'the cancelled trial expires at trial_end (no free period)');
select is(pg_temp.red(pg_temp.t('0e')), 'forfeited:0', 'the coupon is forfeited');

-- G: free cycles, cancelled during the free period → locked at funded_until with no buffer.
select is(pg_temp.checkout(pg_temp.t('1a'), pg_temp.o('07'), 'TWOFREE03', 'sub_T13b06G', '2026-11-10 15:20+05:30') ->> 'status', 'reserved', 'G reserved');
select is((select count(*)::int from jsonb_array_elements(billing_internal.lifecycle_tick('2026-11-24 10:00+05:30')) x
            where (x ->> 'tenant_id')::uuid = pg_temp.t('1a') and x ->> 'transition' = 'FUND'), 1, 'G in its free period');
select is(billing_internal.owner_cancel(pg_temp.t('1a'), pg_temp.o('07'), '2026-12-10 10:00+05:30') ->> 'access_ends_at',
  to_char('2027-01-24 10:00+05:30'::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"'),
  'cancel during the free period: access to funded_until (= start_at) with no buffer');
select is(billing_internal.tenant_access_level(pg_temp.t('1a'), '2027-01-24 10:00+05:30'), 'locked', 'locked at start_at exactly');

-- Late UAT admission: free_until before the trial anchor → start_at = trial_end, no free period.
update billing_internal.coupons set free_until = '2026-11-20 10:00+05:30', valid_to = '2026-11-15 00:00+05:30' where id = current_setting('t.uat')::uuid;
select is(billing_internal.coupon_preview(pg_temp.t('0f'), pg_temp.o('06'), 'PILOTH0001', '2026-11-10 15:20+05:30') ->> 'funded_until', null,
  'late UAT admission: no free period after the trial');
select is((billing_internal.coupon_preview(pg_temp.t('0f'), pg_temp.o('06'), 'PILOTH0001', '2026-11-10 15:20+05:30') ->> 'start_at')::timestamptz,
  '2026-11-24 10:00+05:30'::timestamptz, 'late UAT admission: start_at = trial_end');

-- 4. A discounted charge: percent coupon, inter-state clinic D --------------------------------------------------------------------------------
select pg_temp.code(current_setting('t.pct')::uuid, 'LAUNCH20D');
select is(pg_temp.checkout(pg_temp.t('0d'), pg_temp.o('04'), 'LAUNCH20D', 'sub_T13b06D', '2026-11-10 15:20+05:30') ->> 'offer_id', 'offer_Synthetic20i',
  'the checkout passes the offer of the clinic''s supply type');
select is((billing_internal.record_payment(pg_temp.t('0d'), jsonb_build_object('id', 'pay_T13b06D1', 'status', 'captured', 'amount_paise', 141506,
            'at', '2026-11-24 10:05+05:30'), 'sub_T13b06D', 'upi', '2026-11-24 10:10+05:30') ->> 'total_paise')::bigint, 141506::bigint,
  'a discounted cycle: ₹1,415.06 captured and invoiced');
select is((select array[gross_paise, discount_paise, taxable_paise, igst_paise, total_paise]::text || '|' || discount_label
             from public.saas_invoices where payment_id = (select id from public.saas_payments where provider_payment_id = 'pay_T13b06D1')),
  '{149900,29980,119920,21586,141506}|Synthetic launch 20, 1 of 2', 'the discount line: taxable = gross − discount, IGST on the taxable value, label without the code');
select is((billing_internal.record_payment(pg_temp.t('0d'), jsonb_build_object('id', 'pay_T13b06D2', 'status', 'captured', 'amount_paise', 176882,
            'at', '2026-12-24 10:05+05:30'), 'sub_T13b06D', 'upi', '2026-12-24 10:10+05:30') ->> 'total_paise')::bigint, 176882::bigint,
  'the offer was not applied by the provider: the invoice follows the capture');
select is((select count(*)::int from billing_internal.reconcile_findings where kind = 'invoice_mismatch' and tenant_id = pg_temp.t('0d')), 1,
  'the mismatch is a finding (billing_invoice_mismatch alert)');
select is(pg_temp.red(pg_temp.t('0d')), 'applied:1', 'the undiscounted capture did not use a cycle');
select is((billing_internal.record_payment(pg_temp.t('0d'), jsonb_build_object('id', 'pay_T13b06D3', 'status', 'captured', 'amount_paise', 141506,
            'at', '2027-01-24 10:05+05:30'), 'sub_T13b06D', 'upi', '2027-01-24 10:10+05:30') ->> 'invoice_number') is not null, true, 'cycle 2 invoiced');
select is(pg_temp.red(pg_temp.t('0d')) || '|' || (select discount_label from public.saas_invoices
                                                    where payment_id = (select id from public.saas_payments where provider_payment_id = 'pay_T13b06D3')),
  'ended:2|Synthetic launch 20, 2 of 2', 'the last discounted cycle ends the redemption');

-- 5. Admin apply after the mandate → re-confirm → the replacement applies it -----------------------------------------------------------------
select throws_ok($$select platform.apply_coupon_to_tenant(pg_temp.t('0b'), 'TWOFREE03', 'goodwill', pg_temp.actor())$$,
  'P0001', 'COUPON_STACKING', 'no stacking: clinic B already has its trial-extension coupon');
update billing_internal.coupon_redemptions set status = 'ended' where tenant_id = pg_temp.t('0b');
select pg_temp.code(current_setting('t.free1')::uuid, 'PARTNERONE2');
select is(platform.apply_coupon_to_tenant(pg_temp.t('0b'), 'partnerone2', 'goodwill for a pilot', pg_temp.actor()) ->> 'reconfirm', 'true',
  'after the mandate the admin attaches a re-confirm task');
select is((select array[action, channel] from public.platform_audit_log where target_tenant_id = pg_temp.t('0b') order by occurred_at desc limit 1),
  array['coupon.applied_to_tenant', 'sql'], 'audited (actor rule, sql channel)');
select is(billing_internal.replacement_terms(pg_temp.t('0b'), 'reconfirm', '2026-11-20 10:00+05:30') ->> 'start_at',
  to_char('2027-01-04 10:00+05:30'::timestamptz at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"'),
  're-confirm: the new subscription starts one free month after the (extended) trial end');
select lives_ok($$select billing_internal.begin_replacement(pg_temp.t('0b'), 'sub_T13b06B2', 'reconfirm', '2026-11-20 10:00+05:30')$$, 'the owner re-confirms');
select is(billing_internal.complete_replacement(pg_temp.t('0b'), pg_temp.snap('sub_T13b06B2', 'authenticated', 0, '2027-01-04 10:00+05:30', null, null,
            '2026-11-20 10:01+05:30', null, '2026-11-20 10:01+05:30'), '2026-11-20 10:01+05:30') ->> 'old_subscription_id', 'sub_T13b06B',
  'the old subscription is replaced (queued for cancel)');
select is(pg_temp.sub(pg_temp.t('0b')) || '|' || pg_temp.red(pg_temp.t('0b')),
  'trialing|2026-12-04 10:00|2027-01-05 10:00|2027-01-04 10:00|-|ended:0,applied:0', 'applied on the new subscription: a free month after the trial');

-- 6. Security --------------------------------------------------------------------------------------------------------------------------------
select is(array[has_table_privilege('authenticated', 'billing_internal.coupons', 'SELECT'), has_table_privilege('authenticated', 'billing_internal.coupon_codes', 'SELECT'),
                has_table_privilege('authenticated', 'billing_internal.coupon_redemptions', 'SELECT'), has_table_privilege('service_role', 'billing_internal.coupon_codes', 'SELECT'),
                has_function_privilege('authenticated', 'public.billing_coupon_system(text, uuid, uuid, jsonb, timestamptz)', 'EXECUTE'),
                has_function_privilege('anon', 'platform.create_coupon(jsonb, uuid)', 'EXECUTE')],
  array[false, false, false, false, false, false], 'no API role reads coupon tables or codes; the coupon entry is service_role only');
select alike(pg_temp.exec_as(pg_temp.o('01'), 'aal2', $$select count(*)::text from billing_internal.coupon_codes$$), 'error:42501:%',
  'an owner cannot select the codes (no USAGE on billing_internal)');
select is(pg_temp.exec_as(pg_temp.o('01'), 'aal2', $$select platform.generate_codes(current_setting('t.free1')::uuid, 1)::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot generate codes');
select is(pg_temp.exec_as(pg_temp.actor(), 'aal1', $$select platform.apply_coupon_to_tenant('13b06000-0000-4000-8000-00000000000f', 'SLOTB001', 'x')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a platform admin at aal1 is refused (MFA required)');
select is((select string_agg(k, ',' order by k) from jsonb_object_keys(
             pg_temp.exec_as(pg_temp.o('02'), 'aal1', $$select (public.my_billing_overview() -> 'coupon')::text$$)::jsonb) k),
  'cycles_total,cycles_used,discount_base_paise,duration,free_cycles,free_until,kind,name,reconfirm,start_at,status,trial_extra_days',
  'the owner view of the coupon carries no code and no id');
select is((select count(*)::int from public.platform_audit_log where payload::text like '%UATAB12%' or payload::text like '%PARTNERONE2%'), 0,
  'no code ever reaches the audit trail');

select * from finish();
rollback;

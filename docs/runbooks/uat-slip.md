# Runbook: paid launch slips (UAT codes would debit too early)

V2-15 plan 15-04, SUB-COUPON-08, SUBSCRIPTIONS_AND_PLANS section 14.8 "If paid launch slips". `uat` codes fix the first
debit date (`start_at = free_until`) at signup, and UPI subscriptions cannot be updated at the provider. A late G7 (no
GSTIN, Supabase not on Pro, UAT extended by a section 9.1 trigger) would therefore debit testers automatically, possibly
with GST charged and no GSTIN.

**Hard rule: no debit may run without a GSTIN in `platform_settings`.**

## 1. When to run it

Decide at **T-10 days** before the earliest `free_until`: will G7 pass at least **5 days before** that date?
If yes, do nothing but keep the check on the calendar. If not, run this runbook **before T-3** (before the first notice
goes out). If a debit already happened, go to section 5.

Find the earliest date (counts and dates only):

```sql
-- V2-13b coupons (migration 000192): applied redemptions of a `uat` coupon.
select min(r.free_until) as earliest_free_until, count(distinct r.tenant_id) as affected_tenants
  from billing_internal.coupon_redemptions r join billing_internal.coupons c on c.id = r.coupon_id
 where c.kind = 'uat' and r.status = 'applied';
-- The tenant ids for section 2 (ids only):
select r.tenant_id, r.provider_subscription_id, r.free_until
  from billing_internal.coupon_redemptions r join billing_internal.coupons c on c.id = r.coupon_id
 where c.kind = 'uat' and r.status = 'applied' order by r.free_until;
```

The `debit_without_gstin` alert (`docs/runbooks/alerts.md`) fires 5 days before such a debit while no GSTIN is set; the
query in `docs/runbooks/subscriptions-sql.md` section "GSTIN slip" lists the clinics due within 10 days.

## 2. Steps (per affected tenant, through `platform.*` RPCs; never raw updates)

1. **Grant comp access** until the new date with `platform.set_comp` (migration 000085; `docs/runbooks/subscriptions-sql.md`
   "Comp a pilot clinic"). The reason is exactly `uat_slip` (section 4 counts it):
   `select platform.set_comp('<tenant_id>', '<new date>', 'uat_slip', p_actor => '<admin_user_id>');`
2. **Cancel the provider subscription before its first debit** in the **Razorpay Dashboard** (Subscriptions > the
   subscription id from section 1 > Cancel, immediately, not at cycle end). There is no `platform.*` cancel RPC in the
   merged V2-13b/13c migrations (the owner's cancel is `billing_internal.owner_cancel`, behind the owner's billing page,
   and is at period end); do not call `billing_internal` functions by hand. The `subscription.cancelled` webhook then
   moves the local row (`tenant_subscriptions.provider_status = 'cancelled'`). Record the provider subscription id.
   Access continues through comp.
3. Confirm: the tenant's billing page shows "UAT access until <new date>" and the provider shows the subscription
   cancelled with no pending charge.

Alternative (when the new date is within the provider's deferral limit): issue the owner the "Re-confirm AutoPay" task
(section 14.5 step 6) with a later `start_at`; this needs each owner's action, so prefer the comp path.

## 3. Tell the testers

Use the template in `docs/uat/campaign-guide.md` ("exit date moved"): the new date, that nothing is charged until
then, that owners will be asked to confirm AutoPay again at paid launch, and the support contact.

## 4. Verify

```sql
-- Clinics comped with reason uat_slip (platform.set_comp writes a `comp.set` subscription event with the reason).
with slipped as (select distinct e.tenant_id from public.subscription_events e where e.reason = 'uat_slip' and e.type = 'comp.set')
select count(*) filter (where s.comp_until is not null and s.comp_until > now()) as comped,
       count(*) filter (where s.provider_status = 'cancelled') as provider_cancelled
  from public.tenant_subscriptions s join slipped using (tenant_id);   -- both equal the affected tenant count
```

Dashboard check: the Razorpay subscriptions list shows no `authenticated` UAT subscription with a charge date before the
new launch date.

## 5. A tester was debited anyway

1. Stop: no further debits (cancel the subscription immediately).
2. Refund in full through `platform.refund_payment` (migration 000193; `docs/runbooks/subscriptions-sql.md` "Refunds and
   credit notes") with reason code `uat_tester`:
   `select platform.refund_payment('<saas_payment_id>', <captured amount in paise>, 'normal', 'uat_tester', 'tester debited after a launch slip', p_actor => '<admin_user_id>');`
3. If GST was charged without a GSTIN, record it in the incident timeline (`docs/runbooks/incident.md`, severity 2) and
   inform the PO's accountant if one exists.
4. Send the owner the apology and refund notice (template in `docs/uat/campaign-guide.md`).

## 6. After launch is ready

At G7, each affected owner completes a normal AutoPay checkout (the trial is consumed). Keep the `uat_slip` reason on the
audit trail.

```
earliest free_until: <date>   affected tenants: <n>
comped: <n>   provider cancelled: <n>   testers notified: yes/no
```

# Runbook: subscriptions, prices and product availability in SQL

V2-05 plan 05-09b (SUB-01, AI-18; SUBSCRIPTIONS_AND_PLANS.md §6.2, §8.1, §9.2; migration
`000085_platform_admin_rpcs`). Until the platform admin screens exist (V2-13c), every subscription, price and product
change is made with the vetted snippets below, in the Supabase SQL editor of the intended environment. They **call the
`platform.*` RPCs, never raw `UPDATE`s** on `tenant_subscriptions`, `plans`, `plan_prices` or
`tenant_entitlement_overrides`: the RPCs check the actor, keep `access_ends_at` and `version` consistent, and write the
audit trail (`platform_audit_log`) and the clinic's lifecycle log (`subscription_events`).

Agents never run these against a hosted project: the PO (or an operator with the PO's approval) runs them. Synthetic or
pilot data only. Reasons are stored in the audit trail: write a short business reason ("pilot clinic", "AI pilot"),
never a patient's or a person's details.

## Who may call the RPCs (the actor rule)

| Caller | `p_actor` | Requirement | Recorded as |
|---|---|---|---|
| SQL editor (`postgres`) or the service role | **required** | an active row in `platform_admins` (not revoked) | `p_actor`, channel `sql` |
| A signed-in user (the V2-13c admin UI) | **ignored** | `public.is_platform_admin()`: an active `platform_admins` row for the user **and** an `aal2` (MFA) session | the user, channel `ui` |

Anyone else is refused with `PLATFORM_ADMIN_REQUIRED` (42501); a missing, unknown or revoked `p_actor` with
`PLATFORM_ACTOR_INVALID` (42501). Nothing is written by a refused call. `anon` cannot reach the `platform` schema at all.

Note: the caller is read from the session's role (PostgREST's `SET ROLE`, else the connecting user), not from
`current_user`, which inside these SECURITY DEFINER functions is always their owner. The SQL editor must connect as
`postgres`; any other database user is treated as a signed-in caller and refused.

## Platform admins (bootstrap and revocation)

Admins are not a clinic role and cannot be added through any UI in v2.0 (SUB §9.2). Use a **dedicated admin
identity** (its own email, TOTP enrolled in V2-13c), never a clinic-owner test account. Every insert or update of
`platform_admins` is audited by a trigger (`platform_admin.granted` / `platform_admin.updated`).

```sql
-- Grant (the first admin: granted_by null; later admins: the granting admin's user id).
insert into public.platform_admins (user_id, granted_by) values ('<admin_user_id>', '<granting_admin_user_id or null>');
-- Revoke (never delete: the row and its audit trail stay).
update public.platform_admins set revoked_at = now() where user_id = '<admin_user_id>' and revoked_at is null;
-- Check
select user_id, granted_at, granted_by, revoked_at from public.platform_admins order by granted_at;
```

## Snippets

```sql
-- New price for NEW subscriptions (old price rows stay for grandfathered clinics).
-- plan, billing model (v2.0: flat_recurring only), base amount (paise, GST-exclusive), tax rate (bp), tax_inclusive
-- (must be false, PO-20), provider plan id (created in Razorpay for the derived charge amount, or null to prepare the
-- row first), active from (now or later; it must start after every existing version of the plan).
-- The plan's open version closes exactly when the new one starts; the cadence copies the previous version (monthly).
select platform.create_plan_price('standard', 'flat_recurring', 179900, 1800, false, '<razorpay_plan_id>',
                                  '2027-04-01 00:00+05:30', p_actor => '<admin_user_id>');

-- Make a product purchasable (refused with PRODUCT_PRICE_REQUIRED unless the plan has a price active NOW with a
-- provider plan id; a trial or retired plan is refused with PRODUCT_STATE_INVALID). Withdrawing needs no price.
select platform.set_product_availability('ai_voice_receptionist', p_purchasable => true, p_visibility => 'public',
                                         p_actor => '<admin_user_id>');

-- Extend a trial (status trialing only; 0 < interval <= 90 days). access_ends_at = new trial_end + the pending-charge
-- buffer (no buffer if the trial is being cancelled). The provider's first-charge date is not moved (V2-13b).
select platform.extend_trial('<tenant_id>', interval '7 days', 'pilot clinic', p_actor => '<admin_user_id>');

-- Grant AI evaluation (a boolean key takes no limit; an enabled limit key needs one). A second grant of the same key
-- replaces it. To switch a key off before expiry, grant it with p_enabled => false.
select platform.grant_override('<tenant_id>', 'ai.scribe', true, null, now() + interval '30 days', 'AI pilot',
                               p_actor => '<admin_user_id>');
select platform.grant_override('<tenant_id>', 'ai.scribe.monthly_drafts', true, 1500, now() + interval '30 days',
                               'AI pilot', p_actor => '<admin_user_id>');
```

## Comp a pilot clinic

A comp (`comp_until`) gives full access whatever the subscription status, except `purged` (SUB §6.1). It is a flag,
not a state: the status is unchanged, and access returns to the status rule when the comp ends or is cleared.

```sql
-- Comp for 90 days (the end must be in the future and less than five years away).
select platform.set_comp('<tenant_id>', now() + interval '90 days', 'pilot clinic', p_actor => '<admin_user_id>');
-- End the comp now.
select platform.set_comp('<tenant_id>', null, 'pilot ended', p_actor => '<admin_user_id>');
```

A comped clinic gets the Standard keys only if its subscription row points at a Standard price (`plan_price_id`); a
comp without a price has full access but no entitlement keys (research Pitfall 8). The local and staging demo clinics
are seeded `active` with the Standard price and a one-year comp (05-09c).

## Read a clinic's access level safely

`billing_internal.*` is executable by the service role only (never `authenticated`/`anon`, acceptance 9). In the SQL
editor (or as the service role) read the level at the current time with the system wrapper, which takes no `p_now`:

```sql
select public.tenant_access_for_system('<tenant_id>');            -- full | locked | onboarding | none | null (no row)
select status, trial_end, current_period_end, access_ends_at, comp_until, version
  from public.tenant_subscriptions where tenant_id = '<tenant_id>';
```

Time travel (`billing_internal.tenant_access_level(<tenant>, <p_now>)`) is for tests only; never build a decision on a
caller-supplied time.

## Audit

```sql
select occurred_at, channel, action, actor_id, target_tenant_id, payload
  from public.platform_audit_log order by occurred_at desc limit 50;
select occurred_at, type, from_status, to_status, actor_type, actor_id, reason
  from public.subscription_events where tenant_id = '<tenant_id>' order by occurred_at desc;
```

Neither table can be written by any API role or by the service role.

## Coupons (V2-13b 13B-06; SUBSCRIPTIONS_AND_PLANS §14)

One coupon per clinic, no stacking. Codes are bearer secrets: `generate_codes` returns them once (export them to a file
for the invite emails); they are never written to the audit log and no API role can list them. Kinds: `free_cycles`
(N free months after the trial, deferred first debit), `trial_extension` (X more trial days), `uat` (free until a fixed
date, optional AI grants), `percent` / `amount` (Razorpay flat offers; switched off until the PO's test-mode checklist,
`platform_settings.offer_coupons_enabled`). Codes are case- and hyphen-insensitive (`uat-ab12` = `UATAB12`).

```sql
-- The UAT campaign (§14.8): free until the planned UAT exit, AI preview (opt-in still applies) with 1,500 drafts a month.
select platform.create_coupon('{"name": "Pilot programme", "purpose": "uat", "kind": "uat",
  "free_until": "2027-03-01T10:00:00+05:30", "valid_to": "2027-02-15T00:00:00+05:30",
  "grant_entitlements": [{"key": "ai.scribe", "enabled": true},
                         {"key": "ai.scribe.monthly_drafts", "enabled": true, "limit_value": 1500}]}'::jsonb,
  p_actor => '<admin_user_id>');                                     -- returns coupon_id
-- One single-use code per tester, bound to the tester's email (shown once, with hyphens for reading).
select platform.generate_codes('<coupon_id>', null, 'UAT', true, array['tester1@example.test', 'tester2@example.test'],
                               p_actor => '<admin_user_id>');
-- The invite link: https://<app>/onboarding/billing?code=<code> (the page strips it from the address bar).

-- Two free months for a goodwill gesture (not first-subscription-only), 10 single-use codes.
select platform.create_coupon('{"name": "Goodwill two months", "purpose": "goodwill", "kind": "free_cycles",
  "free_cycles": 2, "first_subscription_only": false, "valid_to": "2027-06-30T00:00:00+05:30"}'::jsonb, p_actor => '<admin_user_id>');
select platform.generate_codes('<coupon_id>', 10, null, true, null, p_actor => '<admin_user_id>');

-- Percent/amount (after the §14.9 checklist): create (paused), read both offer amounts from the result's `pricing`,
-- create those flat offers in the Razorpay Dashboard, register each, then enable.
update public.platform_settings set offer_coupons_enabled = true;    -- PO decision only
select platform.create_coupon('{"name": "Launch 20", "purpose": "marketing", "kind": "percent", "percent_bp": 2000,
  "duration": "repeating", "duration_cycles": 3, "max_redemptions": 200, "valid_to": "2027-06-30T00:00:00+05:30"}'::jsonb,
  p_actor => '<admin_user_id>');
select platform.register_provider_offer('<coupon_id>', '<plan_price_id>', 'intra', '<offer_id>', 35376, 'limited_cycles', 3,
                                        p_actor => '<admin_user_id>');
select platform.register_provider_offer('<coupon_id>', '<plan_price_id>', 'inter', '<offer_id>', 35376, 'limited_cycles', 3,
                                        p_actor => '<admin_user_id>');
select platform.set_coupon_status('<coupon_id>', 'active', 'launch', p_actor => '<admin_user_id>');
-- A vanity code (marketing campaigns with a cap only).
select platform.generate_codes('<coupon_id>', 1, null, false, null, p_actor => '<admin_user_id>', p_code => 'LAUNCH20');

-- Attach a code to a clinic: before checkout it is used at checkout; after the mandate the owner sees
-- "Re-confirm AutoPay to apply your offer" (a new subscription carrying the coupon; the old one ends at cycle end).
select platform.apply_coupon_to_tenant('<tenant_id>', '<code>', 'support ticket 123', p_actor => '<admin_user_id>');
-- Revoke a live redemption (abuse): no further discount lines. A registered offer must also be deleted from the provider
-- subscription in the Dashboard; free time already scheduled runs on unless the clinic is force-expired.
select platform.revoke_redemption('<redemption_id>', 'abuse: shared code', p_actor => '<admin_user_id>');
-- Pause or archive a campaign (applied redemptions are not affected).
select platform.set_coupon_status('<coupon_id>', 'paused', 'UAT exit', p_actor => '<admin_user_id>');

-- Read a clinic's coupon and the campaign's redemptions (service role / SQL editor).
select r.status, r.channel, r.free_until, r.cycles_used, r.cycles_total, c.name
  from billing_internal.coupon_redemptions r join billing_internal.coupons c on c.id = r.coupon_id
 where r.tenant_id = '<tenant_id>' order by r.reserved_at desc;
select status, count(*) from billing_internal.coupon_redemptions where coupon_id = '<coupon_id>' group by status;
```

Errors: `OFFER_COUPONS_DISABLED` (switch off), `OFFER_AMOUNT_MISMATCH` (use the amount `create_coupon` returned for that
supply type), `OFFER_TERMS_MISMATCH`, `OFFERS_MISSING` (both supply types per live price), `COUPON_STACKING` (the clinic
has a live coupon), `COUPON_INVALID` / `COUPON_ALREADY_USED` (the same checks as checkout).

## Refunds and credit notes (V2-13b 13B-07; SUBSCRIPTIONS_AND_PLANS §14.7)

A refund is the exception path (a tester charged by mistake, a double debit, goodwill). It never changes access; ending access is a
separate force action. The RPC records a `requested` row and an idempotent `billing.refund` job; the job refunds at Razorpay with
the row's idempotency key as the `receipt` (a retried job never refunds twice), and the refund settles from provider truth (the
`refund.*` webhook, the job's answer, or the daily reconcile). A processed refund of an invoiced payment issues a GST credit note
(series `CQ/CN/<FY>/…`) from that invoice's own lines. Gateway fees are not returned; `optimum` costs extra.

```sql
-- Find the payment (newest first).
select p.id, p.provider_payment_id, p.amount_paise, p.refunded_paise, p.status, p.captured_at, i.number
  from public.saas_payments p left join public.saas_invoices i on i.payment_id = p.id and i.doc_type = 'invoice'
 where p.tenant_id = '<tenant_id>' order by p.captured_at desc;
-- Full refund of a tester charged by mistake (uat_tester), or part of a payment (double_debit | goodwill | other).
select platform.refund_payment('<saas_payment_id>', 176882, 'normal', 'uat_tester', 'tester charged after the pilot', p_actor => '<admin_user_id>');
select platform.refund_payment('<saas_payment_id>', 50000, 'optimum', 'goodwill', 'outage 3 Dec', p_actor => '<admin_user_id>');
-- Its state and credit note.
select r.status, r.amount_paise, r.reason_code, r.provider_refund_id, r.processed_at, cn.number
  from billing_internal.saas_refunds r left join public.saas_invoices cn on cn.id = r.credit_note_id
 where r.tenant_id = '<tenant_id>' order by r.created_at desc;
```

Refusals: `PAYMENT_NOT_CAPTURED`, `REFUND_EXCEEDS_CAPTURED` (requested and processed refunds count), `REFUND_TOO_OLD` (older than
6 months: Razorpay cannot refund it; pay the owner by bank transfer and record it in the books, then raise a manual credit note with
your accountant). A charge captured after the owner cancelled is refunded automatically (`cancel_race`). A refund made by hand in
the Razorpay Dashboard is imported by the webhook or the next reconcile and raises `billing_refund_attention`; so does a failed
refund (retry it with a new `platform.refund_payment` after checking the payment). After declaring the FY's credit notes in GSTR-1:
`update public.platform_settings set credit_notes_reported_through_fy = '<fy>';` (the `credit_note_reporting_due` alert stops).

## GSTIN slip (UAT codes would debit without a GSTIN) {#gstin-slip}

The `debit_without_gstin` alert names this section: a debit (including a UAT clinic's first debit at `free_until`) is due
within 5 days and `platform_settings.supplier_gstin` is NULL. Follow docs/runbooks/uat-slip.md before the T-3 notices:
comp each affected clinic to the new date, cancel its provider subscription before the first debit (reason `uat_slip`),
and have the owners re-confirm AutoPay at paid launch.

```sql
-- The clinics whose first debit is due within 10 days while no GSTIN is set.
select s.tenant_id, greatest(s.trial_end, coalesce(s.funded_until, s.trial_end)) as first_debit, s.status
  from public.tenant_subscriptions s
 where s.status in ('trialing', 'active') and not s.cancel_at_period_end
   and greatest(s.trial_end, coalesce(s.funded_until, s.trial_end, s.current_period_end)) < now() + interval '10 days';
select platform.set_comp('<tenant_id>', '<new date>', 'uat_slip', p_actor => '<admin_user_id>');
```

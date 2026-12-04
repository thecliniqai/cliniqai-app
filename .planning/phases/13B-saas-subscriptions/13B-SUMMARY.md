# V2-13b SaaS subscriptions: summary (PR 13b-i #43, PR 13b-ii #48)

V2-13b shipped as two PRs:
- PR 13b-i (#43, merge `6c2bd8b6`) covers 13B-01 to 13B-05 and the 13B-08a fix round.
- PR 13b-ii (#48, merge `074b56b2`) covers 13B-06 coupons, 13B-07 credit notes and refunds, and the 13B-08b fix round.

The executor was Claude, as CTO delegate. Gate G4 for each PR: an isolated review (Sonnet), an adversarial review (Opus) and one fix
round. Decisions (E-1 to E-75), the review triage, forward-fix items and CI rounds are in `13B-NOTES.md`. The CI runs are in
`13B-VERIFICATION.md`.

## What shipped in 13b-i (migrations 000180-000186)

- **Provider seam (13B-01), migration 000180:**
  - `BillingProvider` with a Razorpay fetch adapter and an in-process Fake. The Fake is refused in staging and production builds.
  - The Razorpay webhook route checks the event-id header and the HMAC before any data access, records a minimised payload once
    per event id, and enqueues `billing.sync_subscription`.
  - The rule is "event as trigger, API as truth": the job fetches the subscription and applies it through
    `billing_internal.apply_provider_state`. Its SQL twin `provider_next_state` shares one case table with `lib/billing/lifecycle.ts`.
- **Owner signup and checkout (13B-02), migration 000181:**
  - `/signup` with an emailed code. The response is the same for every Auth outcome, and verify attempts are limited per address.
  - D-8 clinic-creation verdicts, the owner ledger (one trial per owner), billing profiles with GSTIN and state validation.
  - Mandate checkout with PWA resume; `begin_checkout` runs through the owner-only `features/subscriptions/system.ts` seam (A5 zone).
  - Owner signup is off until the PO opens it (`public_signup_open`).
- **Lifecycle (13B-03), migration 000182:**
  - A 15-minute tick (T3/T5/T6/T7), a daily reconcile with findings, and owner notices claimed before sending. Notice emails carry
    no links.
  - Lock side effects run on `expired`.
  - Alerts `billing_divergence`, `debit_without_gstin` (critical) and `payment_after_cancel`.
  - `ops.ensure_schedules` knows the four billing schedules.
- **SaaS GST invoices (13B-04), migration 000183:**
  - `saas_payments` and `saas_invoices` per FY series (`CQ/<fy>/<n>`), with a CGST+SGST or IGST split from the billing-profile state.
  - Invoices follow the captured amount; a mismatch raises the `billing_invoice_mismatch` alert.
  - A deterministic PDF (golden SHA-256) that the owner downloads.
- **Owner billing UI (13B-05), migration 000184:**
  - `/settings/plan`: status, invoices, cancel, resume, change method, re-purchase.
  - `/billing/locked` with Renew and invoices.
  - Cancel and every mandate change are owner only, behind recent authentication.
- **Fix round (13B-08a), migration 000185:**
  - Signup completion is recorded server-side, and `create_clinic_with_owner` refuses a second clinic (`has_clinic`).
  - Every superseded provider subscription is queued for cancellation (`subscriptions_to_cancel`, its own job).
  - Payment recording is forward-only, and the 30-minute notice reclaim is in.
- **Retention (deferred until V2-13 merged), migration 000186:** six rules in the V2-13 registry, all seeded dry_run:
  - `webhook_payloads_90d`
  - `incomplete_clinics_7d`
  - `unconfirmed_users_7d`
  - `billing_notices_13m`
  - `billing_findings_13m`
  - `saas_billing_8y` (keep)

## What shipped in 13b-ii (migrations 000192-000194; numbered 000187-000189 before the V2-13c merge)

- **Coupons (13B-06, SUB-COUPON-01/02/03/07), migration 000192:**
  - Campaigns, codes (12 Crockford base32 characters, stored normalised), applicability, per-supply Razorpay offers and redemptions,
    all in `billing_internal` (no tenant access).
  - SQL-first platform RPCs following the §8.1 actor rule.
  - Server-only validation, rate-limited per user, IP and tenant, with uniform refusals.
  - Reserve, apply and release run under row locks; caps count reservations; no stacking.
  - Free cycles, trial extension and UAT defer `start_at`, with a coupon-funded period (`funded_until`, FUND transition) and UAT
    entitlement grants until `free_until`.
  - Percent and amount coupons sit behind `offer_coupons_enabled = false`.
  - Owner UI: the code field, the offer line, "Free until …", the re-confirm task and the forfeiture notices.
- **Credit notes and refunds (13B-07, SUB-COUPON-04/05), migration 000193:**
  - The invoice discount line (taxable = gross − discount; the code is never printed).
  - `platform.refund_payment`: idempotent, with a 6-month guard, and it never changes access.
  - `refund.*` webhooks feed a `billing.sync_refund` job; Dashboard refunds are imported; a charge after the owner's cancel is
    refunded automatically (D-16).
  - Credit notes come from the invoice's own lines, in a CN series per FY, with a PDF for the owner, and alerts for refunds needing
    attention and for GSTR-1 reporting.
  - Reconcile now walks every invoice (FF-13).
- **Fix round (13B-08b), migration 000194:**
  - The checkout reservation race (adversarial High) is closed: linked reservations are never released, `begin_checkout` links the
    exact reservation, and an unbacked deferral raises the `coupon_unbacked` finding.
  - Resume and method-change carry rules.
  - Refunds: duplicate and cross-payment detection, rejected refunds settle as failed, and a cancel_race refusal becomes a finding
    rather than a rollback.
  - D-10 gates for UAT codes and admin apply.
  - The bearer code is stripped from the login `next`.

## Evidence

- 13b-ii: pgTAP 122 files and 13747 tests (FLOOR 13747), with new files coupons, refunds_credit_notes and review_fixes_13b_ii.
  - Vitest: coupon-pricing, coupon-copy, coupon validation and race, credit-note-split, refund-webhooks, and the invoice PDF golden.
  - e2e: coupon-free-cycles, coupon-uat, coupon-limits and refund-credit-note.
  - CI 47278398297: 5 of 5 green, 0 retried.
- 13b-i:

- pgTAP: 115 files, 12685 tests (FLOOR 12685). New files: billing_provider, owner_onboarding, billing_lifecycle, saas_invoices,
  owner_billing, review_fixes_13b_i and billing_retention.
- Vitest: signup flows, GSTIN and anchor, the lifecycle case table (TypeScript and SQL), the lifecycle tick on the database, notices
  without links, the tax split, the invoice PDF golden and invoice numbering.
- e2e: `tests/e2e/onboarding/signup-checkout.spec.ts` and `tests/e2e/billing/owner-billing.spec.ts` on desktop-chrome, Pixel 7 and
  iPhone 15, with axe at 360, 820 and 1280.

## Decisions for the PO (adopted by delegation; details in 13B-NOTES)

- CTO-1: multi-branch billing is deferred to v2.1 (E-4).
- E-27: Auth signup is enabled, and `public_signup_open` gates the owner path (PO action 13B-P6).
- E-51: the billing retention rules run only after a platform admin approves each one in production (PO action 13B-P7).
- E-52: the CI `test` job timeout is 60 minutes.
- 13b-ii: PO actions 13B-P8 to 13B-P12 cover the Razorpay offer checklist, the UAT campaign inputs, the refund checklist, the
  retention description and GSTR-1 marking.

## Forward-fix items

- 13b-ii items, details in 13B-NOTES:
  - FF-16: code entry at re-purchase.
  - FF-17: owner refund list and admin Refund action.
  - FF-18: Razorpay offer DELETE on revoke.
  - FF-19: backfilled invoice period.
  - FF-20: capped vanity codes held by abandoned checkouts.
  - Owners: V2-13c and V2-14.
- Test forward-fixes, all done: FF-21 (scribe tag), FF-22 (`switchUser`), and E-75 (the message_governance date).
- 13b-i items:

FF-1 to FF-15 are listed in 13B-NOTES. FF-13 (reconcile walks every invoice) and FF-14 (an invoice e2e through the webhook) go to
13b-ii. FF-15 (`staleDevice` settles before aging the session) is fixed in this PR.

# V2-13b SaaS subscriptions: summary (PR 13b-i)

PR 13b-i (#43) covers 13B-01 to 13B-05 and the 13B-08a fix round. 13b-ii (13B-06 coupons, 13B-07 credit notes and refunds) is a
separate PR. Executor: Claude as CTO delegate. Gate G4: an isolated review (Sonnet), an adversarial review (Opus) and one fix round
(13B-08a). Decisions (E-1 to E-52), the review triage, forward-fix items and CI rounds are in `13B-NOTES.md`. The merge SHA and CI
run are in `13B-VERIFICATION.md`.

## What shipped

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

## Evidence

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

## Forward-fix items

FF-1 to FF-15 are listed in 13B-NOTES. FF-13 (reconcile walks every invoice) and FF-14 (an invoice e2e through the webhook) go to
13b-ii. FF-15 (`staleDevice` settles before aging the session) is fixed in this PR.

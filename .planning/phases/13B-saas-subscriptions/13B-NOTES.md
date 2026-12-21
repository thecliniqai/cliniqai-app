# V2-13b SaaS subscriptions & billing: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | Branch `v2/phase-13b-saas-subscriptions` off `origin/v2/phase-11-profile-registers-settings` at b25b5df0 (contains feature/v2 385a02f5 and the 13B plan). feature/v2 is merged in (merge, not rebase) each time V2-11 or V2-13 lands. | V2-13b needs V2-11 (owner TOTP, requireRecentAuth); orchestrator instruction. |
| E-2 | (Revised by E-45.) Two PRs as the plan says: 13b-i (13B-01..05) first, then 13b-ii (13B-06..07) branched from its tip; each with one isolated (Sonnet) and one adversarial (Opus) review and one fix round. | The plan's order; 13b-i's gate does not wait for coupons. |
| E-3 | Provisional migration numbers 000190-000197 (map in EXECUTOR-BRIEF.md), renumbered at merge time to sit just above feature/v2's max, plan order kept. | migration-immutability gate accepts only numbers above feature/v2's max; V2-13 takes the block after 000175. |
| E-4 | CTO-1 accepted: multi-branch Recurring Payments mode deferred to v2.1. | Accepted by the PO's delegation (orchestrator brief). |
| E-5 | Plans run one at a time by fresh executor agents on the lane stack (`clinicos13b`, offset 4000); V2-13-dependent parts (retention registry rows, tenant/auth-user deletion, webhook payload nulling) are built last, after V2-13 merges. | One stack, one executor; V2-13 not merged at start. |
| E-6 | 13B-01: `provider_webhook_events` lives in `billing_internal` (RLS on, no policy; service_role SELECT/INSERT/UPDATE, no DELETE), not `public`. | Not exposed through the Data API at all; the service role reaches it only through the billing_internal functions; no tenant_id, so no matrix row. |
| E-7 | 13B-01: the sync job's dedupe key is `billing.sync:<subscription>:<event id>` (SUB §10.1), not the plan's bare `provider_subscription_id`. | `ops.jobs.dedupe_key` is UNIQUE for ever: a per-subscription key would swallow every later event of that subscription after the first job finished. Replays still enqueue nothing (the event-id insert is the first dedupe). |
| E-8 | 13B-01: `billing.sync_subscription` jobs are tenant-less; the clinic comes from the stored `provider_subscription_id` inside `billing_internal.sync_apply`. | `claim_jobs` cancels the jobs of a clinic that is not `full` (R-27, `tenant_not_full`); an `incomplete` clinic is exactly T1's target. |
| E-9 | 13B-01: `refund.*` webhooks are recorded unprocessed (no job); 13B-07 adds `billing.sync_refund` and picks them up. Unknown types: recorded, `last_error = ignored_event_type`. | A job kind with no registered handler would sit pending and trip the jobs backlog alert. |
| E-10 | 13B-01: the two public entries (`billing_webhook_record_system`, `billing_sync_apply_system`) are SECURITY INVOKER with the reminder_scan_system guard (service role, no session); the billing_internal functions that enqueue or write are SECURITY DEFINER. `p_now` of the sync entry is bounded to -1 day..+400 days of `now()`. | The service role already holds billing_internal by grant; INVOKER keeps them out of the public definer catalogue. +400 days lets TEST_NOW travel a year of renewals. |
| E-11 | 13B-01: snapshot freshness = the fetch time plus the paid-charge count (an older fetch, or fewer paid charges than applied, is `stale`). | Razorpay's subscription entity has no `updated_at`; the later fetch is the truer one, and paid_count never goes down. |
| E-12 | 13B-01: once the owner cancelled (`cancel_source = owner`), a provider `active` never renews or revives access; a charge captured after the cancel is reported once (`payment.after_cancel`, transition CHARGE_AFTER_CANCEL) and nothing moves. | Found by the case table's idempotency leg: a redelivered snapshot after the race renewed the period. Re-purchase must store the new subscription and clear the cancel (13B-05, forward-fix). |
| E-13 | 13B-01 env: BILLING_PROVIDER defaults to `fake` outside staging/production and `razorpay` in them; production refuses `fake`; a key id must be `rzp_test_` outside production and must not be in production; the key pair is set together; production with BILLING_PROVIDER=razorpay set explicitly needs keys + webhook secret; TEST_NOW refused in staging/production. | Fail closed without breaking today's staging/production boot before 13B-P1: with no keys `getBillingProvider` throws `billing_not_configured` and the webhook answers 503. |
| E-14 | 13B-01: the Fake's control route works only in development/test/e2e/ci (not staging, stricter than D-2) and only with the billing clock compiled in. | Staging uses Razorpay test mode (13B-P2); an unauthenticated control route has no place on a shared host. |
| E-15 | 13B-01 (D-3): `next.config.ts` inlines `CLINICOS_TEST_CLOCK=off` for builds of any tier outside the local ones; `testClockCompiledIn()` reads it, so the override is dead code in staging/production bundles. The Vitest proof stubs the inlined value; a real `next build` check is a forward-fix for the 13B-05 e2e lane. | Build-time constant per D-3; no build in this plan's test budget. |
| E-16 | 13B-01: the webhook checks the event-id header before the signature (both 400, both before any data access) and is a SESSIONLESS proxy path (no Supabase Auth refresh). | Cheap header checks first; the 50 ms budget. |
| E-17 | 13B-01: `tests/fixtures/razorpay/*.json` are synthetic payloads in Razorpay's documented shapes, not recordings (no test-mode traffic exists yet); 13B-P2 re-checks them against test mode. | No network, no real data. |
| E-18 | 13B-01: the Fake is `lib/billing/fake-provider.ts`, not `fake.ts`. | The 12B-01 ESLint rule (AI fake only from tests) matches any `./fake` import. |
| E-19 | 13B-01: a statement trigger on `tenant_subscriptions` bumps `billing` and `settings` for every writer (provider path, start_trial, platform.extend_trial/set_comp, seeds). `clinic_versions.test.sql` resets its fixture versions after the subscription seed; `today_signals.test.sql` counts 29 statement triggers. | 09E R-18 live convergence for every access change, not only the provider path. |
| E-20 | 13B-01: the case table also specifies the time rules (`tick`: T3 time rule, T5, T6, T7, T9) and T11/T12 in TypeScript (`sql: false` rows); 13B-03's `lifecycle_tick` runs the same rows as its SQL twin. | D-6: one spec; the tick is 13B-03's migration. |
| E-21 | 13B-02: `save_billing_profile` takes `p_expected_version` (ROW_CHANGED) but no `client_request_id`: `private.command_claim` refuses clinics that are not full, and an upsert by value is idempotent. | The profile is written while the clinic is incomplete or locked. |
| E-22 | 13B-02: the checkout status poll is the server action `refreshCheckoutAction` (owner/admin, every 3 s for 2 min), not a new `/api/billing/status` route; the page's load path calls it too. | One less route surface; same provider-truth path. |
| E-23 | 13B-02: owner checkout actions reach provider truth through `features/subscriptions/system.ts`, imported only by `features/subscriptions/commands.ts`: proposed ADR-0005 A5 (eslint zone, the A3/A4 pattern), reason `billing.owner_checkout`. | Plan D-4; the ADR-0005 boundary allows a domain system module only from listed callers. |
| E-24 | 13B-02: the per-address verify limiter (5 per 15 min) is a new `signup.verify` policy of the V2-12A limiter with an `ip`-scope key = HMAC of the normalised address, behind the public action `signupVerifyGateAction` (guard kind publicToken). It is advisory (verifyOtp is a browser call to GoTrue, R-5 keeps GoTrue's per-IP limits on the user's address); 8-digit codes and 10-minute expiry remain the primary control. | GoTrue has no per-account verify limit locally; the plan asks for one without moving verifyOtp server-side. |
| E-25 | 13B-02: signup answers the same code step for every Auth outcome except invalid input, CAPTCHA and the rate limit (incl. `user_already_exists`, which the CLI GoTrue returns and hosted obfuscates, and a Send Email hook failure). The "account exists" email (A00-3) is not sent. | Enumeration resistance first; FF-7. |
| E-26 | 13B-02: D-8 refuses a clinic for: unverified email (EMAIL_UNVERIFIED), an owner holding an incomplete clinic, an owner whose ledger shows a used trial or first charge, and any user who held a membership before (removed or past owner; AUTH §3.3 neutral page). A platform grant (`platform.grant_owner_new_clinic`, trial or charge) allows one clinic and is consumed. | AUTH §3.3 routing table; SUB §4 one trial per owner, admin override. |
| E-27 | 13B-02: `enable_signup = true` in config.toml and the auth policy for local, staging and production (PO action 13B-P6 flips the hosted switch); code-less checkout still waits for D-10 (`public_signup_open` + supplier GSTIN). | Plan Done line; D-10 keeps debits closed without a GSTIN. |
| E-28 | 13B-02: the Fake checkout modal approves through the dev control route (`checkout_authorize`, answers Razorpay's handler fields signed with the Fake's secret); the e2e server sets `BILLING_PROVIDER=fake` and `LOCAL_RAZORPAY_WEBHOOK_SECRET` (FF-6 closed). | D-19 same-shaped modal; no network. |
| E-29 | 13B-02: the ₹749 extra-branch price is seeded as plan `extra_branch` (addon, hidden, not purchasable); the branch question is stored on `billing_profiles.plans_branches`. | D-11, CTO-1. |
| E-30 | 13B-02/03: `ops.ensure_schedules` is replaced in 000192 from its 000165 body plus the four billing schedules (the ensure-schedules spec requires it). V2-13 replaces it too: at the merge the 13b body is rebuilt from V2-13's latest definition. | Every CREATE OR REPLACE starts from the latest body; CI checks the schedule list. |
| E-31 | 13B-03: `lifecycle_tick` applies T3/T5/T6/T7 only; its pure twin `tick_next_state` also computes T9 so every tick row of the case table runs against SQL, but the archive itself stays 13C-04. | Plan: T9 is 13C-04; one spec for both implementations (D-6). |
| E-32 | 13B-03: the locking side effects run in a row trigger on `tenant_subscriptions` entering `expired` (whichever writer: tick or provider apply), so `apply_provider_state` is not replaced (FF-2 closed). API keys and outbound webhooks get no stored flag: the API answers CLINIC_LOCKED and `claim_jobs` skips jobs of a clinic that is not full (R-27), so both resume on T8 by themselves. Cancelled queue rows carry `governance:CLINIC_LOCKED` like the claim-time refusal. | No second path to keep in sync; no re-enable bug possible. |
| E-33 | 13B-03: notices are claim-before-send rows in `billing_internal.billing_notices` (one per clinic, notice, IST day), released on a failed send; WhatsApp stays off (D-12). The "at transition" notices of SUB §6.3 (trial started, payment failed, lock) are not sent in v2.0 beyond the in-app state; the plan's step 2 list (before-notices) is built. | Plan step 2 scope; FF-10. |
| E-34 | 13B-03: alert rules `billing_divergence` (warn), `debit_without_gstin` (critical; any debit due within 5 days while `supplier_gstin` is NULL, comp beyond the window excluded), `payment_after_cancel` (warn, D-16) read tables directly (the 04-04 alert pattern); reconcile records `divergence` findings. | Alerts fire from data even if a job stops. |
| E-35 | 13B-03: the lifecycle e2e (signup → day-15 charge → renewal → cancel → lock) moves to 13B-05 with the cancel UI; 13B-03's lifecycle acceptance is proven as time-travel pgTAP (`billing_lifecycle.test.sql`) and the TS/SQL tick parity. | The cancel action is 13B-05; the DB access rule cannot be time-travelled from the browser. |
| E-36 | 13B-04: `pdf_sha256` is the SHA-256 of the canonical invoice content (number, date, parties, figures) computed at issue in SQL; the PDF render of a fixed invoice is pinned by a golden hash in `invoice-pdf-golden.spec.ts`. | D-13 renders on demand in Node; the row cannot hash a file it never stores. |
| E-37 | 13B-04: credit-note numbers use `CQ/CN/<fy>/<6 digits>` (series CN, 13B-07); invoices `CQ/<fy>/<6 digits>`. The ₹5 mandate token is reported `refunded` by the provider, so only `captured` payments are invoiced. | Plan format; the token is never a charge. |
| E-38 | 13B-04: a capture that differs from the expected amount: the invoice follows the money (the taxable value whose half-up tax makes the total exact, else the paisa absorbed) and an `invoice_mismatch` finding fires `billing_invoice_mismatch`. | SUB §14.5 step 5. |
| E-39 | 13B-04: the payment writer is a separate `billing_record_payment_system` called by the sync job after `apply_provider_state` (FF-3 closed); the invoice email ("download in the app", no attachment, no link) is best effort with an idempotency key. | Keeps apply_provider_state unchanged; an invoice exists even if the email fails. |
| E-40 | 13B-04: test teardown deletes a run's `saas_invoices`/`saas_payments` as postgres before its tenants (they are RESTRICT survivors in production, SUB §6.6). | Tests own their data; production never deletes them. |
| E-41 | 13B-05: plan 13B-05 said "no migration"; the owner cancel and the subscription replacement (resume, change method, re-purchase) need definer commands: `000194_owner_billing_commands.sql`. The review fix round moves to 000197 (08a and 08b folded, E-2); coupons 000195, refunds 000196. | A cancel must be version-checked and atomic with its event; the mapping swap must clear the owner's cancel (FF-4). |
| E-42 | 13B-05: the billing page stays at `/settings/plan` (nav "Plan & billing", existing specs); notices point to `/settings/plan`. | No churn in tested routes (the D-7 rule). |
| E-43 | 13B-05: one replacement primitive serves resume, change method and re-purchase: a new provider subscription stored as pending before checkout, completed only from a provider snapshot of it (signature first), the old subscription cancelled after (change method in a paid period: at cycle end). Re-purchase applies the snapshot through provider_next_state (T8 when the first charge is in it). The Fake's checkout charges an immediate-start subscription at authorisation, as Razorpay does. | Razorpay subscriptions cannot be restarted or re-mandated (SUB §5.3, §8.2). |
| E-44 | 13B-05: cancel and every mandate change are owner only, behind recent authentication (`billing.subscription.cancel`, `billing.mandate.change` on the sensitive and recent-auth lists; refusal `{ code: "recent_auth_required" }`); the page shows the refusal text, the re-auth dialog wiring is FF-11. Banners (trial days left, past due, cancelling) are FF-12; the billing page's status line carries the same facts. | Acceptance-critical parts first (deadline). |
| E-45 | 13b-i (13B-01..05) is reviewed and opened as its own PR; 13b-ii (coupons, credit notes, refunds) follows on `v2/phase-13b-ii-coupons` from the 13b-i tip (plan structure; "if late, 13b-ii is merged after 13C-01..02"). Migration numbers: review fixes for 13b-i take 000195; 13b-ii renumbers from the next free number. | Keeps the 13b-i gate small and reviewable; both PRs wait for V2-11/V2-13 to merge anyway. |
| E-46 | 13B-08a: the review fixes are one new migration `000195_review_fixes_13b_i.sql` (CREATE OR REPLACE from the 000190-000194 bodies), not edits of 000190-000194, so the fix round is reviewable on its own. | Plan 13B-08a; a separate record of what the reviews changed. |
| E-47 | 13B-08a (adv M-3): signup-created accounts (auth.users.confirmation_sent_at set) need a server-side `signup_completions` row, written only by `public.mark_signup_completed()` on a fresh emailed-code session (amr otp <= 10 min), before `create_clinic_with_owner`; admin-created and invited accounts are unaffected. The page lets the owner retry the server step with another password without a new code. | Moves the pre-account hijack guard from "the browser finished" to the database. |
| E-48 | 13B-08a (adv M-4, iso #3): every superseded or replaced provider subscription, and the owner's cancel, is queued in `billing_internal.subscriptions_to_cancel` in the command's transaction; the action cancels at once and marks it done, billing.housekeeping retries the rest (up to 50 attempts). | No live mandate is ever forgotten after a transient provider error. |
| E-49 | 13B-08a: accepted Lows: iso #12 (the trial anchor follows checkout creation; a checkout opened late in the IST day and paid after midnight gives a trial one day shorter; created subscriptions expire after 60 min anyway), adv L-5 (the per-address verify limiter can be spent by others: advisory by E-24, the 8-digit code is the control), iso #13 copy ("₹1,499" literal in labels: the price is PO-fixed, PO-20). | Small, documented; no security impact. |
| E-50 | Merge of feature/v2 after V2-11 (#27, 2e630e1c) and V2-13 (#42, f547b551): migrations renumbered 000190-000195 -> 000180-000185 (plan order kept; feature/v2's max was 000179); `ops.ensure_schedules` rebuilt from V2-13's 000179 body plus the four billing schedules (E-30); registries regenerated; the PO-approved `.gitleaksignore` line kept once. | Migration-immutability gate; every CREATE OR REPLACE starts from the latest body. |
| E-51 | The V2-13-dependent items are `000186_billing_retention.sql`: six rules in the V2-13 retention registry (seeded dry_run like all rules; a platform admin approves each after a dry run): `webhook_payloads_90d` (T-13B-11), `incomplete_clinics_7d`, `unconfirmed_users_7d` (SUB §5.1, AUTH §3.1), `billing_notices_13m`, `billing_findings_13m`, `saas_billing_8y` (keep, counts only: SUB §6.6 survivors). | The 7-day purges run through the retention executor (V2-13 audit exceptions, approval) instead of an ad-hoc job. |
| E-52 | CTO decision (coordinator, 2026-12-01): CI `test` job timeout 45 -> 60 minutes (runs took 30-45 min; one green run was cancelled at the limit). Own commit. | Prevents a green run being cancelled by the limit; no test change. |
| E-53 | 13b-ii: the coupon tables and `saas_refunds` live in `billing_internal` (no Data API exposure, matrix rows `rpc_only`). Owners read their coupon through `my_billing_overview().coupon` (name, kind, dates, cycles, re-confirm flag; never the code or an id) and their refunds as the credit-note rows of `saas_invoices` (RLS as before), not through a `saas_refunds` view. | SUB §14.3 asks for no tenant access to campaigns/codes and an owner view without the code; one caller-bound read instead of new exposed tables (the E-6 pattern). |
| E-54 | 13B-06: no `citext` extension: codes are stored normalised (upper case, no spaces or hyphens; CHECK `^[0-9A-Z]{4,32}$`) and UNIQUE; every lookup normalises first. | Same behaviour as §14.3's citext (`uat-ab12` = `UATAB12`), no new extension. |
| E-55 | 13b-ii migrations: `000187_coupons.sql` (13B-06), `000188_refunds_credit_notes.sql` (13B-07); 000189 left for the 13B-08b fix round. | Coordinator numbering (plan numbers stale). |
| E-56 | 13B-06: a free-cycles or UAT coupon stores the deferred first debit as `tenant_subscriptions.funded_until`; T1 keeps the natural trial anchor when the provider start_at is that debit; access while trialing runs to `funded_until + buffer` (the charge is scheduled there); the tick's new `FUND` transition moves trialing (or active, after a re-confirm) to an active, `funded_by = coupon` period ending at funded_until; RESCHEDULE never moves the trial to funded_until; a paid period clears `funded_by`; a missed first debit after a funded period gets the first-charge grace. Both twins (`provider_next_state`/`tick_next_state` and `lib/billing/lifecycle.ts`) and 8 new case rows. | SUB §14.4 "State and entitlements during a coupon-funded period"; D-6 one spec, two implementations. |
| E-57 | 13B-06: a live redemption is forfeited when the clinic EXPIRES (row trigger), not at the cancel: a resume before the end clears the cancel and carries the coupon; the cancel screen states the forfeiture. | Satisfies both §14.6 rows (cancel forfeits; resume in trial carries the same redemption). |
| E-58 | 13B-06: `coupon_redemptions.tenant_id` cascades; an invoiced redemption is kept by `saas_invoices.coupon_redemption_id` (RESTRICT) with its invoice; `saas_billing_8y` (keep, counts only) now also counts refunds and invoiced redemptions (000188), so the rule count stays 26. | §14.6 "redemptions referenced by invoices survive purge … others are deleted with the tenant"; brief: never delete them. |
| E-59 | 13B-06: the code limiter is `coupon.user` and `coupon.ip` (5 per 15 min, `enforce`) plus an `internal` `coupon.tenant` (20 per day) spent inside `billing_internal.coupon_preview`: the tenant scope of `rate_limit_hit` needs a `full` clinic and the onboarding clinic is `incomplete`. Start trial with a code spends the same budgets; a limited call answers the uniform message. | §14.5 step 2 limits; no oracle through Start or the limiter. |
| E-60 | 13B-06: deferral coupons (free cycles, trial extension, UAT) need a trial-eligible `incomplete` clinic at checkout (a repeat owner's immediate start has no trial to defer from); the code field is on onboarding step 2; re-purchase code entry is FF-16. | At re-purchase only percent/amount would apply (switched off until 13B-P8) and first-subscription-only codes are not eligible (§14.6). |
| E-61 | 13B-06: an admin-applied code after the mandate is a `reserved` redemption with `reconfirm = true`; the owner's "Re-confirm AutoPay" uses the 13B-05 replacement primitive with the new mode `reconfirm` (pending_mode CHECK widened); its start and offer come from `billing_internal.replacement_terms`; the old subscription is cancelled at once in a trial and at cycle end in a paid period. Resume and method change take their start/offer from the same function (§14.6 carry rules: resume carries the offer and the deferred debit, a method change carries free time and a `forever` offer; a once/repeating discount is forfeited with a warning). | §14.5 step 6, §8.2; no coupon arithmetic in TypeScript. |
| E-62 | 13B-06: `issue_invoice` writes the discount line of an applied percent/amount coupon (label = coupon name + "n of N", never the code) and counts the cycle only when the capture equals the discounted total; a mismatch invoices the capture (finding + `billing_invoice_mismatch`) and does not use a cycle; a free-time coupon ends at the first charge. | §14.5 step 5, §14.10 item 3; "a cycle counts as used only when charged". |
| E-63 | 13B-06: `platform.create_coupon(p_spec jsonb, p_actor)`: one signature for the five kinds; percent/amount are created `paused` and enabled by `set_coupon_status` once both supply-type offers are registered for every live price. | Fewer positional parameters for a SQL-first runbook; §14.4 enable rule. |
| E-64 | 13B-06: `Referrer-Policy: no-referrer` on `/onboarding/:path*` (next.config headers); the `?code=` is read after the first paint, then stripped with `history.replaceState`; request logging already records route patterns only (proxy.ts), never query strings. | §14.5 step 1 bearer-code handling. |
| E-65 | 13B-07: refund idempotency on our side: the `billing.refund` job first fetches the payment's refunds and settles one carrying our receipt (the idempotency key) before it ever calls refund, and sends the key as the `receipt`. | A lost provider answer or a crash after the call never refunds twice, whatever the provider does with receipts. |
| E-66 | 13B-07: a refund made outside the app is imported as reason `other`, channel `provider`, key `imp_<provider id>`, with a `refund_imported` finding (`billing_refund_attention` alert, which also fires on `refund_failed`). | §14.7 reconciliation; the §14.3 reason list unchanged. |
| E-67 | 13B-07: GSTR-1 reporting stays manual (§14.7); `platform_settings.credit_notes_reported_through_fy` records the last declared FY and the `credit_note_reporting_due` alert warns from 30 days before 30 November after each later FY. Credit notes carry gross = taxable, discount 0. | No extra table for a once-a-year manual step. |
| E-68 | FF-14 is proven by Vitest DB specs with the real webhook route, runner and handlers and the in-process Fake (`tests/billing/refund-webhooks-db.spec.ts`), not a browser e2e: `/api/jobs/run` claims every due job of the lane and would race `tests/e2e/jobs/run-route.spec.ts`. The browser e2e specs drive the jobs' SQL (tick, record, settle) at the billing instant. | Same code path, no cross-spec interference. |
| E-69 | 13B-06: the D-10 UAT path with sign-up closed is proven in `coupons.test.sql` (signup_closed for other kinds, uat accepted); the browser specs keep `public_signup_open` on (the parallel billing specs rely on it). The onboarding page shows the code field in the closed state. | No shared-setting toggles in parallel e2e. |
| E-70 | 13B-08b: the review fixes are one migration `000189_review_fixes_13b_ii.sql` (CREATE OR REPLACE from the 000187/000188/000181 bodies). `begin_checkout` gains a 6-argument form taking the reservation id; the 5-argument form stays (links none) so existing callers keep resolving; `billing_begin_checkout_system` likewise. | Plan 13B-08b; no signature removed from a released migration. |
| E-71 | 13B-08b: the refund entry's writes (`attempt`, `fail`, `verify_payment`) run in new definer functions: the service role only reads `saas_refunds`, so 000188's `attempt` update was refused and ignored by the job (found while adding `fail`). | Found during the fix round; same pattern as every other billing write. |
| E-72 | 13B-08b (ADV-4): no Razorpay refund idempotency header is sent: I could not confirm one in the documented Refunds API without network access; our receipt lookup before every refund (E-65) is the control, and 13B-P10 checks the receipt behaviour in test mode. | Brief: only a documented header. |
| E-73 | 13B-08b: a reservation still linked to an expired-but-not-yet-housekept checkout blocks a different code at Start (`invalid`) until billing.housekeeping releases it (hourly); the same code re-uses it. | Only checkout_expired may release a linked reservation (ADV-1). |
| E-74 | 13B-08b record-only: ISO-12 (the per-user and per-address code budget is shared by preview and Start): accepted as E-59. ADV-12 (`already_used` tells the owner the coupon exists): accepted, SUB §14.5 step 2 requires that message to that owner only. | Spec-mandated behaviour. |
| E-75 | Merge of feature/v2 after V2-13c (#46, 8c0546c0) and #50 into 13b-ii: migrations renumbered 000187-000189 -> 000192-000194 (feature/v2's max was 000191); no function is defined by both 13c and 13b-ii, so no body rebuild was needed; registries regenerated; pgTAP FLOOR 13747 (122 database files). Forward-fix in the same merge: message_governance.test.sql enqueued at a fixed past night (2026-12-01) and failed on every branch from 2 Dec; the night is now current_date + 30. | Migration-immutability gate; CI red on feature/v2 from the date bomb. |

## Forward-fix items

| # | From | Item | Owner |
|---|---|---|---|
| FF-1 | 13B-01 | Start trial must store `provider_subscription_id` and `plan_price_id` on the clinic BEFORE checkout opens: `sync_apply` resolves the clinic only from the stored mapping (an unknown subscription is recorded `subscription_unknown`, nothing moves). | 13B-02 |
| FF-2 | 13B-01 | `lifecycle_tick` is the SQL twin of the `sql: false` rows of `tests/billing/next-state-cases.ts` (run them against it). The locking side effects at `expired` (share tokens, API keys, outbound webhooks, queued messages) must also run on the provider path: CREATE OR REPLACE `billing_internal.apply_provider_state` from 000190 when T5/T6/T7 land there. The D-16 alert: a rule over `subscription_events.type = 'payment.after_cancel'`. | 13B-03 |
| FF-3 | 13B-01 | The sync handler records the payment (saas_payments writer). | 13B-04 |
| FF-4 | 13B-01 | Re-purchase stores the NEW subscription id and clears `cancel_source`/`canceled_at`/`cancel_at_period_end` in the same command (E-12: after an owner cancel an `active` snapshot never revives access). A real production-build check that `TEST_NOW` is compiled out (E-15) in the e2e/build lane. | 13B-05 |
| FF-5 | 13B-01 | `billing.sync_refund` handler and a backfill of unprocessed `refund.*` rows of `billing_internal.provider_webhook_events` (E-9). | 13B-07 |
| FF-6 | 13B-01 | The e2e app server's allow-listed env (`tests/e2e/support/app-env.ts`) needs a locally generated `RAZORPAY_WEBHOOK_SECRET` once an e2e posts webhooks (BILLING_PROVIDER defaults to `fake` in e2e). | 13B-02/03 |
| FF-7 | 13B-02 | A00-3 "account exists" email to a confirmed address that signs up again (needs the Send Email hook path or a server-side notice; hosted only). | V2-14 |
| FF-8 | 13B-02 | `auth.signup_verified` / `clinic.created` auth events (AUTH §3.1 diagram): `log_auth_event` has a closed event list; add both with the auth-events catalogue. | V2-14 |
| FF-9 | 13B-02 | Lane-only: `tests/integration/auth/password-auth.spec.ts` and `auth-config-applied.spec.ts` hard-code Mailpit at 54324, so their mail legs fail on an offset lane (CI is offset 0). | test infra |
| FF-10 | 13B-03 | SUB §6.3 "at transition" owner notices (trial started, payment failed, access paused, welcome back) by email. | V2-14 |
| FF-11 | 13B-05 | Open the re-auth dialog (components/auth/reauth-dialog) on a `recent_auth_required` answer of the billing actions, then retry. | V2-14 |
| FF-12 | 13B-05 | App-wide subscription banners (trial days left, past due "update method", cancelling, AI preview ends with the trial). | V2-14 |
| FF-13 | 13B-08a | adv L-4: reconcile walks every invoice of a subscription (today the newest payment per sync; a charge missed across two cycles needs the next sync). | done in 13b-ii (reconcile records every paid invoice, up to 24; refund-webhooks-db spec) |
| FF-14 | 13B-08a | iso #14: e2e asserting the invoice row after a Fake charge through the webhook and the job runner, and a reconcile-only invoice spec. | done in 13b-ii as DB specs through the real route/runner (E-68) |
| FF-16 | 13B-06 | Code entry at re-purchase (an immediate-start subscription): deferral coupons there need a funded period without a trial (T8 into a coupon-funded period); percent/amount codes need 13B-P8 first. | V2-14 |
| FF-17 | 13B-07 | An owner-facing refund list (status, speed) beside the credit notes; the admin Refund action on payment rows (SUB-COUPON-06). | V2-13c |
| FF-18 | 13B-06 | Revoking a percent/amount redemption does not call Razorpay's offer DELETE on the subscription (runbook: remove it in the Dashboard; the mismatch alert catches a discounted capture). Automate with the admin UI. | V2-13c |
| FF-19 | 13B-08b ISO-9 | An invoice issued by reconcile for an older missed charge takes the clinic's CURRENT period, not that charge's billing period (provider invoice billing_start/end are not in the snapshot). | V2-14 |
| FF-20 | 13B-08b ADV-6 | A capped vanity code can be held by abandoned checkout reservations for up to 60 minutes each (reservations count against the cap); consider a shorter hold or a per-owner reservation limit with the admin coupon screens. | V2-13c |
| FF-15 | CI 46584058891 | Two Pixel 7 retries (scribe opt-out/in: page.goto ERR_ABORTED; developer-secrets webhook: re-auth never settled), both on `staleDevice`. Root cause: sign-in ends router.replace + router.refresh, so /today was still live when the session was aged and its client raced the spec's next navigation. Fixed in tests/e2e/support/reauth.ts (settle, park on about:blank, then age); lane: 3 specs x3 repeats on Pixel 7, 53 passed, --retries=0. feature/v2 run 46579330352 also retried a scribe test (iPhone 15 @golden, toEqual): a different symptom, left with V2-12 owners. | done in PR #43 |
| FF-21 | CI 46579330352, 46613667028 | scribe @golden retried (feature/v2 and #47): the gateway pseudonymises the patient's name tokens, and a random hex tag such as `0e2bdd` gave the token `bdd`, whose transliteration pattern matches the shorthand's `BD`; the stub never saw `BD` and the advice came back unexpanded (reproduced with pseudonymise() over random tags). The spec's tag is now digits only. | done in PR #48 |
| FF-22 | CI 46630747082 | journey-07 retried on iPhone 15: `signInAs` cleared the cookies while the doctor's consultation page was live, and the page's own session check navigated to /login?next=… over the spec's goto. New `switchUser` (password-journeys.ts) leaves the app first, then clears and signs in; used by journey-07, own-doctor, email-change, today-live and team. Lane: the 7 affected specs on desktop, Pixel 7 and iPhone 15, 60 passed, --retries=0. | done in PR #48 |

## Deferred to V2-13 merge (all built in 000186 after the merge, E-51)

- 13B-01: classify `billing_internal.provider_webhook_events` in the V2-13 retention registry and null its `payload` after 90 days in the retention sweep (T-13B-11; SUB §10.2 `platform.retention_sweep`). Everything else of 13B-01 is built.

- 13B-02: classify `billing_profiles` and `billing_internal.billing_owner_ledger` in the retention registry; delete `incomplete` clinics after 7 days and purge unconfirmed auth users after 7 days (SUB §5.1, AUTH §3.1) through the purge machinery; add `billing-housekeeping` to `ops.ensure_schedules` (E-30).
- 13B-03/04: retention registry rows for `billing_internal.billing_notices`, `reconcile_findings` and the survivors `saas_payments`, `saas_invoices` (statutory, SUB §6.6); `ops.ensure_schedules` learns `billing-tick`, `billing-reconcile`, `billing-notify`.
## 13B-01 Provider seam, Fake, Razorpay adapter, webhook ingress and the sync job (tracer)

Migration `000190_billing_provider.sql` (provisional; plan text 000180).

**Tracer first** (`tests/billing/billing-sync-tracer-db.spec.ts`): a Fake `subscription.authenticated` event signed with a
run-local secret → `POST /api/webhooks/razorpay` (HMAC over the raw body) → one `billing_internal.provider_webhook_events` row
and one tenant-less `billing.sync_subscription` job → the real runner + handler fetch the Fake → `apply_provider_state` moves the
seeded `incomplete` clinic to `trialing` (trial_end = the provider start_at, access + 24 h), event row processed, one
`subscription_events` row (`trial.started`, actor `provider`, the event id), version 1 → 2, billing/settings versions raised,
`tenant_access_level` = `full`. Then replay (nothing twice), a validly signed body claiming a charge the provider has not made
(nothing moves: API as truth) and a forged event (400, no row, no job).

**Changes**
- SQL (000190): `tenant_subscriptions` + `provider_status`, `provider_paid_count`, `provider_synced_at`;
  `billing_internal.provider_webhook_events`; `billing_internal.provider_next_state` (SQL twin of `nextState`, T1-T8 + CANCEL,
  RENEW, RESCHEDULE, CHARGE_AFTER_CANCEL, §6.2 access table), `snapshot_assert`, `webhook_event_finish`, `apply_provider_state`
  (lock, mapping + notes cross-check, freshness, version + 1, event row), `record_webhook_event` (new/duplicate, one job),
  `sync_apply`; service-role entries `public.billing_webhook_record_system`, `public.billing_sync_apply_system`; statement trigger
  `private.cv_tenant_subscriptions_update` (billing + settings).
- TS: `lib/billing/{provider,razorpay,fake-provider,clock,lifecycle,snapshot,webhook,index}.ts`;
  `app/api/webhooks/razorpay/route.ts`; `app/api/dev/billing-fake/route.ts`; `lib/jobs/internal/handlers/billing-sync.ts` +
  registry; `lib/env.ts` (BILLING_PROVIDER, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, TEST_NOW) +
  `.env.example`; `lib/env-server.ts` `testClockCompiledIn`; `next.config.ts` `CLINICOS_TEST_CLOCK`; `proxy.ts` sessionless
  webhook path; `lib/supabase/system.ts` reason `webhook.razorpay_inbound`; `lib/db/errors.ts` (SNAPSHOT_INVALID,
  PROVIDER_SUBSCRIPTION_MISMATCH, WEBHOOK_EVENT_INVALID).
- `BillingProvider`: create/cancel/fetch subscription, fetchInvoices, fetchPayment, refund, fetchRefunds, fetchCustomer,
  verifyWebhook, verifyCheckoutSignature; offers via `offerId` (13B-06); `createRecurringMandate` reserved as an optional member
  for v2.1 (CTO-1).
- Registries: `EXPECTED_MIGRATION` 000190; schema snapshot (+48 lines; `--check` PASS); `npm run db:types`; pgTAP FLOOR
  11336 → 11377 + REQUIRED_FILES `billing_provider.test.sql`; Vitest REQUIRED_FILES (6 new specs); guard manifest kinds
  `razorpay-webhook`, `dev-only` with legs in `tests/security/guard/engine.ts`; `lib/observability/server-routes.ts` regenerated;
  definer_functions (one classified trigger), clinic_versions (fixture reset), today_signals (29 statement triggers).

**Deviations**: E-6..E-20 above (notably E-7 dedupe key, E-8 tenant-less job, E-9 refund events recorded only, E-12 charge after
cancel fixed by the case table). No e2e in this plan (no UI).

**Commands and counts (tool output)**
- `npx supabase db reset --local`: `Applying migration 000190_billing_provider.sql...` / `Finished supabase db reset`.
- `npx supabase test db supabase/tests/database/billing_provider.test.sql`: `Files=1, Tests=41` `Result: PASS`.
- Full pgTAP (`npx supabase test db`): `Files=105, Tests=11378` with `today_signals.test.sql` test 7 failing (fixed: 28 → 29
  statement triggers, re-run `Result: PASS`) and `supabase/tests/restore_drill_checks.sql` failing (needs psql variables from
  ops/restore-drill/run.sh; not a database/ file, pre-existing). clinic_versions re-run `Result: PASS`; definer_functions,
  billing_grants, authz_completeness, fk_indexes, grants, billing_access, billing_invariants, platform_rpcs,
  subscription_invariant, access_lock_rls, doctor_directory_versions, billing_entitlements, billing_rpc_only: `Result: PASS`.
- Vitest new specs: lifecycle-next-state + -db `Tests 75 passed (75)`; razorpay-adapter `16 passed`; tracer `5 passed`;
  webhook-route-db `14 passed`; fake-provider + env-schema `316 passed (316)`; guard-routes `59 passed (59)`.
- Vitest affected sweep (tests/billing, config, security, api, auth/public-paths, jobs, subscriptions, live, observability, ci):
  `Test Files 4 failed | 156 passed (160)`, `Tests 4 failed | 4065 passed (4069)`. server-routes: mine (route patterns file
  regenerated, re-run green). alert-drill-db (`count` 3 vs 2) and scheduler-migration-db (schedules unpaused) pass when re-run
  alone (`2 passed`): order/data-dependent on the long-lived lane stack, not 000190 (no schedule or alert change here).
  diagnostics-script hard-codes db port 54322 (lane port 58322): lane-specific, pre-existing.
- Final `vitest run tests/billing tests/observability/server-routes.spec.ts --retry=0`: `Test Files 24 passed (24)`,
  `Tests 385 passed (385)`. One earlier run of this set failed `fake-provider.spec.ts` (refund on the wrong invoice): root
  cause, the Fake ordered same-second invoices by their random id, so the ₹5 token invoice could sort as the newest. Fixed in
  the Fake (newest first, same-second ties by reverse insertion order); 5 consecutive runs `8 passed (8)`.
- Webhook latency (handler, 12 calls on the lane stack): `65.2,13.6,10.1,11.9,10.0,9.6,9.6,9.8,9.5,9.6,9.4,8.1` ms (first call
  includes module warm-up; steady state ~10 ms, under the 50 ms target).
- `npm run typecheck`: clean. `npx eslint .`: 0 errors on the new files (the repo's pre-existing warnings unchanged).
  `npm run inventory`: `35 route modules, 46 methods; 0 flagged`. `npm run ci:ui-policy`: `PASS`.
  `node scripts/ci/env-example.mjs --check`: `.env.example matches lib/env.ts`.

**Fails-without (High: forged webhook, T-13B-01)**: local-only edit of the route making the signature check `false && …`, then
`vitest run tests/billing/billing-sync-tracer-db.spec.ts -t forged` →
`AssertionError: expected { status: 200, …(2) } to match object { status: 400, …(1) }` (the forged event was accepted, recorded
and enqueued a sync job; since the Fake had authenticated that subscription, the next sync would have moved the clinic). Route
restored from the scratch copy (the check is back; grep for `false &&` = 0) and the spec re-run green.

**Security-sensitive files touched**: `supabase/migrations/000190_billing_provider.sql`, `app/api/webhooks/razorpay/route.ts`,
`app/api/dev/billing-fake/route.ts`, `lib/billing/**`, `lib/jobs/internal/handlers/billing-sync.ts`, `lib/env.ts`,
`lib/env-server.ts`, `next.config.ts`, `proxy.ts`, `lib/supabase/system.ts`.

**Deferred to V2-13 merge**: retention classification and 90-day payload nulling of `provider_webhook_events` (above).
**PO actions**: none new; 13B-P1 now names the env keys `RAZORPAY_KEY_ID` (rzp_test_ on staging), `RAZORPAY_KEY_SECRET`,
`RAZORPAY_WEBHOOK_SECRET` (≥ 16 characters) and `BILLING_PROVIDER=razorpay`.


## 13B-02 Owner signup, onboarding and mandate checkout (AUTH-07, PWA resume)

Built by the orchestrator in its own turn (the 13B-01 executor's background runs had blocked the lane; E-5 adjusted: later plans are
built inline to avoid forced hand-backs).

- Migration `000191_owner_onboarding.sql` (provisional): `platform_settings.public_signup_open`; `billing_internal.gstin_valid` and
  `gst_state_code_valid`; `public.billing_profiles` (owner/admin SELECT via `authz.billing_tenant_ids`, writes only via
  `public.save_billing_profile`); `billing_internal.billing_owner_ledger` + row trigger + backfill; `tenant_subscriptions.trial_eligible`,
  `checkout_started_at`; `create_clinic_with_owner` (same signature, D-8 refusals, grant consumption); `my_clinic_creation_eligibility`;
  `platform.grant_owner_new_clinic`; `billing_internal.begin_checkout` + `public.billing_begin_checkout_system`; `my_billing_overview`;
  housekeeping (`stale_checkouts`, `checkout_expired`, `public.billing_housekeeping_system`, `ops.enqueue_billing_housekeeping`, pg_cron
  `billing-housekeeping` hourly); `extra_branch` price; `private.rate_limit_policies` from 000175 + `signup.verify`.
- App: `/signup` (`features/auth/signup-flows.ts`, `features/auth/signup.ts`, actions `completeSignupAction`, `signupVerifyGateAction`);
  login link "New clinic? Create an account"; `/clinic/new` neutral page (AUTH §3.3) and refusal texts; `/onboarding/billing` rebuilt
  (profile form, trial copy "₹5 is verified and refunded… ₹1,499 + GST (₹1,768.82)", checkout modal Razorpay/Fake, "Confirming your
  AutoPay…" poll, server fetch on every load); `features/subscriptions/{commands,system,queries,schemas}.ts`; `lib/billing/{anchor,gstin,sync}.ts`
  (the sync job now shares `fetchProviderSnapshot`); job `billing.housekeeping`; dev route action `checkout_authorize`.
- Registries: EXPECTED_MIGRATION 000191; schema snapshot `--check` PASS; `npm run db:types`; pgTAP FLOOR 11377 → 11513 (+ owner_onboarding
  40, + authz_matrix 96) and REQUIRED_FILES; authz matrix row `billing_profiles` (`npm run authz:gen`, lock rule includes it for owner/admin);
  definer catalogue (5 functions); guard manifest (6 actions, 3 leg-3 exemptions with reasons); server-routes regenerated; public path
  `/signup`; auth-policy `signup` row true (config.toml staged from the committed blob, lane edits not committed).
- Tests (tool output): `owner_onboarding.test.sql` `Files=1, Tests=40` PASS; definer_functions, subscription_invariant, authz_completeness,
  authz_matrix, access_lock_rls, grants, today_signals, billing_provider, fk_indexes: PASS. Vitest: signup-flows + anchor-gstin + ci/auth
  policy + public-paths + rate-limit + generator-drift + server-routes `12 files, 162 passed`; guard-actions after fixes (see final sweep).
  E2E (desktop-chrome, pixel-7, iphone-15, --retries=0): `signup-checkout.spec.ts` (J-A1, checkout closed then confirmed from the provider,
  repeat owner) + journey-02: `17 passed (1.3m)`.
- Fails-without (High: mandate for an unverified email): with the verified-email clause removed from `private.clinic_creation_verdict`
  (inside a rolled-back transaction), owner_onboarding went red: `not ok 16 - an unverified user: email_unverified` (have: allowed) and
  `not ok 17 - an unverified email cannot create a clinic` (have: false); restored, re-run `Tests=40 PASS`.
- Security-sensitive files: `supabase/migrations/000191_owner_onboarding.sql`, `app/(auth)/signup/**`, `features/auth/signup*.ts`,
  `features/subscriptions/**`, `lib/billing/{anchor,gstin,sync}.ts`, `lib/jobs/internal/handlers/billing-housekeeping.ts`,
  `app/api/dev/billing-fake/route.ts`, `lib/supabase/system.ts` (reason), `eslint.config.mjs` (A5 zone), `supabase/config.toml` + `auth-policy.json`.

## 13B-03 Lifecycle tick, reconcile, notices

- Migration `000192_billing_lifecycle.sql` (provisional): `lifecycle_cfg`, `tick_next_state` (TS twin), `lifecycle_tick`, A13 CHECK, the
  lock side-effects trigger, `billing_notices` + `notices_due` + `public.billing_notices_system`, `reconcile_findings` +
  `public.billing_reconcile_system`, `public.billing_tick_system`, alert rules `billing_divergence`, `debit_without_gstin`,
  `payment_after_cancel`, `ops.enqueue_billing_job` and pg_cron `billing-tick` (15 min), `billing-reconcile` (21:30 UTC = 03:00 IST),
  `billing-notify` (03:30 UTC = 09:00 IST).
- App: `lib/jobs/internal/handlers/billing-lifecycle.ts` (billing.tick, billing.reconcile, billing.notify), `lib/email/templates/billing-notice.ts`
  (tag `billing-notice`).
- Tests: `billing_lifecycle.test.sql` 37 PASS (cancelled trial locked at trial_end exactly, active cancelling at period end, T3 after
  anchor + 24 h with 4-day grace, least(grace, halted), buffer 0 / grace 0, comp D-17, share links revoked except prescription,
  queued messages cancelled, idempotent second tick, A13, notice claim/dedupe/release, three alerts). Vitest `lifecycle-tick-db`
  (every tick row SQL = TS), `notices-no-links` (13 passed).
- Fails-without (High: access after cancel when jobs stop): the access-level assertions run BEFORE any tick at that instant
  (`trial cancelled: locked at trial_end exactly` passes while the stored status is still `trialing`); the rule is timestamp-based.
  Template regex: a signed storage URL inserted into the debit template turned `debit_3d` and `debit_1d` red; restored, 13 passed.

## 13B-04 SaaS GST invoices and payments

- Migration `000193_saas_invoices.sql` (provisional): `saas_payments`, `saas_invoices` (final shape, D-14; RESTRICT to tenants),
  `billing_internal.saas_invoice_sequences` + `next_invoice_number` (row lock), `tax_split`, `issue_invoice`, `record_payment`,
  `public.billing_record_payment_system`, `platform_settings.supplier_legal_name`, alert `billing_invoice_mismatch`.
- App: `lib/billing/tax.ts`; `features/subscriptions/invoice-pdf/{document.tsx,render.ts}`; route `GET /api/billing/invoices/[id]/pdf`
  (clinic:manage, billing scope, RLS read, `private, no-store`; guard manifest `session` resource invoice); the sync job records the payment
  and emails "invoice ready in the app".
- Tests: `saas_invoices.test.sql` 24 PASS (₹1,499.00 + ₹134.91 + ₹134.91 = ₹1,768.82 intra, IGST ₹269.82 inter, gapless 000001/000002,
  FY rollover 31 Mar 23:59 / 1 Apr 00:00 IST, idempotent re-record, token not invoiced, mismatch back-calculated 74950 + 6746 + 6746 with
  the alert, RLS owner/receptionist/clinic B, foreign subscription refused). Vitest `tax-split` (TS = SQL), `invoice-pdf-golden`
  (byte-stable, pinned hash), `invoice-numbering-db` (50 parallel sessions → 000001..000050).
- Fails-without (High: numbering gap/duplicate): with `FOR UPDATE` removed from `next_invoice_number` (and a 50 ms gap between read and
  write, applied with psql on the local stack only), the 50-parallel spec went red: `duplicate key value violates unique constraint
  "saas_invoices_number_key"`; restored by `db reset`, re-run green (23 passed with the tick and notice specs).
- Registries for 000191-000193: EXPECTED_MIGRATION 000193; schema snapshot `--check` PASS; db:types; pgTAP FLOOR 11958 (full run
  `Files=108, Tests=11959` incl. restore_drill_checks; all database files PASS after the fixes); authz matrix rows `saas_payments`,
  `saas_invoices`, `billing_internal.billing_notices`, `reconcile_findings` (authz:gen); definer catalogue; platform RPC list (six);
  rate-limit policy list; billing catalogue (five products); Vitest REQUIRED_FILES (+7).

## 13B-05 Owner billing UI, locked pages, lock end to end

- Migration `000194_owner_billing_commands.sql` (provisional, E-41): `owner_cancel`, pending replacement columns, `begin_replacement`,
  `complete_replacement`, `public.billing_owner_command_system`.
- App: `/settings/plan` rebuilt (status line "Free trial until …, then ₹1,499 + GST (₹1,768.82) per month via UPI AutoPay (…). Cancel
  anytime.", method, access until, "AI features: Coming soon", invoices with PDF links; the "Plan management arrives with billing" copy is
  gone); `components/subscription/{billing-actions,invoice-list,checkout-modal}.tsx`; `/billing/locked` gets Renew (owner) and the
  invoices; actions `cancelSubscriptionAction`, `startReplacementAction`, `verifyReplacementAction` (owner, recent auth).
- Tests: `owner_billing.test.sql` 17 PASS; recent-auth-db 53 passed and sensitive-actions-db green with the new entries; e2e
  `tests/e2e/billing/owner-billing.spec.ts` (prices + AI coming soon + no AI buy control, cancel in trial with the provider cancelled at
  once, resume, change method to card, renew from locked → Today with T8, spec 9 heartbeat lock) desktop-chrome 11 passed (with setup).
  Matrix (desktop-chrome, pixel-7, iphone-15, --retries=0) over tests/e2e/billing, tests/e2e/onboarding, subscriptions/locked,
  a11y/settings-billing-screens, settings/team: `78 passed`, 4 failed on the two specs whose copy 13B-05 replaced (locked owner
  "Renewal … soon", the interim billing note); both specs updated, re-run on desktop-chrome + iphone-15: `29 passed`.
- Fails-without (High: open tablet keeps data): with the device's access signal paths blocked (`/api/session-status` and
  `/api/live/state` aborted in a throw-away copy of spec 9), the open Today never left: `page.waitForURL: Timeout 1500ms exceeded`,
  `1 failed`; the copy was deleted, the real spec passes.

## 13B-08a Review fix round (13b-i)

Reviews: isolated (Sonnet) 1 High, 5 Medium, 8 Low; adversarial (Opus) 0 High, 4 Medium, 7 Low (both reports in the session; summary here).

| Finding | Fix | Test |
|---|---|---|
| iso #1 High: reconcile applied a missed charge without recording the payment or invoice | reconcile calls `billing_record_payment_system` for every candidate | reconcile path code; record_payment idempotent (saas_invoices.test.sql) |
| adv M-1 / iso #4: an owner with an active clinic could create more clinics by RPC | `has_clinic` refused unless a platform grant | review_fixes_13b_i.test.sql 1 |
| adv M-2: a repeat owner could still get a trial through T1 | T1 needs trial_eligible (SQL and TS twin, new case row) | review_fixes 7-9; lifecycle case table |
| adv M-3: the hijack guard depended on the browser finishing | `mark_signup_completed` + clinic creation requires it (E-47) | review_fixes 2-6 |
| adv M-4 / iso #3: old or superseded subscriptions could stay live | cancel queue in the command transaction, retried by housekeeping (E-48) | review_fixes 10-11 |
| iso #2: housekeeping cancelled an authorised subscription | fetch and apply first; cancel only `created`/`expired`; only `provider_not_found` is gone | code |
| iso #5: a closed checkout could not be reopened for 60 min | `startTrialCheckoutAction` reopens the stored `created` subscription; "Try again" button | e2e checkout-closed case |
| iso #6 / adv L-3: the ₹5 token could be invoiced | only captured payments above 500 paise | review_fixes 12 |
| iso #7: CGST/SGST unequal after back-calculation | the paisa goes to the taxable value | saas_invoices.test.sql (mismatch case) |
| iso #8: payment status could move backwards | forward-only status | review_fixes 13-14 |
| iso #9: a claimed unsent notice was lost for the day | claims unsent for 30 min are claimable again | billing_lifecycle notices |
| iso #10: a spent code after a failed server step | retry only the server step with another password | signup-flows spec |
| adv L-1: provider cancelled before the version check | clinic marked first (version required), then the provider | owner_billing.test.sql |
| adv L-2: notices to an unverified billing email | owner's verified email only | notices_due |
| adv L-6: the Fake allowed on staging | env schema refuses `fake` in staging too | env-schema spec |
| adv L-7: re-purchase without the GSTIN gate | `startReplacementAction` applies D-10 | code |
| iso #11, #12, #13, #14, adv L-4, L-5 | E-49 accepted / FF-13, FF-14 | - |

## 13b-i PR #43: CI rounds

- Run 46438857633 (07d57eca): static failed on ai-l1 L1-R5 (the page's own "AI features" text): the page now uses the shared
  `AiComingSoonRow` (an LLM-feature file); security failed on gitleaks: a synthetic password literal in `signup-flows.spec.ts`
  (commit 52116ca6; the value is now built at run time; the fingerprint is in `.gitleaksignore` with the PO's approval of
  2026-11-30) and a finding on the V2-13 lane's deleted branch.
- Run 46440984883 (219b35e5): static failed on ui-policy `signout-guard` (signup's `signOut({scope:"others"})` moved into the exempt
  `features/auth/service.ts` as `signOutOtherSessions`); test: guard-actions leg 3 (startReplacementAction exempted, owner only),
  lock-enforcement R-27 (the lock side effects no longer cancel queued messages: the claim-time refusal cancels and redacts them;
  000195 section 7), locked-redirects and auth00 kit copy for the renew page and owner signup, restore drill schedule set (+4 billing
  schedules).
- Run 46455466311 (f9110a5b): static and security green; test failed only on the schema snapshot (not regenerated after the 000195
  change); regenerated in 6b98e2dd.

## 13B-06 Coupons (13b-ii, migration 000187_coupons.sql)

- SQL: `billing_internal.coupons`, `coupon_applicability`, `coupon_codes`, `coupon_provider_offers`, `coupon_redemptions` (E-53, E-54,
  E-58); `platform_settings.offer_coupons_enabled`; `tenant_subscriptions.funded_until` / `funded_by` and pending mode `reconfirm`;
  pricing (`coupon_pricing`, `add_ist_months`, `supply_type`), terms, eligibility, preview, reserve (the row locks), release, apply (T1/T2,
  UAT grants), forfeit-on-expiry trigger; CREATE OR REPLACE from the latest bodies: `provider_next_state` and `begin_checkout`,
  `begin_replacement`, `complete_replacement`, `issue_invoice`, `notices_due` (000185), `apply_provider_state`, `record_webhook_event`
  (000180), `tick_next_state`, `lifecycle_tick`, `alert_rule_debit_without_gstin` (000182), `checkout_expired`,
  `billing_housekeeping_system`, `my_billing_overview`, `rate_limit_policies` (000181), `billing_owner_command_system` (000184); six
  `platform.*` RPCs; `public.billing_coupon_system` (service role).
- App: `validateCouponAction`, `startTrialCheckoutAction(input?)` with a code, `startReplacementAction('reconfirm')`; `lib/billing/coupon-pricing.ts`;
  `features/subscriptions/coupon-copy.ts`; the code field, the offer line, the re-confirm banner, the forfeiture notices; the Fake's
  offers (`register_offer`) and the housekeeping release of stale reservations.
- Tests: `coupons.test.sql` 81 PASS; Vitest coupon-pricing 27, coupon-copy 8, coupon-validation-db 2, coupon-race-db 1, lifecycle
  next-state/tick parity with 8 new rows (102 passed with the existing rows); e2e coupon-free-cycles, coupon-uat, coupon-limits.
- Fails-without (High: redemption race, T-13B-08): `billing_internal.coupon_reserve` replaced on the lane stack with the two
  `FOR UPDATE` lines removed (and a 200 ms gap before the insert), then `vitest run tests/billing/coupon-race-db.spec.ts` →
  `AssertionError: expected [ 'reserved', 'reserved', …(8) ] to have a length of 1 but got 10` (all ten parallel checkouts reserved the
  single-use code of a one-slot campaign). Restored by `db reset`; re-run `1 passed`.

## 13B-07 Credit notes and refunds (13b-ii, migration 000188_refunds_credit_notes.sql)

- SQL: `billing_internal.saas_refunds`; `refund_request`, `platform.refund_payment`, `credit_note_split` (pure; TS twin
  `lib/billing/credit-note.ts`), `issue_credit_note` (CN series per FY), `settle_refund` (match by provider id or receipt, else import),
  `public.billing_refund_system`; `record_payment` (000185 body) + the automatic `cancel_race` refund (D-16); `record_webhook_event`
  routes `refund.*` to `billing.sync_refund` and backfills unprocessed refund rows (FF-5); alerts `billing_refund_attention`,
  `credit_note_reporting_due` (`platform_settings.credit_notes_reported_through_fy`); `ret_saas_billing_8y` counts refunds and
  invoiced redemptions (rule count stays 26).
- App: `lib/jobs/internal/handlers/billing-refund.ts` (`billing.refund`, `billing.sync_refund`) + registry; reconcile records every
  paid invoice and reconciles refunds (FF-13); the Razorpay adapter reads `amount_refunded` / `speed_processed`; the Fake's
  `dashboard_refund`; the credit-note PDF line ("Refund: …") and two new pinned goldens (discounted invoice, credit note).
- Tests: `refunds_credit_notes.test.sql` 35 PASS; Vitest credit-note-split 21, refund-webhooks-db 5 (FF-14: charge through the webhook
  and the runner → invoice; refund job; lost answer retried; Dashboard refund imported; reconcile alone invoices two missed charges
  and imports a refund), invoice-pdf-golden 4; e2e refund-credit-note.
- Fails-without (High: refund replay, T-13B-09): the `billing.refund` handler edited locally to skip the lookup by the idempotency
  key and send a random receipt, then `vitest run tests/billing/refund-webhooks-db.spec.ts` →
  `AssertionError: expected [ 50000, 10000, 10000 ] to deeply equal [ 50000, 10000 ]` (the retried job refunded ₹100 twice at the
  Fake). The handler was restored from the scratch copy (grep `FAILS-WITHOUT` = 0); re-run `5 passed`.

## 13B-08b Review fix round (13b-ii, migration 000189_review_fixes_13b_ii.sql)

Reviews: isolated (Sonnet, ISO) and adversarial (Opus, ADV) of PR #48. One round; each fix has a test in
`supabase/tests/database/review_fixes_13b_ii.test.sql` (43 PASS) unless noted.

| Item | Fix | Test |
|---|---|---|
| ADV-1 High, ISO-5 | coupon_reserve: `in_progress` while a checkout is open; code resolved before any release; linked reservations never released (coupon_release too); begin_checkout links only the given reservation (COUPON_RESERVATION_INVALID); Start on `in_progress` releases nothing; T1/T2 with a deferred debit and no live redemption → `coupon_unbacked` finding + alert | reserve/reserve and reserve+begin/reserve interleavings, coupon_release refused, coupon_unbacked (review_fixes 1-9) |
| ADV-2 | release_stale_reservations keeps the current subscription's reservation | review_fixes "never released as stale" |
| ADV-3, ISO-4 | resume carries an offer only for `forever` or before the first discounted cycle; else forfeited; billing page warns before resume | review_fixes carry rows (resume/change method) |
| ADV-4 | settle_refund: a second refund under one receipt is imported (`refund_duplicate`); verify_payment → `refund_mismatch`; Razorpay fetchRefunds paginates (count 100); no idempotency header (E-72); Fake `duplicateRefund` | review_fixes refund rows; refund-webhooks-db "ADV-4" on the Fake |
| ADV-8 | receipt matched only on the locked payment; another payment's receipt → import + `refund_receipt_mismatch` | review_fixes |
| ISO-2, ADV-9 | refused refund → `fail` (row failed, refund_failed, refund.failed, headroom freed); definer writes (E-71) | review_fixes; refund-webhooks-db "ISO-2" (provider_not_found → dead, row failed) |
| ISO-8, ADV-7 | cancel_race refund refusal → `cancel_race_manual` finding, payment and invoice kept | review_fixes |
| ISO-1 | Start sends the typed code (server re-validates; a refusal stops the checkout); the code field is a form (Enter checks) | e2e coupon-limits "ISO-1" |
| ISO-3 | §14.6 carry rules in pgTAP: resume in trial (same redemption, same deferred debit), change method (free time, forever offer; repeating forfeited), re-purchase after expiry (forfeit not revived) | review_fixes |
| ADV-5, ISO-10 | sign-up closed: a uat code must defer the first debit (preview, reserve, admin apply); admin apply applies D-10 to other kinds (COUPON_SIGNUP_CLOSED); CHECK free_until >= valid_to on uat coupons | review_fixes |
| ADV-10 | `code` stripped from the login `next`; Referrer-Policy no-referrer on /login | public-paths.spec, coupon-copy.spec |
| ADV-11, ISO-7 | UAT grants never shorten/replace a stronger override; forfeit deletes only the coupon's own grants | review_fixes |
| ISO-6 | credit_note_reporting_due anchors on the original invoice's FY | review_fixes |
| ISO-11 | code field: aria-invalid on error, one live region (no role=alert) | e2e axe on the onboarding steps |
| ADV-6 (part) | coupon_reserve spends coupon.tenant | review_fixes "spends the clinic's coupon.tenant budget" |
| ISO-9, ISO-12, ADV-6 (rest), ADV-12 | recorded only: FF-19, E-74, FF-20, E-74 | - |

- Fails-without (ADV-1): `coupon_reserve` restored to its 000187 body on the lane stack, then `npx supabase test db
  supabase/tests/database/review_fixes_13b_ii.test.sql` → `have: reserved / want: in_progress`, `have: released,reserved / want:
  reserved`, `have: released,released / want: reserved`, `have: reserved / want: invalid`; restored by `db reset`, re-run `Tests=43 PASS`.
- Counts: full pgTAP `Files=119, Tests=13037` (restore_drill_checks.sql the only failure, pre-existing); FLOOR 13036 (118 database files).
- Vitest (billing, jobs, authz, rate-limit, guard actions/routes, public-paths, recent-auth, subscriptions, config, observability;
  `--retry=0`): `Test Files 93 passed (93)`, `Tests 2847 passed (2847)`. E2E (coupon-free-cycles, coupon-uat, coupon-limits,
  refund-credit-note, owner-billing, signup-checkout; desktop-chrome, Pixel 7, iPhone 15; `--retries=0`): `34 passed (3.4m)`.

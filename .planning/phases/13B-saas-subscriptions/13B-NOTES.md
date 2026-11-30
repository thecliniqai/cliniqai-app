# V2-13b SaaS subscriptions & billing: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | Branch `v2/phase-13b-saas-subscriptions` off `origin/v2/phase-11-profile-registers-settings` at b25b5df0 (contains feature/v2 385a02f5 and the 13B plan). feature/v2 is merged in (merge, not rebase) each time V2-11 or V2-13 lands. | V2-13b needs V2-11 (owner TOTP, requireRecentAuth); orchestrator instruction. |
| E-2 | ONE PR for 13b-i and 13b-ii (13B-01..07), one isolated (Sonnet) + one adversarial (Opus) review over the whole diff, one fix round (08a and 08b folded into one, migration 000194). | Both PRs would wait for V2-13 anyway; one review/CI cycle saves a day against 6 Dec (lean process). |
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

## Forward-fix items

| # | From | Item | Owner |
|---|---|---|---|
| FF-1 | 13B-01 | Start trial must store `provider_subscription_id` and `plan_price_id` on the clinic BEFORE checkout opens: `sync_apply` resolves the clinic only from the stored mapping (an unknown subscription is recorded `subscription_unknown`, nothing moves). | 13B-02 |
| FF-2 | 13B-01 | `lifecycle_tick` is the SQL twin of the `sql: false` rows of `tests/billing/next-state-cases.ts` (run them against it). The locking side effects at `expired` (share tokens, API keys, outbound webhooks, queued messages) must also run on the provider path: CREATE OR REPLACE `billing_internal.apply_provider_state` from 000190 when T5/T6/T7 land there. The D-16 alert: a rule over `subscription_events.type = 'payment.after_cancel'`. | 13B-03 |
| FF-3 | 13B-01 | The sync handler records the payment (saas_payments writer). | 13B-04 |
| FF-4 | 13B-01 | Re-purchase stores the NEW subscription id and clears `cancel_source`/`canceled_at`/`cancel_at_period_end` in the same command (E-12: after an owner cancel an `active` snapshot never revives access). A real production-build check that `TEST_NOW` is compiled out (E-15) in the e2e/build lane. | 13B-05 |
| FF-5 | 13B-01 | `billing.sync_refund` handler and a backfill of unprocessed `refund.*` rows of `billing_internal.provider_webhook_events` (E-9). | 13B-07 |
| FF-6 | 13B-01 | The e2e app server's allow-listed env (`tests/e2e/support/app-env.ts`) needs a locally generated `RAZORPAY_WEBHOOK_SECRET` once an e2e posts webhooks (BILLING_PROVIDER defaults to `fake` in e2e). | 13B-02/03 |

## Deferred to V2-13 merge

- 13B-01: classify `billing_internal.provider_webhook_events` in the V2-13 retention registry and null its `payload` after 90 days in the retention sweep (T-13B-11; SUB §10.2 `platform.retention_sweep`). Everything else of 13B-01 is built.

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

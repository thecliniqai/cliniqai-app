# 15-C2 lane notes: provider verification and ops scripts (15-02 code, 15-03 code)

Branch `v2/phase-15-c2-provider-verify`, lane stack `clinicospr3c2` (offset 600, API 54921, DB 54922). Synthetic data only;
nothing touched a hosted system or a real secret. Fake secret-shaped test values are assembled at runtime (`[...].join("_")`).

## What was done

| File | Change |
|---|---|
| `app/api/ready/route.ts` | `providers.billing` = Razorpay key MODE `live` / `test` / `off` (prefix only, never a key); rate limit through the shared Postgres limiter, policy `public.token_ip` (30/min per address), own key space `ready:<address>` (HMAC'd by `lib/rate-limit/limit`); 429 + fixed body + `Retry-After` before the probe. A limiter FAULT (`unavailable`) does not answer 429: the probe runs and reports the database (503), so an outage is never masked as "limited". `GET(request?)` (optional so direct calls keep working; no address = the `unknown` bucket). |
| `app/api/ready/billing-mode.ts` (new) | `billingKeyMode()` and `READY_RATE_KEY_PREFIX`, kept out of the route module (a route file may export only handlers; the name `providers.ts` tripped the P0-12 restricted-import lint pattern). |
| `scripts/prod/paste-guard.mjs` (new) | Shared secret/PII-shape refusal for the verify scripts: 13 rules, each a fixed reason code (`secret_shaped_input:<rule>`); the value is never echoed. |
| `scripts/prod/verify-webhook-delivery.mjs` (new) | Reads PO-pasted rows of `billing_internal.provider_webhook_events` (000180) in psql/SQL-editor table, markdown, CSV/TSV or JSON form; checks ≥1 row, every `signature_valid` true, no repeated `event_id`, optional `--expect-types`, optional `--ready-file` billing mode `live`. Refuses a `payload` or unknown column. `--print` gives the SQL. Output: counts and event types only. |
| `scripts/prod/verify-email.mjs` (new) | Resend (not SES). Hook health = pasted `/api/ready` body (`providers.email = configured`, `status = ready`) + the status of an UNSIGNED POST to `/api/auth/send-email` (must be 401; 404 = not deployed). Message ids must be UUIDs; optional pasted `<id> <status>` Resend rows must show `delivered`. `--print [--domain]` gives the curl commands. |
| `scripts/prod/realtime-sizing.mjs` (new) | D-8 arithmetic (09E model: signal per transaction per domain, costs 1 + open devices; one socket per open tab; peak-hour factor) against Free limits (200 connections, 2 000 000 msgs/month, 100 msgs/s) and RUM caps (500 000/day, 20 000/account/day) at production RUM rate 0.25. WARN > 70 %, OVER > 100 % (exit 1). |
| `scripts/ops/alert-drill.mjs` (new) | `--local`: docker-exec into `supabase_db_<project_id>` only; per alert: precondition (rule returns `f`), plant marked synthetic rows, `ops.evaluate_alerts()`, assert open, clear, two evaluations, assert resolved, delete its `alert.notify` jobs; pauses/restores `ops-evaluate-alerts` + `jobs-kick` cron. `--print`: production SQL-editor steps, connects to nothing. |
| `tests/ops/ready-providers.spec.ts` (new) | body shape, billing modes (`off` fake, `test` with test key, `off` for a live key outside production, pure mapping incl. `live`), no secret in body, 31st call from one address → 429, other address 200, limiter fault → 503 not 429. |
| `tests/ops/error-events-no-ids.spec.ts` (new) | Server error (signed-in-looking request with tenant/user ids in path and headers), CSP report route, client render event: each stored `ops.error_events` row has `tenant_id` and `user_id` NULL; event shape has no id keys. |
| `tests/ops/alert-drill.spec.ts` (new) | Runs the CLI `--local --json`; each of 5 alert ids is a `resolved` row of its rule, no synthetic rows / notify jobs left, rules not firing after, cron states unchanged; a rule that cannot fire → `did_not_fire`, exit 1; `--print` with no docker on PATH; argument refusals exit 2. |
| `tests/ops/verify-webhook-delivery.spec.ts`, `tests/ops/verify-email.spec.ts`, `tests/ops/realtime-sizing.spec.ts` (new) | Parser/arithmetic unit tests with sample pasted outputs; every paste-guard rule has a fake sample; harmless pastes (UUIDs, timestamps, borders, short ids) not refused. |
| `tests/api/health-probes.spec.ts` | Updated for the new `providers.billing` key and the limiter call recorded before the probe (file had no owner in the brief; needed because the response changed). |
| `docs/runbooks/razorpay-live.md` | Filled: webhook path `/api/webhooks/razorpay`; ledger `billing_internal.provider_webhook_events` with the real columns; verify-script steps; plan price call `create_plan_price('standard','flat_recurring',149900,1800,false,...)` (149900 × 1.18 = 176882); comp fallback = `platform.set_comp`; verify block uses `/api/ready` billing mode. |
| `docs/runbooks/uat-slip.md` | Filled: UAT redemptions from `billing_internal.coupon_redemptions` ⨝ `coupons` (`kind = 'uat'`, `status = 'applied'`); comp = `platform.set_comp(..., 'uat_slip', ...)` (the plan's `grant_comp_access` does not exist); cancel = Razorpay Dashboard (no `platform.*` cancel RPC exists); verify via `subscription_events` (`comp.set`, reason `uat_slip`) ⨝ `tenant_subscriptions.provider_status`; refund = `platform.refund_payment(..., 'uat_tester', ...)`. Queries syntax-checked on the lane stack. |
| `docs/runbooks/email-production.md`, `alerts.md`, `uptime.md` | Reference the new scripts and their verify blocks (ids/states only); alerts table now names the real rules and thresholds; uptime explains the 30/min limit vs one 5-min monitor (≈0.2/min), the 429 meaning, the `"status":"ready"` keyword, and the AI line "required only if the scribe is switched on at UAT start". |

Names verified to exist on the lane stack: `billing_internal.provider_webhook_events` (cols event_id, event_type,
signature_valid, received_at, processed_at, last_error), `platform.set_comp(p_tenant, p_until, p_reason, p_actor)`,
`platform.create_plan_price(...)`, `platform.refund_payment`, `billing_internal.coupon_redemptions`, `billing_internal.coupons.kind`,
`public.subscription_events.reason`, alert rules `queue_lag`, `dead_letter`, `backup_stale`, `billing_divergence`,
`debit_without_gstin` in `ops.alert_rules`.

## Decisions

- D-C2-1: Rate limit reuses `public.token_ip` (no new policy, no SQL) in its own `ready:` key space, like `csp-report`.
  No handoff needed.
- D-C2-2: Limiter fault → probe still runs (503 if the DB is down). Reason: a readiness endpoint must report an outage as an outage.
  An attacker cannot cause a limiter fault without the database itself failing.
- D-C2-3: `debit_without_gstin` production drill is a `begin … rollback` rule check (no clinic is ever created in production);
  locally it plants and deletes a synthetic clinic. Its e-mail path is the same as the other four.
- D-C2-4: Heartbeat, quota and lifecycle/retention are not planted by the drill (the plan's list is the five above); they
  stay covered by FT-03/FT-04 specs and the runbook's delivery test.
- D-C2-5: The paste guard leans to refusing (a 40+ character letter+digit token or a 32+ hex run is refused even if
  harmless); the PO re-pastes without it.
- D-C2-6: Parser tests live in `tests/ops/` (C1 owns `tests/prod/**`). A shared `scripts/prod/paste-guard.mjs` was added (new
  file, no other owner).

## Test results (lane stack, `CLINICOS_LANE_PORT_OFFSET=600`)

`npm run typecheck`: 0 errors. `npx eslint` on every changed/new code file: exit 0.

`CLINICOS_LANE_PORT_OFFSET=600 npx vitest run tests/security/guard-*.spec.ts tests/api/health-probes.spec.ts tests/api/readiness-probe-db.spec.ts tests/ops/{ready-providers,alert-drill,error-events-no-ids,verify-webhook-delivery,verify-email,realtime-sizing}.spec.ts tests/observability/request-id.spec.ts`:

```
 ✓ tests/security/guard-actions.spec.ts (1071 tests) 379268ms
 ✓ tests/security/guard-routes.spec.ts (64 tests) 15413ms
 ✓ tests/api/health-probes.spec.ts (15 tests) 249ms
 ✓ tests/security/guard-canary.spec.ts (6 tests) 7281ms
 ✓ tests/api/readiness-probe-db.spec.ts (8 tests) 3419ms
 ✓ tests/ops/verify-webhook-delivery.spec.ts (23 tests) 660ms
 ✓ tests/observability/request-id.spec.ts (10 tests) 53ms
 ✓ tests/ops/ready-providers.spec.ts (6 tests) 668ms
 ✓ tests/ops/verify-email.spec.ts (19 tests) 471ms
 ✓ tests/ops/alert-drill.spec.ts (8 tests) 19661ms
 ✓ tests/ops/error-events-no-ids.spec.ts (4 tests) 1030ms
 ✓ tests/ops/realtime-sizing.spec.ts (6 tests) 302ms
 Test Files  12 passed (12)
      Tests  1240 passed (1240)
```

New spec files: 6, 66 tests. Standalone `node scripts/ops/alert-drill.mjs --local` on the lane stack:
`alert-drill --local: PASS (each alert fired once and cleared)` (all 5 rows fired yes / cleared yes).
`node scripts/prod/realtime-sizing.mjs` (defaults): 432 000 msgs/month (21.6 %), 1.2 msg/s, 15 connections, max 23 clinics, exit 0.

Uptime check: one readiness monitor at 5 min ≈ 0.2 calls/min per address vs the 30/min limit; uptime.md updated.

## Fails-without records

1. Ready rate limit: replaced `if (!decision.ok && !decision.unavailable) return rateLimitedResponse(...)` with a no-op, ran
   `npx vitest run tests/ops/ready-providers.spec.ts`:
   `× /api/ready rate limit ... > answers 30 calls a minute from one address, refuses the 31st with 429, and still serves another address`
   `→ expected 200 to be 429 // Object.is equality` (1 failed, 5 passed). Restored.
2. Secret-shape refusal: made `refuseSecretShaped()` return immediately, ran
   `npx vitest run tests/ops/verify-webhook-delivery.spec.ts tests/ops/verify-email.spec.ts`:
   `Tests  7 failed | 35 passed (42)`: all seven CLI refusal cases failed (fake live Razorpay key in a cell, fake JWT, fake
   Resend key as an argument, address in the ready body, fake Resend key in the ready body, fake hook secret as a message id,
   address in the Resend rows). Restored.

## Open items

- `/api/ready` with no request (direct calls) counts in the shared `ready:unknown` bucket; real requests always carry the
  platform `x-forwarded-for`.
- The local drill evaluates every rule: an unrelated real local condition (e.g. `queue_oldest_due` on a stack without a job
  runner) may open its own alert during `--local`; documented in alerts.md.
- Supabase Free Realtime limits in `realtime-sizing.mjs` are constants from the published quotas; the PO re-checks them
  on the pricing page (override flags exist).
- `docs/runbooks/free-tier-upgrade.md:17` (not C2's file) still says "(15-03 code part)" for realtime-sizing; harmless.

## Handoffs to lead

- No migration and no new limiter policy needed.
- `tests/api/health-probes.spec.ts` was edited (unowned in the brief) for the new `providers.billing` key and the limiter call.
- There is no `platform.*` RPC to cancel a provider subscription (uat-slip uses the Razorpay Dashboard). Candidate V2-16 item:
  `platform.cancel_subscription(tenant, reason, p_actor)` queuing `billing_internal.queue_cancel`.
- Vitest floor: this lane adds 6 spec files (see counts above) for the lead's `assert-vitest-report.mjs` update.
- C5's G6 checklist may reference the new commands: `verify-webhook-delivery.mjs`, `verify-email.mjs`, `alert-drill.mjs --print`,
  `realtime-sizing.mjs`.

## PO actions created or changed

| Action | Runbook | Verify command |
|---|---|---|
| Webhook delivery check (paste ledger rows, ids/flags only) | `docs/runbooks/razorpay-live.md` §3 | `node scripts/prod/verify-webhook-delivery.mjs ~/webhook-rows.txt --ready-file ~/ready.json` |
| Production email check (ready body, unsigned-POST status, Resend message ids) | `docs/runbooks/email-production.md` §4 | `node scripts/prod/verify-email.mjs --ready-file ~/ready.json --hook-status <code> --message-id <id> --message-id <id> [--resend-file ~/resend-rows.txt]` |
| Production alert drill | `docs/runbooks/alerts.md` §3 | `node scripts/ops/alert-drill.mjs --print` (steps); paste times only |
| Uptime readiness monitor keyword `"status":"ready"`, one monitor at 5 min | `docs/runbooks/uptime.md` §1 | uptime verify block |
| Production RUM sample rate `NEXT_PUBLIC_RUM_SAMPLE_RATE=0.25`; realtime sizing | `docs/runbooks/free-tier-upgrade.md` item 6 | `node scripts/prod/realtime-sizing.mjs --clinics <n> --devices <n>` |
| UAT slip: `platform.set_comp(..., 'uat_slip')` + Dashboard cancel | `docs/runbooks/uat-slip.md` §2, §4 | the §4 SQL |

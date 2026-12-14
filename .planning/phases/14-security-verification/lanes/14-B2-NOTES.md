# 14-B2 lane notes: abuse suite + authenticated ZAP (PR-2, V2-14 close)

Spec: NEXT-PHASES-PLAN §1 row 14-05, §2 PR-2 row B2; 14-PLAN plan 14-04 (steps 1-4), plan 14-02 step 2, D-1; 14-NOTES D-14a-10, F-2.
Lane stack: offset 900 (project `clinicospr2b2`, API 55221, DB 55222, e2e server 127.0.0.1:4000).

## Decisions

- D-B2-1: The abuse specs cover only the GAPS next to the existing billing/AI specs (each file's header names what is already covered
  where); they reuse `tests/billing/billing-webhook-helpers.ts`, the in-process Fake, `tests/helpers/ai.ts` (`seedScribeWorld`) and
  `tests/e2e/support/vertex-stub-server.ts`.
- D-B2-2: "Mock provider records zero calls" is proven through the SERVER ACTION with the deploy's own Vertex adapter (`deployProvider()`,
  env-configured `AI_VERTEX_BASE_URL`) pointed at the loopback Vertex stub, which counts requests; a positive control before and after
  the gates (count 1) keeps "zero" non-vacuous. There is no AI route and no AI `/api/v1` operation: proven from the inventory's
  `routeHandlers` output and from the served OpenAPI document (with `API_V1_ENABLED=true`).
- D-B2-3: PO-21 no-AI-purchase is asserted on real outputs only: the inventory JSON report (purchase-shaped actions and routes pinned to a
  reviewed list), `pg_proc` + privileges (purchase-shaped PostgREST functions pinned; `anon` executes none; the only writers of
  `tenant_subscriptions.plan_price_id` are internal), plus a worst-case behavioural run with `ai_assist` made purchasable and public with a
  live provider price.
- D-B2-4: Authenticated ZAP signs the seeded users in through `@supabase/ssr` (the app's cookie names and encoding) instead of a browser:
  CI policy R4 allows Playwright only inside the digest-pinned image, and the session is a Cookie header that ZAP's replacer sends
  (`-configfile`), ZAP's documented manual-authentication approach. The session files live in `.zap-auth/` (git-ignored, mounted
  read-only, never in the uploaded `zap-out/`), and are deleted with the run's data (`teardownRun`).
- D-B2-5: The authenticated spider never posts forms (`spider.postform=false`: no server action runs against the seeded clinic) and the
  session must still open `/today` after each scan (`zap-auth.ts check`), which closes 14a review item L9 ("reached the server" weak) for the
  signed-in runs.
- D-B2-6: `zap-local.mjs` honours `CLINICOS_LANE_PORT_OFFSET` (target 127.0.0.1:3100+offset, still loopback only); default behaviour and the
  ci.yml `zap` job are unchanged. ci.yml is not edited (required job names unchanged). The nightly job `zap-auth` blocks on High for all
  three reports and is in `report-failure.needs`.
- D-B2-7: A third-party first name the doctor TYPES into the notes is sent as typed (the AI §4.2 documented residual: names the server does
  not know cannot be pseudonymised; measured by the eval suite). The injection spec asserts that nothing only the other patient's RECORD
  holds (surname, phone) appears, i.e. the injection fetched nothing. Not a new finding.

## Files

- `tests/security/abuse/{webhook-forgery,coupon-bruteforce,redemption-race,refund-replay,ai-gating-bypass,scribe-prompt-injection,no-ai-purchase}.spec.ts`
- `tests/fixtures/security-seed.ts` (two clinics, every role, one patient each)
- `scripts/security/zap-auth.ts` (new), `scripts/security/zap-local.mjs` (`--auth`, lane offset), `scripts/security/zap-gate.mjs` (`--label`)
- `zap/contexts/{receptionist,owner}.context`, `.github/workflows/nightly.yml` (job `zap-auth`), `.gitignore` (`/.zap-auth`)
- `tests/ci/zap-gate.spec.ts` (+1 case for `--label`)

## Verification (commands and counts copied from tool output; lane stack, offset 900)

- `CLINICOS_LANE_PORT_OFFSET=900 npx vitest run tests/security/abuse tests/ci/zap-gate.spec.ts tests/ci/workflow-policy.spec.ts`:
  `Test Files  9 passed (9)`, `Tests  136 passed (136)` (webhook-forgery 11, coupon-bruteforce 6, redemption-race 5, refund-replay 5,
  ai-gating-bypass 12, scribe-prompt-injection 4, no-ai-purchase 12 incl. one `it.fails`, zap-gate 5, workflow-policy 76); teardown
  `removed run data: 12 tenant(s), 21 auth user(s), 0 storage object(s); verified none remain`.
- `CLINICOS_LANE_PORT_OFFSET=900 npx vitest run tests/ci`: `Tests  1 failed | 528 passed (529)`; the one failure is
  `tests/ci/diagnostics-script.spec.ts` "a loopback --db-url on the local db port" which hard-codes port 54322 / container
  `supabase_db_clinicos` and fails on any offset lane (pre-existing, not touched by this lane; passes on the default stack).
- `npm run typecheck`: exit 0. `npx eslint scripts/security tests/ci/zap-gate.spec.ts tests/fixtures tests/security/abuse`: clean.
  `npm run inventory`: exit 0.
- Authenticated ZAP baseline, lane server 127.0.0.1:4000 (`CLINICOS_LANE_PORT_OFFSET=900 npm run e2e:build`, then
  `CLINICOS_LANE_PORT_OFFSET=900 node scripts/security/zap-local.mjs --out zap-out --minutes 2 --auth`, image
  `zaproxy/zap-stable:2.17.0@sha256:9624669d…`), exit 0; `zap-gate.mjs` on each report:
  - signed out: 44 URLs; `1 site(s), 4 alert type(s), 0 blocking (High)`: Medium 10055 CSP style-src unsafe-inline (5), Medium 10202
    Absence of Anti-CSRF Tokens (5), Info 10019 Content-Type Header Missing (2), Info 10111 Authentication Request Identified (2).
  - receptionist: 83 URLs; `1 site(s), 4 alert type(s), 0 blocking (High)`: Medium 10055 (5: / /robots.txt /sitemap.xml /today),
    Low 10044 Big Redirect Detected (1: /), Info 10031 User Controllable HTML Element Attribute (2: /schedule), Info 10109 Modern Web
    Application (2). Session still live after the scan.
  - owner: 108 URLs; `1 site(s), 4 alert type(s), 0 blocking (High)`: as receptionist, 10031 on /schedule and /settings/clinic (4).
    Session still live after the scan.
  - `zap-auth: removed run data: 2 tenant(s), 10 auth user(s)`; `.zap-auth/` removed.
  - A first run showed a second site (the local Supabase API on 127.0.0.1:55221, linked from signed-in pages) inside the port-agnostic
    context; `zap-local.mjs` now globally excludes every loopback port but the target's, and the rerun above has one site per report.
- Non-vacuity: the AI specs' positive controls (1 stub request before and after the gates); the webhook "same bytes are accepted" control;
  the coupon limiter controls (same sixth owner from another address is allowed).

## Findings (proposed 14-TRIAGE rows)

| SEC id | Source | Finding | Severity | Status | Proof | Commit |
|---|---|---|---|---|---|---|
| SEC-14-B2-01 | 14-04 abuse suite (no-ai-purchase) | `billing_internal.apply_provider_state` fills a NULL `tenant_subscriptions.plan_price_id` from the snapshot's provider plan id (`coalesce(s.plan_price_id, <price where provider_plan_id = snapshot.plan_id>)`) with no kind/category check, so the provider sync can put a clinic on an add-on price, here `ai_assist` (whose plan features include `ai.scribe`): an AI "purchase" by the sync path. Needs an admin-created AI provider price, a subscription made at the provider on that plan and a stored subscription without a price (begin_checkout always stores the base price), so not reachable by a clinic user alone. | Low | Open (SQL fix routed to the lead) | `tests/security/abuse/no-ai-purchase.spec.ts` "the provider sync never puts a clinic on an AI price, even when its stored subscription has no price" kept as `it.fails`; as a plain `it` it fails with `clinic price kind: addon:ai: expected false to be true` | this lane |
| SEC-14-B2-02 | 14-04 abuse suite (webhook-forgery) | Raw-body-only signatures, other clinic's `notes`, replay with a new body, out-of-order events and snapshots, unknown types: no hole | Info | Verified | `webhook-forgery.spec.ts` 11/11 | this lane |
| SEC-14-B2-03 | 14-04 abuse suite (coupons) | Enumeration, limiter thresholds (coupon.ip / coupon.user 5 per 15 min, coupon.tenant 20/day), 50-way single-use race, stacking, tampered checkout input: no hole | Info | Verified | `coupon-bruteforce.spec.ts` 6/6, `redemption-race.spec.ts` 5/5 | this lane |
| SEC-14-B2-04 | 14-04 abuse suite (refunds) | Replayed settled job, concurrent refunds over the cap (job and admin paths), aal1 admin, clinic session, anon: no hole | Info | Verified | `refund-replay.spec.ts` 5/5 | this lane |
| SEC-14-B2-05 | 14-04 abuse suite (AI) | Every AI gate through the server action with zero provider requests; no AI route or `/api/v1` operation; prompt injection cannot change the system prompt, add tools, break the delimiters or pull another patient's record; no phone in the outbound body | Info | Verified | `ai-gating-bypass.spec.ts` 12/12, `scribe-prompt-injection.spec.ts` 4/4 | this lane |
| SEC-14-B2-06 | Authenticated ZAP baseline (lane run, receptionist + owner) | 0 High. New vs the signed-out run: 10044 Big Redirect (Low, the `/` redirect to the role landing page carries a body), 10031 User Controllable HTML Element Attribute (Info: `/schedule?date=`, `/settings/clinic` reflect a query value into an attribute; React escapes it; candidate for 14-05 triage), 10109 (Info). 10055 already SEC-14-010. | Low / Info | Open (triage) | `zap-out/zap-report-{receptionist,owner}.json` (lane run; nightly `zap-auth` artefact `zap-auth-baseline`) | this lane |

## SQL needed (lead routes; B3 owns the migrations)

SEC-14-B2-01, proposed for 000201 (`billing_internal.apply_provider_state`, CREATE OR REPLACE of the current body with one change): fill
the price from the snapshot only when it is a base plan's price, e.g.

```sql
v_price := coalesce(v_sub.plan_price_id,
    (SELECT pp.id FROM public.plan_prices pp JOIN public.plans pl ON pl.id = pp.plan_id
      WHERE pp.provider = 'razorpay' AND pp.provider_plan_id = (p_snapshot ->> 'plan_id') AND pl.kind = 'base'));
```

Fails-without proof already exists: flip `it.fails` to `it` in `no-ai-purchase.spec.ts` after the fix (it passes then; today it fails as
recorded above). pgTAP: none added by this lane.

## Registry changes needed

None (no migration, no pgTAP file, no route/action/response-key change; `types/database.ts` and the schema snapshot untouched). The
vitest suite grows by 7 files under `tests/security/abuse/` (one `it.fails`, no skips).

## For the PO

- None blocking. SEC-14-B2-01 is Low; PO-21 holds in every clinic-reachable path today.

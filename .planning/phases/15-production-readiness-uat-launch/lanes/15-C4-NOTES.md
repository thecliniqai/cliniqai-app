# Lane C4 notes: 15-05 performance gates (k6, blocking LHCI, blocking route JS)

PR-3 (V2-15), lane C4, branch `v2/phase-15-c4-perf`, base `59104461`. Lane offset 900 (project `clinicospr3c4`, API
127.0.0.1:55221, e2e server 127.0.0.1:4000). Spec: NEXT-PHASES-PLAN §2 PR-3 row C4 and §0 X7; 15-PLAN 15-05, D-4, D-5.

**Phase 1 (this commit): no local stack.** Everything is authored and checked without a database. The LHCI budgets are
placeholders (`null`) until the phase 2 baselines; the k6 run has not run end to end yet. Phase 2 plan at the end.

## What was done

| File | Change |
|---|---|
| `scripts/ci/install-k6.sh` (new) | k6 **v1.8.3** linux-amd64 (released 2026-11-13, a month old), tarball SHA-256 pinned and checked against the release's checksums file (itself pinned); installs into `.cache/k6-bin/` (git-ignored by `/.cache/`); idempotent; prints the binary path |
| `perf/k6/thresholds.json` (new) | p95 1500 ms for each of the six journeys (TEST_STRATEGY §8 item 8), failed < 1 %, checks > 99 %; PO-13 scale (5 clinics x receptionist, doctor, nurse); 600 s; think-time model (12 s heartbeat = `HEARTBEAT_MS`); seed sizes per clinic |
| `perf/k6/lib.js` (new) | pure helpers loaded by k6 and Vitest: `assertLoopbackBaseUrl`, `NON_LOOPBACK_IPV4` (k6 `blacklistIPs`), `k6Thresholds`, `parseActionResult` (React Flight), `encodeActionArgs`, `uuidV4`, `thinkSeconds` |
| `perf/k6/journeys.js` (new) | the load test: one VU per user, a 12 s heartbeat (`GET /api/live/state`), board re-read on a version change or own save (`GET /api/today/board`), receptionist `checkInVisit` + `collectPayment`, doctor `saveConsultationDraft` + `changePrescriptionAction` (server actions by `Next-Action` id), nurse polling only; `maxRedirects: 0`, `blacklistIPs`; `handleSummary` writes `summary.json`/`summary.md` (no cookie, id or name) |
| `scripts/perf/k6-world.ts` (new) | seeds the PO-13 world on the local stack (tests/helpers seeds), signs the 15 users in via @supabase/ssr, checks each opens `/today`, resolves the four action ids from `.next/server/server-reference-manifest.json`, writes `.cache/k6-run/world.json` (0600); `cleanup` = `teardownRun` with the leak check. Same pattern as `scripts/security/zap-auth.ts` |
| `scripts/perf/k6-run.mjs` (new) | orchestrator (pattern of `scripts/security/zap-local.mjs`): loopback target only, pinned k6 only, starts `serve.ts`, world login, k6 run (`--no-usage-report`, minimal env), always cleanup + stop |
| `tests/perf/k6-thresholds.spec.ts` (new) | 30 tests: threshold file shape and values, scale, heartbeat = `HEARTBEAT_MS`, seed covers the fastest model rates, `k6Thresholds` output and refusals, loopback accept/refuse table, the IPv4 blacklist tiles all of IPv4 except 127/8, Flight parser, arg encoding, action-id resolution (found / missing / wrong page / duplicate) |
| `.github/workflows/nightly.yml` | new `k6` job (local stack, `e2e:build`, pinned k6 via `retry.mjs`, `node scripts/perf/k6-run.mjs`, summary to the job summary, artefact `k6` 30 days, stack stopped `always()`), added to `report-failure.needs`; `lhci` comment updated (blocking) and timeout 40 → 60 min (3 runs per route). Not on PRs (nightly has no PR trigger) |
| `scripts/perf/lighthouserc.base.json` | `numberOfRuns` 1 → 3, `aggregationMethod: "median"`; §3.9 targets stay `warn`; new `assert.blocking.routes` for Today and the consult (LCP, TBT, CLS, `resource-summary:script:size`, font count at `error`), budgets `null` = placeholder until phase 2 |
| `scripts/perf/lhci-config.mjs` | `assertMatrix`: targets (warn) on non-blocking routes; targets + budgets (error) on each blocking route; a `null` budget, a target at `error` or a budget at `warn` throws; `baseline: true` mode (re-baseline only); `proposeBudgets` + `BLOCKING_AUDITS` (the margin rules) |
| `tests/e2e/perf/lhci.spec.ts` (not owned by any lane; needed for D-5) | 3 runs per route checked; representative runs from `manifest.json`; medians of all runs in the summary; `lhci assert` exit 1 accepted only with results written; blocking failures asserted **last** (after reports, scrub, summary and `proposed-budgets.json`); `LHCI_BASELINE=1` refused under `CI`; lhci timeout 8 → 15 min, test 20 → 45 min |
| `tests/ci/lhci-config.spec.ts` (not owned; asserted the old warn-only rule) | 20 tests: the matrix per route, placeholder refusal, level refusals, baseline mode, `proposeBudgets` margins and refusal |
| `scripts/ci/route-js-budgets.json` | every route's budget = measured total + 2 % (rounded up to 0.1 kB) from the build at `59104461`; consult budget = its V2-14 ceiling 480.5 (kept); `defaultKb` 150 (a new route fails until it gets a measured budget); §3.9 numbers kept under `targets` (not read) |
| `scripts/ci/route-js.mjs` | `--propose <file>` (measured + 2 %, never edits the budgets file), `proposeBudgets`, markdown header says blocking/report-only |
| `tests/ci/route-js.spec.ts` (not owned; asserted the §3.9 budgets) | 17 tests: `--enforce` passes within budgets, `--propose` values and no write, repository budgets are measured ceilings above the framework root, consult = ceiling |
| `.github/workflows/ci.yml` | `build` job: `route-js.mjs --enforce --enforce-ceilings` (blocking); artefact uploaded on failure too (`!cancelled()` + `hashFiles`) |
| `docs/runbooks/performance.md` | rewritten: the three gates, what blocks, local commands with the lane offset, the LHCI budget rules, re-baselining route JS / LHCI / k6 |

## Decisions

| # | Decision |
|---|---|
| C4-1 | **k6 v1.8.3, not v2.4.0.** Both are older than two weeks; 1.x is the maintained line whose scripting API this script uses (k6 2.x changed it). Why (PR body): P1-41 load test, pre-approved in 15-PLAN 15-05. |
| C4-2 | **The Node tooling lives in `scripts/perf/`** (`k6-world.ts`, `k6-run.mjs`), not `perf/k6/`: `perf/**` is not in ESLint's ADR-0005 D4 tooling set, and adding it means editing `eslint.config.mjs` (an ADR-0005 exception change). `perf/k6/` holds only what k6 loads (journeys, lib, thresholds), which lints clean as app code. New files; no other lane owns them. |
| C4-3 | **Route-JS budgets are measured ceilings (D-5)**: measured + 2 %, generated by a script from the build's `route-js.json` (now `route-js.mjs --propose`), never hand-typed. Local build = the CI `build` job's env (no database), `npm run build` at `59104461`: framework root **129.5 kB**, consult 471.0 kB (CI baseline at 14-05 was 471.1). The consult keeps 480.5 (its ceiling). |
| C4-4 | **A new route fails `--enforce`** (it falls to `defaultKb` 150, below the framework root). Deliberate: every route gets a reviewed, measured budget. Consequence: C5's `/help` route needs a budget at merge (handoff H-1). |
| C4-5 | **LHCI: 3 runs per route, median, `assertMatrix`.** Login and Patients stay report-only; Today and the consult block. Budget rules: timings median x 1.10, script size x 1.05, CLS max(0.1, median + 0.02), fonts = measured (`BLOCKING_AUDITS`). `resource-summary:script:size` is the "recalibrate against the framework floor" budget: it is the transfer size Lighthouse sees, which includes the 129.5 kB root. |
| C4-6 | **Placeholders cannot run**: `buildLhciConfig` throws on a `null` budget, so the nightly `lhci` job fails (not passes) until phase 2 fills them. A baseline mode (`LHCI_BASELINE=1`) exists for the baselines only and is refused when `CI` is set. |
| C4-7 | **k6 calls server actions over HTTP** the way the browser does (POST to the page, `Next-Action: <id>`, `text/plain` JSON args, `Origin` = the server), ids resolved from the served build per run. A renamed or moved action fails the world step, never skips a journey. Each journey also needs `count>0` (an empty p95 would pass). |
| C4-8 | **Think times are a model**, not field RUM (no RUM exists before UAT): heartbeat = `HEARTBEAT_MS` (pinned by the spec), action intervals from the PO-13 pilot day. Recalibrate from `ops.rum_daily` after UAT week 1 (open item O-3). |
| C4-9 | Coverage thresholds (`vitest.shared.ts`) untouched (PR-2 owns them). |

## Checks (tool output)

Phase 1 runs the DB-free specs with a scratch Vitest config (`.cache/vitest.nodb.config.ts`, git-ignored, no global setup):
the repository config refuses to start without a stack, and no stack is allowed in phase 1. CI runs them under the normal
config.

| Command | Result |
|---|---|
| `npx vitest run --config .cache/vitest.nodb.config.ts tests/perf/k6-thresholds.spec.ts tests/ci/route-js.spec.ts tests/ci/lhci-config.spec.ts tests/ci/workflow-policy.spec.ts tests/ci/ci-parallel-gates.spec.ts tests/ops/drill-evidence-and-workflows.spec.ts tests/ci/doc-grep-gate.spec.ts` | `Test Files  7 passed (7)`, `Tests  177 passed (177)` |
| `npm run typecheck` | exit 0 |
| `npx eslint perf/k6 scripts/perf/k6-world.ts scripts/perf/k6-run.mjs scripts/ci/route-js.mjs scripts/perf/lhci-config.mjs tests/perf/k6-thresholds.spec.ts tests/ci/route-js.spec.ts tests/ci/lhci-config.spec.ts tests/e2e/perf/lhci.spec.ts` | exit 0 (0 errors, 0 warnings) |
| `node scripts/ci/workflow-policy.mjs` | `workflow-policy: PASS (8 workflow(s))` |
| `node scripts/ci/assert-no-doc-grep-tests.mjs` | `doc-grep: PASS (856 test files scanned; none reads docs/)` |
| CI-env `npm run build` then `node scripts/ci/route-js.mjs --enforce --enforce-ceilings` | `route-js: 49 route(s), 0 over budget (enforced)`, `route-js: ceiling /consultation/[id] 471.0 kB gz (ceiling 480.5) ok`, exit 0 |
| `node scripts/ci/route-js.mjs --propose …` vs the committed budgets | only `/consultation/[id]` differs (480.4 proposed, 480.5 kept = ceiling) |
| `scripts/ci/install-k6.sh` (twice) | `k6 v1.8.3 (commit/58bbfd8e48, go1.26.11, linux/amd64)`; second run reuses the verified install; `git check-ignore`: `.gitignore:84:/.cache/` |
| `k6 inspect -e BASE_URL=http://127.0.0.1:4000 -e WORLD_FILE=<synthetic 15-user file> perf/k6/journeys.js` | exit 0; 15 VUs, 10m0s, every threshold present, `maxRedirects: 0`, `blacklistIPs` the 8 blocks |
| k6 itself with a non-loopback BASE_URL (`https://staging.example.com`, `http://10.0.0.5:3100`, `http://127.0.0.1@example.com`, `http://127.0.0.1.nip.io:3100`) | each exit 107 `only a loopback http(s) base URL may be loaded … refused …` |
| a k6 script with `blacklistIPs: NON_LOOPBACK_IPV4` requesting 10.1.2.3, 192.168.0.1, 8.8.8.8, 126.0.0.1, 128.0.0.1, 127.0.0.1:1 | `error=ip is blacklisted` for the first five; 127.0.0.1:1 `dial: connection refused` (allowed, nothing listening) |
| `resolveActionIds(".next")` on the real build | `checkInVisit=780f16d8… collectPayment=402cc737… saveConsultationDraft=4049c5da… changePrescriptionAction=409561e4…` |

Not run in phase 1 (stack needed): `tests/config/env-boot.spec.ts` (2 cases call `npx supabase status`; unrelated to this
lane, they fail only for want of a stack), the LHCI Playwright spec, the k6 run.

## Fails-without records

Each guard removed temporarily, the spec run, the file restored (specs green again: `Tests  67 passed (67)`).

| # | Guard removed | Spec line that failed |
|---|---|---|
| FW1 | loopback refusal in `assertLoopbackBaseUrl` | `× loopback only (D-4) > refuses https://staging.example.com` (and every other refusal row) |
| FW2 | `126.0.0.0/8` from `NON_LOOPBACK_IPV4` | `× loopback only (D-4) > the k6 IP blacklist covers every IPv4 address except 127.0.0.0/8, with no overlap` |
| FW3 | the per-journey `count>0` threshold | `× k6Thresholds > turns the file into k6 thresholds: a p95 and at least one request per journey, the rates, no exhausted pool` |
| FW4 | the exact-journey check in `k6Thresholds` | `× k6Thresholds > refuses a file with a journey missing, an extra journey or a non-positive p95 (a missing threshold passes vacuously)` |
| FW5 | the worker (page) match in `resolveActionIds` | `× resolveActionIds (the served build's server-reference-manifest) > throws for a missing action, an action not served by the journey's page, and a duplicate (never skips a journey)` |
| FW6 | the placeholder-budget guard in `blockingRoutes` | `× buildLhciConfig > refuses a config while a blocking budget is a placeholder (null), naming the route and audit` |
| FW7 | the `error`-level guard on blocking budgets | `× buildLhciConfig > refuses a §3.9 target at error and a blocking budget at warn (a level slip never changes what blocks)` |
| FW8 | `--enforce` in `route-js.mjs` | `× route-js report > --enforce exits 1 naming the route over budget` |
| FW9 | the pinned tarball digest in `install-k6.sh` (a copy with `ASSET_SHA256="0000…"`) | `k6-v1.8.3-linux-amd64.tar.gz: FAILED`, `sha256sum: WARNING: 1 computed checksum did NOT match`, exit 1, nothing installed |

## Route JS: the gap to the §3.9 targets (for the release notes)

From the same build's `route-js.json` (47 of 49 routes over the targets; the framework root alone is 129.5 kB):

| Route | Total (kB gz) | §3.9 target (kB) | Over by (kB) |
|---|---|---|---|
| `/consultation/[id]` | 471.0 | 200 | 271.0 |
| `/patients/[id]/consent` | 394.6 | 150 | 244.6 |
| `/settings/integrations` | 393.3 | 150 | 243.3 |
| `/patients/[id]/documents` | 392.4 | 150 | 242.4 |
| `/settings/clinic` | 391.8 | 150 | 241.8 |
| `/schedule` | 391.5 | 150 | 241.5 |
| `/today` | 399.7 | 200 | 199.7 |
| `/login` | 296.2 | 150 | 146.2 |
| `/` | 375.0 | 200 | 175.0 |

Every dashboard route is 375-400 kB (the shared dashboard shell is about 245 kB route-specific); the full 49-row table is in
`scripts/ci/route-js-budgets.json` (budgets) and the CI `route-js` artefact. Under the targets: `/offline` 138.4,
`/platform-signed-out` 140.6.

## Open items

| # | Item |
|---|---|
| O-1 | LHCI blocking budgets are `null` placeholders: phase 2 fills them from three baseline runs. Until then the nightly `lhci` job fails by design (C4-6). |
| O-2 | The k6 run has not run end to end. The server-action protocol (headers, Flight parsing), rate limits on 15 concurrent users and the pool sizes are proven in phase 2; expect small fixes there. |
| O-3 | Think times are a model (C4-8); recalibrate from `ops.rum_daily` after UAT week 1. |
| O-4 | Phase 2 adds a spec that the repository LHCI config builds (no placeholder left); it would fail today by design, so it is not in phase 1. |
| O-5 | Login LCP / Consult LCP improvements (15-PLAN 15-05 step 2: "only if cheap"): decided in phase 2 after the baselines; otherwise budgets at measured + margin and the gap to 2.5 s goes in the release notes. |

## Handoffs to lead

| # | Handoff |
|---|---|
| H-1 | **C5's `/help` route** (new page under `app/(dashboard)/help/**`) has no route-JS budget and will fail `--enforce` (C4-4). After merging C5, on the merged tree: CI-env `npm run build`, `node scripts/ci/route-js.mjs --propose route-js-proposed.json`, copy the `/help` value into `routes` of `scripts/ci/route-js-budgets.json`. Any other lane adding a page needs the same. |
| H-2 | **C3's `restore-drill` nightly job**: C4 owns `nightly.yml`; add C3's snippet at merge and add the job to `report-failure.needs` (it now lists `k6`). |
| H-3 | **Release notes (C5, `docs/release-notes/v2.0.md`)**: the route-JS gap above and, after phase 2, the LHCI gap to the §3.9 LCP target, as known limitations. |
| H-4 | **PR body**: new CI binary k6 v1.8.3 (why: P1-41 load test, pre-approved in 15-PLAN 15-05; pinned + SHA-256 verified, nightly only, loopback only). |
| H-5 | Optional: a `perf:k6` npm script (`node scripts/perf/k6-run.mjs`) in `package.json` (not a C4 file). |

## PO actions

| # | Action | Runbook | Verify |
|---|---|---|---|
| PO-C4-1 | Approve the route-JS budgets as measured ceilings (47 of 49 routes over the §3.9 targets; D-5 makes them blocking at measured + 2 %; 06-07 R-5 says a budget change needs the PO) | `docs/runbooks/performance.md` §1 | CI `build` job green with `--enforce`; `route-js` artefact |
| PO-C4-2 | Approve the LHCI budgets for Today and the consult after phase 2 (three proposals attached) | `docs/runbooks/performance.md` §2-3 | nightly `lhci` green; `proposed-budgets.json` in the artefact |
| PO-C4-3 | Optional (15-PLAN D-4): a staging k6 run. Not tooling in this repository; nothing here targets staging. | `docs/runbooks/performance.md` §4 | n/a |

## Phase 2 plan (needs a stack slot; offset 900)

All from `/home/sid/clinicOS-wt-pr3-c4`. Evidence into `.planning/phases/15-production-readiness-uat-launch/evidence/c4/`.

```bash
cd /home/sid/clinicOS-wt-pr3-c4
npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor
npx supabase status                       # must show API on 127.0.0.1:55221
CLINICOS_LANE_PORT_OFFSET=900 npm run e2e:build
mkdir -p .planning/phases/15-production-readiness-uat-launch/evidence/c4

# 1. LHCI: three baseline runs (every route report-only; placeholders not read)
for i in 1 2 3; do
  CLINICOS_LANE_PORT_OFFSET=900 LHCI_BASELINE=1 npm run perf:lhci
  cp -r test-results/lhci .planning/phases/15-production-readiness-uat-launch/evidence/c4/lhci-baseline-$i
done
# 2. Take the budgets from the three proposed-budgets.json files (highest per audit unless an explained outlier), put them
#    in scripts/perf/lighthouserc.base.json assert.blocking.routes[].assertions and the run paths in `baseline`.
# 3. The blocking run must pass:
CLINICOS_LANE_PORT_OFFSET=900 npm run perf:lhci
cp -r test-results/lhci .planning/phases/15-production-readiness-uat-launch/evidence/c4/lhci-blocking
# 4. Add the spec "the repository LHCI config builds (no placeholder budget)" to tests/ci/lhci-config.spec.ts (O-4).

# 5. k6 at the PO-13 scale (smoke first, then the full 600 s run)
scripts/ci/install-k6.sh
CLINICOS_LANE_PORT_OFFSET=900 node scripts/perf/k6-run.mjs --out k6-out --duration 60
CLINICOS_LANE_PORT_OFFSET=900 node scripts/perf/k6-run.mjs --out k6-out
cp k6-out/summary.json k6-out/summary.md .planning/phases/15-production-readiness-uat-launch/evidence/c4/

# 6. Route JS on the merged tree if other lanes added pages (H-1):
#    CI-env npm run build; node scripts/ci/route-js.mjs --propose route-js-proposed.json

# 7. Lane specs under the real config, then stop the stack
CLINICOS_LANE_PORT_OFFSET=900 npx vitest run tests/perf/k6-thresholds.spec.ts tests/ci/route-js.spec.ts tests/ci/lhci-config.spec.ts tests/ci/workflow-policy.spec.ts tests/ci/ci-parallel-gates.spec.ts
npx supabase stop
```

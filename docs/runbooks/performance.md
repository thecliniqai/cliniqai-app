# Runbook: performance gates (route JS, Lighthouse CI, k6)

V2-06 plan 06-07 (P2-02, PWA-09, PWA_STRATEGY §3.9; rulings R-5, R-6) built the route-JS and Lighthouse reports as
**report-only**. V2-15 plan 15-05 (P1-41, PWA-09; 15-PLAN D-4, D-5) makes all three gates **blocking**:

| Gate | Where it runs | What blocks |
|---|---|---|
| Route JS | CI `build` job, every PR and push | any route over its measured budget; the consult over its ceiling |
| Lighthouse CI | nightly job `lhci` | the median of Today or the consult over one of its measured budgets |
| k6 load test | nightly job `k6` | a journey's p95 over 1500 ms, > 1 % failed requests, < 99 % checks, an exhausted data pool |

Everything here runs against the **loopback** e2e stack only. Nothing touches hosted Supabase, Vercel, staging or any
external service. A staging k6 run is an optional PO action (15-PLAN D-4), not a tool in this repository.

Locally, every command takes the lane's port offset when a lane stack is used: prefix it with
`CLINICOS_LANE_PORT_OFFSET=<offset>` (the e2e server is then `127.0.0.1:3100+offset`). Run `npm run stack:recycle`
before an evidence run.

## 1. Route JS (bundle budgets, blocking)

**What it measures.** First-load JavaScript per app route, gzip level 9, kB = 1024 bytes. The script is
`scripts/ci/route-js.mjs`. Next 16 no longer prints a First Load JS column, and Turbopack writes no
`app-build-manifest.json`, so the script reads the manifests the build does write:

- **Framework root** = `rootMainFiles` of `.next/build-manifest.json`. Every app route loads these files.
- **Route total** = the root plus every `entryJSFiles` list of the route's
  `.next/server/app/<route>/page_client-reference-manifest.js`: the root layout, the nested layouts, the page and
  Next's built-in boundaries. Each distinct file counts once.
- **Route-specific** = total minus the framework root. This is the part a screen's own code controls.

**The framework floor.** The root alone was **128.8 kB** on Next 16.4.6 (06-07) and is **129.5 kB** at 15-05. Every
budget is at least that. That is why the PWA_STRATEGY §3.9 targets (150 kB, 200 kB for Today and the consult) cannot be
the blocking numbers today: 47 of 49 routes are over them (V2-15 C4 lane notes list the gap for the release notes).

**Budgets (V2-15 D-5).** `scripts/ci/route-js-budgets.json`:

- `routes`: one budget per route = its measured total on the V2-15 tree + 2 %, rounded up to 0.1 kB. They are measured
  ceilings: a regression of more than 2 % on any route fails the build.
- `defaultKb` (150, the §3.9 target) applies to a route that is not listed. **A new route fails the build until a
  measured budget is added for it in the same PR**, with a reviewed reason.
- `ceilings`: the V2-14 no-regression cap on the consult (480.5 kB = 471.1 measured + 2 %, 14-PLAN D-7). It stays, and
  the consult's budget equals it.
- `targets`: the §3.9 numbers, kept for the record; the script does not read them.

**Where to read it.**

| Where | How |
|---|---|
| CI, every PR | `build` job: the table in the job summary, and the artifact `route-js` (`route-js.json`, `route-js.md`; 14 days; uploaded on failure too) |
| Locally | `npm run build` with the CI env (below), then `node scripts/ci/route-js.mjs --enforce --enforce-ceilings --out <dir>` |
| M0 report | `npm run e2e:baseline` writes the same numbers into section 3 of the M0 README |

The CI build needs no database. The same build locally (the `build` job's env, loopback URL, placeholder key):

```bash
NODE_ENV=production APP_ENV=ci NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321 \
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=ci-build-placeholder-not-a-key NEXT_PUBLIC_APP_URL=http://127.0.0.1:3000 \
  MESSAGING_PROVIDER=dev npm run build
node scripts/ci/route-js.mjs --enforce --enforce-ceilings --out route-js
```

**Exit codes.** 0 = within every budget (or report-only without `--enforce`). 1 = `--enforce` and a route is over its
budget, or `--enforce-ceilings` and a ceiling is broken or names a route the build does not have. 2 = a manifest or a
chunk it names is missing or unreadable; the message names the file. A broken build never reports as small.

**Method difference to M0.** The M0 baseline (V2-02, Next 15 on webpack) summed `app-build-manifest.json` page +
enclosing layout chunks. The Turbopack numbers are not comparable 1:1 with it. The report header says so.

**When the gate fails.**

1. Read the job summary: the route, its total and its budget.
2. If the growth is a mistake (a heavy import pulled into a shared layout, a server-only module bundled for the client),
   fix the code. That is the normal outcome.
3. If the growth is intended (a new feature on that route), re-baseline (below) in the same PR and say why in the PR
   body. A reviewer approves the new number. Never raise a budget only to make a build pass.

**Re-baseline.** On the PR's tree, run the CI build above, then:

```bash
node scripts/ci/route-js.mjs --propose route-js-proposed.json
```

It writes each route's measured total + 2 % (rounded up to 0.1 kB) and the framework root; it never edits the budgets
file. Copy the changed routes into `routes` in `scripts/ci/route-js-budgets.json` and update its `$comment` (tree SHA and
framework root). The consult's ceiling changes only with its own reviewed reason (14-PLAN D-7).

## 2. Lighthouse CI (Today and the consult blocking)

**What it measures.** Lighthouse 12.6.1 (through `@lhci/cli` 0.15.1, devDependency, nightly only) on four routes:

| Route | Session | Assertions |
|---|---|---|
| Login `/login` | signed out | §3.9 targets, `warn` (report-only) |
| Today `/today` | owner | §3.9 targets `warn` + **measured budgets `error` (blocking)** |
| Patients `/patients` | owner | §3.9 targets, `warn` (report-only) |
| Consult `/consultation/<run visit>` | doctor | §3.9 targets `warn` + **measured budgets `error` (blocking)** |

Lighthouse's mobile defaults: Moto G Power emulation, simulated slow 4G, 4× CPU. **Three runs per route; every assertion
is on the median** (`aggregationMethod: "median"`). The §3.9 targets are LCP ≤ 2.5 s, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font
files.

**Budgets (V2-15 D-5).** `assert.blocking.routes` in `scripts/perf/lighthouserc.base.json`, one entry per blocking route
(a `^…$` pattern on the run's final URL and its budgets, all `error`):

| Audit | Budget rule (from the median of three baseline runs) |
|---|---|
| `largest-contentful-paint` | median × 1.10, rounded up to 50 ms |
| `total-blocking-time` | median × 1.25, rounded up to 10 ms (the noisiest audit: Today's three baseline medians were 2269, 822 and 1093 ms) |
| `cumulative-layout-shift` | max(0.1, median + 0.02), rounded up to 0.01 |
| `resource-summary:script:size` | median × 1.05, rounded up to 1 kB (the transfer size; recalibrated against the framework floor, §1) |
| `resource-summary:font:count` | the measured count |

The rules live in `BLOCKING_AUDITS` / `proposeBudgets` (`scripts/perf/lhci-config.mjs`). A `null` budget is a placeholder
and `buildLhciConfig` refuses to build a config while one is left, so an unset budget never runs as "pass". A §3.9
target at `error`, or a budget at `warn`, is refused too.

**How it runs.** `tests/e2e/perf/lhci.spec.ts` in the Playwright project `perf-lhci`. Running inside the e2e run gives it
the guarded server on 127.0.0.1:3100, the run's synthetic seed and the signed-in storage states. Each run group gets its
config from `scripts/perf/lhci-config.mjs` (base: `scripts/perf/lighthouserc.base.json`):

- only loopback URLs; anything else throws;
- Lighthouse drives Playwright's own Chromium;
- Chrome runs with `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"`, so no request leaves
  the machine, Chrome's own background requests included;
- results go to `upload.target: "filesystem"` only, never Google's temporary public storage;
- a signed-in group runs in a Chrome the spec starts itself (same binary, same resolver lockdown, DevTools on a loopback
  port, a throwaway profile) with the role's session in the browser's **cookie jar**; Lighthouse attaches to it
  (`settings.port`). A `Cookie` header (`extraHeaders`) reaches page requests only: the app's workers then fetched
  without the session, got 401 and the shell signed the page out mid-measurement (V2-15 phase 2, baseline run 3);
- the assertions are an `assertMatrix`: the targets on every non-blocking route, targets + budgets on each blocking route.

The config files and Lighthouse's working directory sit under the test's output directory and are deleted after the run.
`lhci` gets an explicit minimal environment (`PATH`, `HOME`, `TMPDIR`, `LANG`, `CI`).

**The scrub (the repository and its artifacts are public).** Lighthouse copies `extraHeaders` into every report,
including the JSON embedded in the HTML report. After `upload`, the spec rewrites every `.json`/`.html` file under
`test-results/lhci/`: it removes `configSettings.extraHeaders`, redacts `Cookie`/`Authorization` values, replaces any copy
of a session value with `[REDACTED]`, then asserts that no report contains a cookie value.

**When the spec fails.**

- **A blocking budget** (the median of Today or the consult over one of its budgets). The failure is raised last, after
  the reports, `summary.md` and `proposed-budgets.json` are written, so the artifact shows the numbers.
- A tool error or a broken measurement: a missing report, fewer than three runs of a route, a Lighthouse runtime error, a
  signed-in route that ended on another URL (the cookie did not authenticate), an off-machine request that got an answer,
  or a session value left in a report.

**Known effect of the lockdown.** Turnstile's script on `/login` cannot load (its host resolves to nothing). The login
score is measured without the widget, and the summary says so.

**Where to read it.**

| Where | How |
|---|---|
| Nightly (`lane == nightly`) | job `lhci`: the table in the job summary (medians, blocking yes/no, over budget, warnings); artifact `lhci` (scrubbed reports of every run, `manifest.json`, `assertion-results.json`, `summary.json`, `summary.md`, `proposed-budgets.json`; 30 days) |
| Locally | `CLINICOS_LANE_PORT_OFFSET=<offset> npm run e2e:build`, then `CLINICOS_LANE_PORT_OFFSET=<offset> LHCI_NO_SANDBOX=1 npm run perf:lhci` (`LHCI_NO_SANDBOX=1` on hosts whose AppArmor blocks Chrome's sandbox, e.g. the Ubuntu dev VM; CI sets it through `CI`); read `test-results/lhci/summary.md` and open the `*.report.html` files |

## 3. Re-baselining the Lighthouse budgets

Do this when a budget is first set (V2-15 phase 2), after an intended change to Today or the consult, or when the
Lighthouse/Chromium version changes. Never in CI (the spec refuses `LHCI_BASELINE` when `CI` is set).

1. `npm run stack:recycle`, then on the tree to baseline:
   `CLINICOS_LANE_PORT_OFFSET=<offset> npm run e2e:build`.
2. Three baseline runs, each a full `perf:lhci` in baseline mode (every route report-only; the budgets are not read):

   ```bash
   for i in 1 2 3; do
     CLINICOS_LANE_PORT_OFFSET=<offset> LHCI_BASELINE=1 LHCI_NO_SANDBOX=1 npm run perf:lhci
     cp -r test-results/lhci <evidence-dir>/lhci-baseline-$i
   done
   ```

   Each run is itself three Lighthouse runs per route, so the budgets come from 9 measurements per route.
3. Each run writes `proposed-budgets.json` (medians and the budgets they give, by the rules in §2). Each budget is the
   highest of the three runs' proposals per audit (the most tolerant), unless one run is an outlier you can explain;
   record the choice. Write them into `assert.blocking.routes[].assertions` and the runs' medians into `baseline` with a
   script over the three files (never by hand).
4. Run `CLINICOS_LANE_PORT_OFFSET=<offset> LHCI_NO_SANDBOX=1 npm run perf:lhci` once more without `LHCI_BASELINE`: it
   must pass.
5. **After the first nightly on GitHub**: the V2-15 budgets come from the dev VM. TBT depends on the CPU; if the runner's
   medians are higher, re-baseline from the nightly artefact's `proposed-budgets.json` (three nightlies) with PO approval.
6. The budget change goes in a PR with the three proposals attached; a budget change needs the PO (06-07 R-5, 15-PLAN D-5).

## 4. k6 load test (nightly, blocking)

**What it measures.** The pilot clinic day at the PO-13 scale: **5 clinics × 3 users** (receptionist, doctor, nurse), one
k6 VU per user, for 600 s against the local e2e server (`perf/k6/journeys.js`). Every user beats every 12 s (the app's
`HEARTBEAT_MS`) and re-reads Today when the queue or schedule version moved, as the live client does:

| Journey (tag) | Request | Who |
|---|---|---|
| `heartbeat` | `GET /api/live/state` | everyone, every 12 s |
| `board` | `GET /api/today/board?mode=<front/doctor/triage>` | everyone, on a version change and after their own save |
| `check_in` | server action `checkInVisit` (POST `/today`) | receptionist, every 45-75 s |
| `payment` | server action `collectPayment` (POST `/today`) | receptionist, every 60-120 s |
| `consult_save` | server action `saveConsultationDraft` (POST `/consultation/<id>`) | doctor, every 15-30 s, 3 per patient |
| `rx_add` | server action `changePrescriptionAction` (POST `/consultation/<id>`) | doctor, 1 per patient |

The model, the scale and the thresholds are in `perf/k6/thresholds.json`: **p95 < 1500 ms for every journey**
(TEST_STRATEGY §8 item 8), at least one request per journey, failed requests < 1 %, checks > 99 % (each action must answer
`ok: true`), and `pool_exhausted == 0` (a user that ran out of seeded visits). The think times are a model of the PO-13
pilot day; recalibrate them from `ops.rum_daily` after the first UAT week.

**How it runs.** `scripts/perf/k6-run.mjs`:

1. refuses unless the target is `127.0.0.1:3100+offset` and the k6 binary is the pinned one;
2. starts the guarded e2e server (`tests/e2e/support/serve.ts`) and waits for `/api/health`;
3. `scripts/perf/k6-world.ts login` seeds the synthetic world on the local stack (5 clinics; per clinic 30 booked visits, 20
   completed visits to bill, 20 visits with the doctor), signs the 15 users in with @supabase/ssr, checks each session
   opens `/today`, resolves the four server actions' ids from the served build, and writes `.cache/k6-run/world.json`
   (mode 0600; Cookie headers; never uploaded, deleted at cleanup);
4. runs k6 with `BASE_URL` and `WORLD_FILE`; `journeys.js` refuses a non-loopback `BASE_URL`, follows no redirect,
   blacklists every non-loopback IPv4 address and sends no usage report;
5. always runs `k6-world.ts cleanup` (teardown with the cross-tenant leak check) and stops the server.

**k6 binary.** `scripts/ci/install-k6.sh` installs k6 v1.8.3 (linux-amd64) into `.cache/k6-bin/` (git-ignored), verified
against a pinned SHA-256 and the release's pinned checksums file. Upgrade: a release at least two weeks old, digests from
`gh api repos/grafana/k6/releases/tags/<tag>`, all three values in one reviewed PR. k6 2.x changes the scripting API and is
not adopted.

**Run it locally.**

```bash
scripts/ci/install-k6.sh
npm run stack:recycle
CLINICOS_LANE_PORT_OFFSET=<offset> npm run e2e:build
CLINICOS_LANE_PORT_OFFSET=<offset> node scripts/perf/k6-run.mjs --out test-results/k6
# a short smoke while developing the script (not evidence; refused in CI):
CLINICOS_LANE_PORT_OFFSET=<offset> node scripts/perf/k6-run.mjs --out test-results/k6 --duration 60
```

Read `test-results/k6/summary.md` (per journey: requests, p95, threshold, status). Exit 0 = pass, 99 = a threshold failed, 2 = the
server, the world or k6 could not run.

**Where to read it.** Nightly job `k6`: the table in the job summary; artifact `k6` (`summary.json`, `summary.md`; 30
days). A failure opens or updates the "Nightly failing" issue (`report-failure`).

**When it fails.** A p95 over target: open the artifact, find the journey, and reproduce locally with the same build; the
server's `Server-Timing` headers and `npm run perf:db-top` point at the slow query. A failed check: an action answered
`ok: false` or not 200; rerun with `--duration 60` and read the server log. An exhausted pool: the model consumes more than
`seed` provides; raise the seed in `thresholds.json` (the spec checks the seed covers the model's fastest rates).
A retried or flaky nightly is a defect: root-cause it.

**Re-baselining k6.** The thresholds are product targets (TEST_STRATEGY), not measurements: they change only with the
PO's decision. The load model (think times, seed) changes with UAT evidence, in a reviewed PR that also updates
`tests/perf/k6-thresholds.spec.ts` where it pins a number.

# V2-14 notes

Execution notes for `14-PLAN.md`. Lane 14a (branch `v2/phase-14a-headers-scanners`): plans 14-01 and 14-02, the parts
that need no migration. CTO authority delegated by the PO (deadline 6 Dec 2026); CTO-1 accepted: ZAP against the local
e2e server only (CI), the PO runs a `curl -I` header check on staging (14-P3).

## DECISIONS

Small decisions taken in lane 14a. Each one is reversible in a follow-up PR.

| # | Decision | Why |
|---|---|---|
| D-14a-1 | The CSP is **enforced** from the first PR, not shipped Report-Only first. The violation collector is in the shared e2e fixture (`tests/e2e/fixtures.ts`): every PR-lane test, on every device project, fails if any page reports a `securitypolicyviolation`. | The plan's Report-Only tracer exists to find violations before enforcing; the fixture finds them the same way (the event fires in both modes) on the whole lane at once, and an enforced policy is what ships. CI is the oracle. |
| D-14a-2 | `style-src 'self' 'unsafe-inline'` (no style nonce). | React server-renders `style="…"` attributes; a nonce cannot cover attributes, and with a nonce present browsers ignore `'unsafe-inline'`, which would break every inline style. Style injection is a far smaller risk than script injection; scripts stay nonce-only with `'strict-dynamic'`. |
| D-14a-3 | Every page renders per request (`await connection()` in `app/layout.tsx`); `/offline` loses `force-static`. | A nonce can only reach the scripts of a page rendered for that request. Four pages were static (`/login`, `/forgot-password`, `/offline`, the 404); none reads data. The service worker still precaches one `/offline` copy with its scripts stripped (no nonce needed offline). |
| D-14a-4 | No `/api/csp-report` endpoint in this lane (no `report-to`/`report-uri`). | A new unauthenticated POST route needs a guard-manifest category, its DB-backed legs and a rate limiter: 14-03/14-05 scope. The e2e collector covers the PR lane meanwhile. Forward item F-1. |
| D-14a-5 | Page headers come from `proxy.ts` (per request: CSP, Referrer-Policy, Permissions-Policy, COOP, X-Frame-Options, `no-store` on token pages); HSTS and nosniff from `next.config.ts` for every path (static assets included). `/api/**` and `/sw.js` get no page CSP (their own headers). | One place per kind of header; route handlers serve JSON and PDFs (the receipt PDF is framed by the app, so `/api` cannot carry `frame-ancestors 'none'`). |
| D-14a-6 | Camera allowed only on `/consultation/*` and `/patients/*` (the report upload's `<input capture>`); microphone, geolocation, USB and payment off elsewhere; payment and `same-origin-allow-popups` only on the billing pages. | Plan 14-01 step 3. No page uses `getUserMedia` today; the scribe (V2-12) widens `microphone` on the consult when it ships. |
| D-14a-7 | Semgrep: custom rules one per file in `semgrep/rules/`, fixtures in `lint-fixtures/semgrep/` checked by `semgrep --test` in CI; community packs from the registry (download only, `--metrics=off`). Any ERROR finding blocks; exceptions are `nosemgrep: <rule> -- <reason>` comments at the line. `lint-fixtures/semgrep` is excluded from `tsconfig.json` (the fixtures are deliberately broken code). | Plan D-2; a reviewed, greppable exception at the line beats a central ignore list. |
| D-14a-8 | `admin-query-without-tenant` does not flag primary-key reads (`.eq("id", …)`): a job or event that names its row reads that row and then its tenant. | The rule's target (SEC-05) is unscoped list reads; flagging every id lookup would bury it in `nosemgrep` comments. |
| D-14a-9 | OSV-Scanner blocks on **production** dependencies only (the `npm audit --omit=dev` scope), high/critical with a fix, honouring the same expiring allowlist (`.github/audit-allowlist.json`); malicious-package (`MAL-`) entries block in any scope; dev-only and unfixed findings are reported in the step summary. | Dev tools run in CI only, never in the shipped app; one waiver list for both SCA gates. Today: 2 production highs, both already waived (zod 3, jsondiffpatch; owner V2-12 P1-19); dev criticals/highs (tinypool, basic-ftp, extract-zip, tmp) go to 14-TRIAGE.md. |
| D-14a-10 | ZAP runs in its own CI job `zap` (not one of the five required checks): unauthenticated baseline, two-minute spider, against the `e2e:build` output on 127.0.0.1:3100 with the loopback stack; High blocks (`scripts/security/zap-gate.mjs`). The authenticated baselines (receptionist, owner contexts) and the nightly run are not in this lane. | Keeps the e2e job inside its 95-minute budget and the required-check names unchanged. Forward item F-2. |
| D-14a-11 | `supabase db lint --fail-on error` and `supabase db advisors --type security --fail-on error` in the `test` job, after the migrations are checked. | SVP §2 "Supabase DB lint, block on security lints": splinter's security lints are the CLI's `db advisors`; `db lint` is plpgsql_check. Warnings are printed for triage. |
| D-14a-12 | Scanner artefacts (`security-scans`, `zap-baseline`) are kept 90 days, the Actions maximum without a repository setting; the 1-year evidence copy (SVP §11) is the phase evidence bundle at close. | Forward item F-3. |
| D-14a-13 | SBOM (`npm sbom`, CycloneDX, production) is a CI artefact; the licence check reads it at triage (report only) instead of adding `license-checker`. | No new dependency (CLAUDE.md); no licence policy beyond the CDCI review exists yet. |
| D-14a-14 | Upload hardening (plan D-8): a declared `content-length` above 4.5 MB on an upload page is refused (413) before any session work, signed in or not. Unsized bodies there still need a session (09B-06a). | Closes the "buffered towards the 4 MB action limit" residual for requests that cannot succeed. |
| D-14a-15 | P2-06 filter inputs: `/api/v1/visits` `start_date`/`end_date` must be ISO dates or instants (`isIsoDateParam`) before they reach `.or()`; the receipt lookup checks its id inside `compileReceiptPayload` (both the route and the public share path). Every remaining interpolated `.or()` carries a `nosemgrep` naming its validation. | The Semgrep rule found the v1 dates unvalidated (tenant-scoped by `.eq("tenant_id")`, so no cross-tenant read: Low). |
| D-14a-16 | After merging V2-10, 12A and 12B: the policy needs no new source. The 12B scribe is typed text sent by a server action (no `getUserMedia`, no audio, no browser call to an AI provider: providers are server-side only), so `microphone=()` and `connect-src` stay as they are; `/settings/ai` and the consult's AI panels are same-origin. 12A's `/api/v1/*` routes are route handlers (no page policy; `/api/v1/docs` keeps its own CSP + SRI). The e2e zero-violation fixture covers the 12A/12B specs. 12A removed `/api/v1/visits`, so SEC-14-001's route check went with it; `isIsoDateParam` stays for the next date filter. | Plan 14-01 step 2 (CSP per surface); re-checked on the merged tree |
| D-14a-17 | zod 4 (in the client since 12A/12B) probes `new Function("")` when it builds its first object schema; the nonce CSP blocks and reports it (CI 46312084670, sign-in). `instrumentation-client.ts` (loaded by Next before any app module) sets zod's documented `jitless` switch; a first try with an inline head script lost a race to warm async chunks (CI 46312903848, dashboard not-found). `'unsafe-eval'` stays out. | The e2e fixture caught it on the first merged run; zod skips the probe and the eval fast path when `jitless` is set (checked on a local build: 0 violations, Chromium and WebKit) |
| D-14a-18 | `supabase db lint` runs through `scripts/ci/db-lint-gate.mjs` with an exact allowlist (`scripts/ci/db-lint-allowlist.json`: function + SQLSTATE + message + reason; stale entries fail). First entry: V2-13's `private.ret_clinical_files_horizon` uses a temp table it creates itself, which plpgsql_check cannot see (CI 46590289486). | A static checker's known blind spot needs a reviewed, self-expiring exception, not a weaker gate; the alternative (a `plpgsql_check_pragma` in the function) is a V2-13 migration change, noted for 14-05 |
| D-14a-19 | `/settings/plan` (13B, opens the Razorpay checkout through `billing-actions`) joins the billing pages: Razorpay `connect-src`/`frame-src`, `payment=(self …)`, `same-origin-allow-popups`. The checkout script is injected by the nonce'd bundle (`strict-dynamic`). The e2e lane runs the fake provider, so the live checkout under CSP stays F-4. | Found when merging 13b-ii |

## Adversarial review (lane 14a, one fix round)

Opus reviewer, fresh context, read-only, on dfbf7550: 0 Critical, 0 High, 5 Medium, 11 Low, 5 Info.

| Finding | Disposition |
|---|---|
| M1 `/SW.JS` case variant: unit spec and e2e spec disagreed | Fixed: `/api` and `/sw.js` compared case-sensitively (as Next routes); case variants are HTML pages and get the page policy |
| M2 `/api/v1/docs` HTML under `/api` with no CSP, CDN script without SRI | Fixed: SRI `integrity` + its own CSP and `X-Frame-Options: DENY` (route off by default, PO-16) |
| M3 OSV gate treated `devOptional` (installed in production) as dev | Fixed + fixture test |
| M4 `admin-query-without-tenant` scope missed `/api/v1/**`; id-keyed exemption broad; no update/delete | `/api/v1/**` added (0 findings). The id exemption stays (D-14a-8); update/delete/upsert patterns and the rest of the ADR-0005 list → F-6 |
| M5 Semgrep gate: only `ERROR` blocked; scan errors ignored | Fixed: blocks ERROR/CRITICAL/HIGH, prints scan errors, fails under 500 scanned files |
| L4 OSV gate fail-open edges | Fixed: no-groups report exits 2; worst rating across a group's advisories; fix if any advisory has one |
| L5 SW offline copy had no CSP | Fixed: `script-src 'none'` CSP, XFO, nosniff on the stored copy |
| L7 `/api` PDFs frameable by any origin | Fixed: `X-Frame-Options: SAMEORIGIN` on `/api/:path*` |
| L10 no route-level test for the v1 date check | Fixed: tests/api/v1-error-texts.spec.ts case |
| I3 stray indent | Fixed |
| ZAP 10037 `X-Powered-By` | Fixed: `poweredByHeader: false` |
| L1, L2, L3 Semgrep rules narrower than their targets (variable `.or()` args, `tenantId` params, variable RPC names) | F-6 |
| L6 404 HTML of matcher-excluded paths has no page CSP | Accepted (no reflection; static, PHI-free); F-5 |
| L8 community packs unpinned | Accepted: blocking stays (they found 0 today); a red PR from a pack update is triaged like any finding; vendoring → F-7 |
| L9 ZAP gate "reached the server" check weak; job not required | F-2 |
| L11 violation collector only on the fixture context | F-5 |
| I1, I2, I4, I5 | I4 verified in CI (11/11 rule tests); I5 (HSTS preload) is PO-action 14-P3; I1 → F-4 |

## Forward items (not in lane 14a)

| # | Item | Owner |
|---|---|---|
| F-1 | `/api/csp-report` (rate-limited, no query stored, `ops.error_events`) + `report-to` in the policy | 14-03 / 14-05 |
| F-2 | ZAP authenticated baselines (receptionist, owner contexts) and the nightly run blocking on High; `tests/fixtures/security-seed.ts` | 14-03 |
| F-3 | 1-year retention of scanner reports: copy SARIF/JSON into the phase evidence at close | 14 close |
| F-4 | The Razorpay checkout is not wired into the client yet; when it is, re-check `script-src` (strict-dynamic loader) and the popup flow under COOP on the billing pages | V2-13 owner |
| F-5 | Header spec over the full guard-manifest route list (today: page, token page, `/api`, worker variants, signed-in pages); CSP collector on contexts made outside the fixture | 14-03 |
| F-6 | Semgrep rule widening: `.or($VAR)` with taint, destructured/`tenantId` action params, variable RPC names and table writes for billing, update/delete in service-role modules | 14-05 |
| F-7 | Vendor a reviewed snapshot of the Semgrep community packs | 14-05 |

## PR-2 V2-14 close (batch)

Branch `v2/phase-14-close` (PR into `feature/v2`), on top of 14a (PR #22) and PR-1 (000200). The batch lead is Claude under the CTO
delegation; the PO approves G5.

### Lane structure

Five lanes ran in parallel worktrees, each with its own local stack at a port offset (lane stacks at offsets 500-900, never 0, so
the default stack stayed free). Notes per lane are in `lanes/`.

| Lane | Scope | Notes |
|---|---|---|
| B1 | Generated authZ matrix (access level `none`, all CLQ-19 role sets, platform surface, `billing_internal` sweep) | `lanes/14-B1-NOTES.md` |
| B2 | Abuse suite (webhook forgery, coupons, refunds, AI gating and prompt injection, no AI purchase) and authenticated ZAP nightly | `lanes/14-B2-NOTES.md` |
| B3 | DB fixes: migrations 000201 and 000202, registries | `lanes/14-B3-NOTES.md` |
| B4 | App hardening: `/api/csp-report`, header spec, Semgrep widening and vendored packs, limiters, Dependabot cooldown | `lanes/14-B4-NOTES.md` |
| B5 | Auth verification (D-9 liveness, D5 baseline, deadlock, Today `max_rows`, S-10, invite resend) and triage rows SEC-14-019..036 | `lanes/14-B5-NOTES.md` |
| Integration, fix round | Merge on the lead stack (000203), then 000204 for the adversarial review, coverage gate, route ceiling | `lanes/14-INTEGRATION-NOTES.md`, `lanes/14-FIXROUND-NOTES.md` |

### Batch decisions (lead and lanes)

| # | Decision | Why |
|---|---|---|
| D-15-1 | The authZ matrix extends the existing generator (`scripts/gen-authz-pgtap.ts`, source `tests/authz/table-matrix.ts`) instead of the new files the plan named (D-B1-1). | The SQL was already generated from one source; moving it would churn every importer for no coverage gain. |
| D-15-2 | Every matrix principal gets an `auth.sessions` row and `session_id` in its claims, plus revoked-session cells (I-2, B3-14). | D-9 session liveness in the database means claims without a live session are refused. |
| D-15-3 | D-9 scope: `private.assert_session_live()` raises `SESSION_REVOKED` only when there is a user and the session is not live; `private.recent_auth_ok` asks `session_is_live()` at both levels (B3-11). | One change covers every recent-auth command; a call without a user keeps its own actor-check answer. |
| D-15-4 | The invite resend cap uses `invitations.token_version` (`token_version > 3` raises RATE_LIMITED) (B3-12). | No new column, limiter bucket or action change; it holds for direct RPC calls. |
| D-15-5 | `/api/csp-report` reuses the `public.token_ip` policy (30 a minute, own key space `csp-report:<address>`, fail closed) (B4-2). | No SQL, no shared budget with token pages. |
| D-15-6 | Coverage is enforced in the merged CI `test` job by `coverage-summary.mjs --enforce` (80 % lines / 70 % branches per domain, a domain with no matched files fails, a missing summary fails). Deviation from 14-PLAN D-5, which said "thresholds in `vitest.config.ts`". | Per-shard thresholds would fail falsely: each shard sees only part of the code. Floors are unchanged. |
| D-15-7 | Consult route-JS ceiling `/consultation/[id]` = 480.5 kB gzip, enforced by `--enforce-ceilings` (fails over the ceiling or when the route is missing from the build). Budgets for other routes stay report-only until V2-15. | D-7: block growth now; cuts later. |
| D-15-8 | ADV-01/02: `REVOKE UPDATE` on `patients` and `tenants`, then column grants for what the app writes, plus BEFORE UPDATE lifecycle guard triggers as a second layer (000204). | Control plus defence in depth; the grants mirror today's writers, and a new editable column needs a grant with its feature. |
| D-15-9 | ADV-03 is fixed in `public.ops_ingest_error` (CSP fingerprints get their own cap and counter); ADV-04 revokes EXECUTE from PUBLIC and anon on five `private.*` functions; ADV-05 pins the vendored hashes in the script. | Cheapest correct place for each. |
| D-15-10 | The vitest worker RPC timeout (`Errors 1 error`, exit 1 with all tests passing) was measured, not guessed: the longest event-loop stall was 74.5 s in `backup-roundtrip-db.spec.ts` (`spawnSync`); the lint-gate hypothesis was ruled out. Long child processes in specs now run async. | birpc's 60 s timer fires on a loop that never turns. |
| D-15-11 | A parity-fixture leftover (the diagnosis parity spec left global fixtures) broke pgTAP on a shared stack; the spec now removes its fixtures. | Found in the re-check round. |
| D-15-12 | SEC-14-B3-06 / SEC-14-035: Vault least privilege is not revocable from a migration (grants come from `supabase_admin`); recorded as a proposed risk acceptance, not changed. | B3-9. |

### Forward items still open

| # | Item | Owner |
|---|---|---|
| F-5b | L11: the CSP violation collector covers only the fixture context; 16 specs open `browser.newContext()`. Proposal: a test-scoped auto fixture wrapping `browser.newContext`. | V2-15 e2e |
| F-6b | Upsert coverage in the `admin-write-without-tenant` rule (update and delete are covered). | V2-15 |
| F-7b | p/secrets is not vendored: its rule file trips gitleaks (private-key example, slack-webhook-url example). Needs a gitleaks path allowlist for `semgrep/vendor/secrets.yml`, which the PO must approve. Until then CI reads p/secrets from the registry. | PO, then V2-15 |
| F-8 | D-7 cheap consult cuts were not done: the ceiling is enforced, the bundle was not reduced. | V2-15 |
| F-3 | SARIF retention (1 year): done at close by the lead (copy into the phase evidence); not part of this notes commit. | lead |
| F-9 | `/offline` re-purge, NEW-01 audit trigger, `regprocedure` column, dev-dependency highs: see `docs/v2/RISK_REGISTER.md` RR-11, RR-14, RR-16, RR-17. | PO / V2-15 |

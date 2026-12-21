# 14-B4 App-side hardening (PR-2, V2-14 close)

Branch `v2/phase-14-close-b4`, lane stack offset 800 (`clinicospr2b4`). No migration added.

## Decisions

| # | Decision |
|---|---|
| B4-1 | `/api/csp-report` stores a closed vocabulary, not URLs: `error_name` `csp.<directive>` (21 CSP3 names, else `csp.other`), `route_path` the route PATTERN of the document path (`/r/<token>` → `/r/[token]`), `message` `blocked <class>` (keyword, `self`, an origin the policy itself names, else `cross-origin`), `error_code` `CSP_VIOLATION`, `route_type` `render`. Referrer, sample, source file and policy text are never read. Stronger than "strip the query": no path segment (tokens, ids) is stored either. |
| B4-2 | Limiter: existing `public.token_ip` (60 s, 30, ip, fail closed) in its own key space `csp-report:<address>` (HMAC'd like any address), so no SQL and no shared budget with the token pages. 30/min: a page with a real violation posts a handful of reports per load; the sink de-duplicates the rest. The route test proves the 31st is refused (not "the 6th": that was the spec's placeholder for "whatever policy you define"). |
| B4-3 | Order: content type (415) and declared size (413) before any DB call; then the limiter; then a streamed, bounded read (16 kB, 413); then parse (400). At most 10 violations per request. Per instance at most 50 distinct events a day, repeats within 60 s not re-sent (`admitCspEvent`), then the sink's own flood bound. 204 empty `private, no-store`; error bodies fixed. |
| B4-4 | `/api/csp-report` is a proxy SESSIONLESS path (no Auth round trip, no cookie written). Policy: `report-uri /api/csp-report; report-to csp` + `Reporting-Endpoints: csp="/api/csp-report"` on every page (relative URL). |
| B4-5 | Guard manifest: new kind `csp-report` (legs in `tests/security/guard/engine.ts#cspReportRouteLegs`: both formats signed out and with a member session 204, wrong type 415, malformed/unknown 400, oversize body and declared length 413, nothing echoed, no request-client access, no cookie, no-store). Route row `rateLimit: "public.token_ip"`, added to `D14_RATE_LIMITED_ROUTES`; `rate-limit-guard.spec.ts` fills the `csp-report:` key. `RouteCall.raw` added to the engine for non-JSON bodies. |
| B4-6 | F-5: `tests/security/csp-headers.spec.ts` derives the route list from `ROUTE_GUARDS` (49 methods) and the page list from `SERVER_ROUTE_PATTERNS` minus handler paths; each with its upper-case variant; plus `/sw.js`, `/SW.JS`, `/Sw.Js`. `/API/V1/...` variants are the proxy's own empty 404 (switch check on the normalised path): no document, accepted. `/auth/signout` (the only non-/api handler besides `/sw.js`) gets the page set. |
| B4-7 | L11 (CSP collector only on the fixture context): NOT done. 16 specs open `browser.newContext()`; wrapping it needs a full PR-lane run on three devices to validate. Proposed: a test-scoped auto fixture that wraps `browser.newContext` to call `recordCspViolations` into the same list. Backlog (owner: V2-15 e2e work). |
| B4-8 | F-6 rules: new `postgrest-or-tainted` (taint: template, concatenation or `.join()` reaching `.or()`, incl. a concatenation inside the call), new `admin-write-without-tenant` (update/delete in the service-role modules; tenant, `id` eq/in or match exempt); widened `server-action-override-param` (`tenantId`/`tenant_id`/`tenant`/`actorId`/`userId` params and destructured names) and `billing-state-from-request` (request-chosen RPC name, variable RPC name with request args, direct insert/update/upsert of subscription-state tables; `billing_profiles` deliberately excluded: owner input by design). Upsert in service-role modules not covered (tenant is in the row, not a filter). |
| B4-9 | F-7: p/typescript, p/react, p/nextjs, p/owasp-top-ten vendored under `semgrep/vendor/` (header: source, date 2026-12-12, sha256 of the registry bytes; `scripts/ci/semgrep-vendor-check.mjs` verifies before the scan; CI uses `--config semgrep/vendor`). `semgrep/vendor/` is in `.semgrepignore`. **p/secrets is NOT vendored**: its rule file trips the repo's gitleaks gate (private-key at the PGP rule, slack-webhook-url example); CI keeps `--config p/secrets` from the registry. Vendoring it needs a gitleaks path allowlist for `semgrep/vendor/secrets.yml` = PO decision (registry sha256 at download: 64bc763d47a751a9950705cad60c4d840e598409700b2f01ab0fb249f51a880c). |
| B4-10 | Review of the vendored packs: counts per pack (typescript 74 rules, react 4, nextjs 0 — the anonymous registry answers `rules: []` for p/nextjs, so CI's `--config p/nextjs` contributed nothing before either; owasp-top-ten 559, all languages); no `fix:` is applied (no `--autofix` in CI); scan over the repo with the vendored set = the registry set: both 0 code findings, 2256 files scanned (registry run 73 parse warnings, vendored 69, all PartialParsing in tests). Packs sha256: typescript 745b1376…, react ebc16f6f…, nextjs e0dfa70e…, owasp-top-ten db84daca… (full values in each header). |
| B4-11 | `/offline` re-purge: NOT fixed. The SW serves a script-stripped `/offline` copy, so a page-side purge never runs offline; a worker-side purge on the offline fallback would wipe IndexedDB (consult drafts) on every network blip for a signed-in user. Behaviour change = PO question (below). |
| B4-12 | Client-error per-user limiter (06-04a): STOPPED, needs SQL (new policy; user-scope keys are derived by the DB, so no key-space trick). See "SQL for the lead". |
| B4-13 | 09E N7 DST gap: VERIFIED OPEN, needs SQL. See "SQL for the lead". |
| B4-14 | SEC-14-020 (routed by the lead from B5): `changePassword` spends `auth.reauth.session` then `auth.reauth.user` after the liveness/freshness checks and before the breached-password check and `updateUser`; refusal `over_request_rate_limit`; closed on limiter failure. No SQL. |

## Verified (commands, counts from tool output)

- `CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/security/csp-report-route.spec.ts` → 4 passed (stored row exactly `csp.script-src-elem`, `/r/[token]`, `blocked cross-origin`; no TAG anywhere in `ops.error_events` of the test tier; Reporting API batch; refusals store nothing; 30 pass, 31st 429 fixed body, address's own `public.token_ip` bucket count 0, another address 204).
- `tests/security/csp-report.spec.ts` → 8 passed. `tests/security/csp-headers.spec.ts` → 166 passed.
- `tests/security/guard-routes.spec.ts` + `rate-limit-guard.spec.ts` → 82 passed; `npm run inventory` exit 0 (38 route modules, 49 methods, 0 flagged).
- `tests/ci/lhci-config.spec.ts` → 14 passed. `tests/ci/semgrep-vendor-check.spec.ts` + `workflow-policy` + `ci-parallel-gates` → 97 passed.
- Sign & Bill `expectedVersion`: already fixed in V2-10 10-02 (`completeAndBillConsultation` refuses a missing version; a moved visit is `ROW_CHANGED`, nothing signed, no invoice): `tests/billing/sign-and-bill-context.spec.ts` + `tests/security/expected-version-required.spec.ts` → 24 passed. Status: Verified.
- Auth: `change-password-limiter-db`, `password-service`, `integration/auth/change-password`, `session-auth-close-db`, `sensitive-actions-db`, B5's `verify-password-limiter-db` (un-skipped locally, NOT committed) → 146 passed (6 files).
- Semgrep (pinned image 1.184.0@sha256:cc1b6826…): `semgrep --test --config semgrep/rules lint-fixtures/semgrep` → 13/13 passed. Custom rules over the repo: 1 new finding (`postgrest-or-tainted` features/queue/service.ts:404, palette day window: `startIso`/`endIsoExclusive` are `toISOString()` of `dayWindowUtc`, server-made) → `nosemgrep` with reason; then 0.
- Dependabot cooldown: community `dependabot-missing-cooldown` fires twice on the old `.github/dependabot.yml`, 0 on the new one.
- e2e: `CLINICOS_LANE_PORT_OFFSET=800 npm run e2e:build` exit 0; `npx playwright test tests/e2e/security/csp.spec.ts --project=desktop-chrome` → 14 passed (zero-violation fixture green; the provoked violation's reports did not add noise). The spec's hard-coded `127.0.0.1:54321` is now lane-aware.

## Fails-without

| Item | Without the fix | With |
|---|---|---|
| LHCI scrub (06-09a I-2) | new case fails: decoded access token not in `secretsOf` | 14/14 |
| SEC-14-020 | B5 acceptance case: 25/25 `current_password_invalid` (every guess reached GoTrue); `change-password-limiter-db`: 11th attempt `current_password_invalid` | both pass |
| Dependabot cooldown | 2 community findings | 0 |
| F-1 limiter | (new surface) the 31st-request case requires the limiter call; F-1 is a feature, not a hole fix | — |

## Proposed 14-TRIAGE rows

| Source | Finding | Severity | Status | Proof | Commit |
|---|---|---|---|---|---|
| SEC-14-B4-01 (F-1, D-14a-4) | No CSP report endpoint / `report-to` | Low | Fixed | tests/security/csp-report-route.spec.ts, csp-report.spec.ts, guard-routes `csp-report` | 368ca543 |
| SEC-14-B4-02 (F-5, L6/L11, 06-09c `/SW.JS`) | Header spec covered a hand list | Low | Fixed (L11 collector on extra contexts: backlog, B4-7) | tests/security/csp-headers.spec.ts (166) | 368ca543 |
| SEC-14-B4-03 (F-6, L1-L3, M4) | Semgrep rules narrower than targets | Low | Fixed | semgrep --test 13/13; 1 finding triaged (nosemgrep) | b282f83e |
| SEC-14-B4-04 (F-7, L8) | Community packs unpinned | Low | Fixed for 4 packs; p/secrets registry (PO: gitleaks allowlist) | scripts/ci/semgrep-vendor-check.mjs + spec | b282f83e |
| SEC-14-018 | Dependabot without cooldown | Low | Fixed | community rule 2 → 0 | fe105038 |
| 06-09a C I-2 | LHCI scrub misses decoded chunked `base64-` session tokens | Info | Fixed | tests/ci/lhci-config.spec.ts (fails-without) | fe105038 |
| SEC-14-020 | No per-account limiter on change-password guessing | Low | Fixed | tests/auth/change-password-limiter-db.spec.ts; B5 case passes un-skipped | 1dbfb3ff |
| 09E Sign & Bill `expectedVersion` | Lost update on Sign & Bill | Low | Verified (fixed in 10-02) | sign-and-bill-context.spec.ts ROW_CHANGED case | — |
| 09E N7 | DST gap fails the whole schedule range (22000) | Low | Open → SQL 000203 | pgTAP schedule_range case 19/19b assert the raise today | — |
| 06-04a | No per-user limiter on `reportClientRenderError` | Low | Open → SQL 000203 | — | — |
| 08 triage | `/offline` does not re-purge | Low | Open (PO question) | — | — |

## SQL for the lead (route to 000203)

1. **Client-error per-user limiter** (06-04a). Add a policy row to `private.rate_limit_policies()` (re-create from the 000192 body, add one line):
   `('client_error.user', 60, 10, 'user')` — 10 reports a minute per user (a render-error loop or a scripted caller; the per-instance de-dupe already drops repeats). App side then (one lane after the migration): `lib/rate-limit/policies.ts` `"client_error.user": { windowSeconds: 60, limit: 10, scope: "user", onError: "open" }`; in `features/observability/actions.ts#reportClientRenderError` after `resolveServiceContext()`, `const d = await enforce(resolved.ctx.db, "client_error.user"); if (!d.ok) return { ok: true };` (silent drop); `D14_RATE_LIMITED_ACTIONS`/`ACTION_RATE_LIMITS` entry + rate-limit-guard runner (fill bucket → no row written). `tests/rate-limit/policies-db.spec.ts` checks the two lists match. Open on error: an error report must never block a page.
2. **09E N7 DST gap**. In `private.slot_board_core` and `private.available_slots_core` (current bodies in 000199), a shift across the spring-forward gap makes a slot whose end is before its start, and `tstzrange(g_start, g_end)` raises 22000, failing the whole `schedule_range` / `available_slots`. Proposed: in the `grid` CTE keep only slots whose wall-clock start exists and whose range is non-empty:
   `WHERE g_end > g_start AND ((g_start AT TIME ZONE v_tz) = sh.s_start + make_interval(mins => n * v_step))` (the second clause drops the slot that starts in the missing hour; the gap simply has no slots). pgTAP: flip `supabase/tests/database/schedule_range.test.sql` cases 19 and 19b from `error:22000` to "no error, no slot starting 02:00-02:59 on 2031-03-09 America/New_York, the slots after 03:00 listed". B3 registries: pgTAP count unchanged (two assertions re-worded) unless the case is split.

## Registry deltas (for B3)

- `lib/observability/server-routes.ts` regenerated here (+`/api/csp-report`, generated file, not a B3 registry).
- No change needed to EXPECTED_MIGRATION, pgTAP FLOOR/REQUIRED_FILES, schema snapshot or `types/database.ts` from this lane (no SQL).

## Questions for the PO

1. Gitleaks path allowlist for `semgrep/vendor/secrets.yml` (two rule-example matches: `private-key`, `slack-webhook-url`) so p/secrets can be vendored too? Until then CI reads it from the registry.
2. `/offline` re-purge: a worker-side purge on the offline fallback would also wipe local drafts on any network loss of a signed-in user. Accept the 3 s cap residual (purge re-runs on the next `/login` arrival), or purge only when no session cookie is left (needs the SW to see cookies: not possible) — recommend risk-accept.

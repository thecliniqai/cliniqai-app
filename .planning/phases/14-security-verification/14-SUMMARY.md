# V2-14 Security verification and closure: summary

**Outcome:**
- Security headers and a nonce CSP are live on every page. Scanners (Semgrep, OSV, gitleaks, DB lint and advisors, ZAP) block in CI.
- The authZ matrix is generated from one source and covers every table, every access level, every CLQ-19 role set, the platform surface and `billing_internal`.
- Sensitive commands check session liveness in the database. A session ended by "sign out everywhere" no longer works through direct PostgREST.
- The abuse suite covers webhook forgery, coupons, refunds, AI gating, prompt injection and "no AI purchase path". An authenticated ZAP run blocks the nightly build on High.
- An adversarial review of the whole phase diff found 0 Critical, 0 High, 2 Medium, 1 Low and 2 Info. All five are fixed. The re-check confirmed it and added one Info (NEW-01).
- Coverage floors are enforced in CI and the consult route has a size ceiling.

**Status:** PR-2 open, awaiting gate G5 (PO). CI run: `49069281455`. Evidence: `evidence at `168b703a` (dirty_worktree=false): run 1: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed); run 2: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed)`. Branch `v2/phase-14-close` into `feature/v2`. Migrations 000200 to 000204. Evidence, reviews and triage: `14-VERIFICATION.md`, `14-TRIAGE.md`.

## What shipped

Roadmap numbering (NEXT-PHASES-PLAN X4): the roadmap lists 14-01..14-06; `14-PLAN.md` merged them into 14-01..14-05 plus "close". The table uses the roadmap numbers.

| Roadmap plan | Delivered in | What |
|---|---|---|
| 14-01 headers + CSP | 14a (PR #22); PR-2 B4 | Nonce CSP, Referrer-Policy, Permissions-Policy, COOP, HSTS. PR-2: `/api/csp-report` with `report-uri` and `report-to`, a header spec derived from the guard manifest. |
| 14-02 P2-06 hardening | 14a (PR #22) | Filter input checks, receipt id check, upload size refusal, generic errors. |
| 14-03 auth, MFA, session verification | PR-2 B5, B3, B4 | Verification specs for D-9 liveness, D5 baseline, deadlock mapping, Today `max_rows`, public Realtime, invite resend, breached password, session time-box. Fixes: SEC-14-019 (000201), -020 (limiter before GoTrue), -021 (resend cap), -023 (queue token grants). |
| 14-04 scans, authZ matrix, ZAP | 14a (scanners, unauthenticated ZAP); PR-2 B1, B2, B4 | Generated matrix extended (`none`, 11 role sets, 80 platform functions, `billing_internal` sweep). Authenticated ZAP (receptionist, owner) in the nightly `zap-auth` job. Semgrep rules widened and four community packs vendored. Dependabot cooldown. |
| 14-05 billing, admin, AI abuse | PR-2 B2, B3 | Abuse suite in `tests/security/abuse/`. SEC-14-B2-01 fixed (provider sync can no longer set an AI price). Vitals, specialty data, jobs and `search_path` fixes. |
| 14-06 adversarial review, triage, fixes | PR-2 integration and fix round | Review `reviews/v214-review-adversarial.md`, re-check `reviews/v214-review-recheck.md`, triage log, risk register, coverage and ceiling gates. |

## Migrations

| Migration | One line |
|---|---|
| 000201 `security_fixes` | SEC-14-014 `search_path`, D-9 session liveness, invite resend cap, `record_vitals` and `specialty_data_ok`, queue token column revoke, dead-letter and backup-runner fixes, base-plan-only price fallback (SEC-14-B2-01). |
| 000202 `contract_cleanup` | Drops the redundant `jobs_tenant_id` index; revokes UPDATE on `clinical_notes.vitals` after `record_vitals`. |
| 000203 `security_fixes_b` | Policy `client_error.user` (10 a minute per user) and the DST spring-forward gap fix in `available_slots_core` and `slot_board_core`. |
| 000204 `review_fixes_14` | ADV-01/02 column grants and lifecycle guard triggers, ADV-03 CSP cap and counter, ADV-04 EXECUTE revoked on five `private.*` functions, DST overlap filter. |

(000200, the CLQ-16 reminder-limit lock, shipped in PR-1.)

## Review outcome

| Review | Result |
|---|---|
| Adversarial (isolated Opus, read-only, on the phase diff and tree) | 0 Critical, 0 High, 2 Medium (ADV-01, ADV-02), 1 Low (ADV-03), 2 Info (ADV-04, ADV-05). All fixed in 000204 and `9653a91c`. |
| Re-check of the fixes | All fixed, no bypass found, no regression of the slot grid for Asia/Kolkata. One new Info, NEW-01 (direct PATCH of `date_of_birth` / `age` has no audit row), open as backlog. |
| 14a review (lane 14a, earlier) | 0 Critical, 0 High, 5 Medium, 11 Low, 5 Info, fixed in 14a (see `14-NOTES.md`). |

## Gates added

- Coverage: `coverage-summary.mjs --enforce` in the merged CI `test` job, 80 % lines / 70 % branches per domain (see 14-NOTES D-15-6 for the deviation from the plan text).
- Route-JS ceiling: `/consultation/[id]` at 480.5 kB gzip, `--enforce-ceilings`.
- pgTAP and vitest floors raised in `scripts/ci/`; numbers: `evidence at `168b703a` (dirty_worktree=false): run 1: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed); run 2: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed)`.

## Decisions for the PO

| # | Decision | Where |
|---|---|---|
| D5 | aal2 on every screen once an owner enrols TOTP, or sensitive actions only (as written). Recommendation: sensitive actions only. Awaiting PO D5; no change made. | SEC-14-036, RR-06 |
| RR | Sign or decline the risk register rows RR-01..RR-18 (RR-01, RR-02 were accepted under CTO delegation and need confirmation). | `docs/v2/RISK_REGISTER.md` |
| SEC-14-015 | `pg_trgm` in `public`: accept or move (a migration and index rebuild). | RR-04 |
| Gitleaks | Approve a path allowlist for `semgrep/vendor/secrets.yml` so p/secrets can be vendored. | 14-NOTES F-7b |
| 14-P3 | Hosted checks: Realtime "Allow public access" off on staging and production; "Exposed schemas" matches `config.toml` (no `private`); `curl -I` header check on staging incl. HSTS preload. | SEC-14-034, 14-FIXROUND-NOTES |

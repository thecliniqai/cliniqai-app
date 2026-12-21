# V2-11 Profile, registers, staff, settings and public pages: verification

The results below come from tool output in `evidence/`, from the NOTES (which copy tool output), and from the review file. None are hand-typed. The CI lines are left for the orchestrator to fill from `phase-evidence --ci-run`.

## Gate status

Complete. Merge pending gate. Gate approval is not recorded yet.

Approver: the PO, or Claude under the delegated CTO authority. The delegation covers V2-07 to V2-11 merges (`docs/v2/VERIFICATION_LOG.md`, "PO rulings at the V2-07 gate and delegation", 2026-11-21). The approval records "approved by delegation" with its CI run.

## Gate CI evidence

<!-- CI-EVIDENCE: from `node scripts/phase-evidence.mjs .planning/phases/11-profile-registers-settings/evidence --ci-run 46490438140` (evidence/ci-run.json, evidence/ci-pgtap-report.tap) -->
- CI run [46490438140](https://github.com/thecliniqai/cliniqai-app/actions/runs/46490438140): success @ `d9b403af9fe0887b69b361a88c160574b373b524`; jobs security, build, e2e, test, static: success.
- pgTAP (CI artifact): gate PASS, files 103, tests 11336, failed 0.
- Playwright (CI e2e job log): 1506 passed; "Retried to pass (flaky): 0".
- PR #27 merged into `feature/v2` as `2e630e1c` (`gh pr merge 27 --merge`).
- The security job of the previous candidate run 46386605842 was red only on gitleaks findings in other phases' branches (V2-13 branch deleted by the PO; V2-13b fingerprint approved by the PO and committed as d9b403af).
<!-- END CI-EVIDENCE -->

Earlier CI on this PR (not gate evidence): run 46326048421 failed 14 e2e tests (scribe, developer secrets, public pages, rx-type-after-diagnosis). The fixes are in 11-07 (E-83, E-84, E-88). The local PR lane after 11-07 passed those tests.

## Acceptance criteria to proof

Roadmap §12 V2-11 success criteria, then the plan's own acceptance rows.

| # | Criterion | Proof (files and tests from the NOTES) | Status |
|---|---|---|---|
| 1 | Registers are paginated server-side | `supabase/tests/database/registers.test.sql` (68 cases: cursors, cross-clinic NULL, role matrix, parity with the old service, limit cap 100, capped total 1,000+). `tests/e2e/registers/{patients,visits,referrals}.spec.ts` (filter to URL to reload; page 2 then Back; 360, 820 and 1280 with axe). Latency rows `in-app.R.patients` 1/1, `in-app.R.patients-next` 1/1, `in-app.R.visits` 1/1, `in-app.D.referrals` 1/1, `search.R.patients` 1/1 (ms in NOTES 11-01). | Met. Open: FF-2 (`visits_page` p95 over 80 ms on a 47-day range). |
| 2 | Public token pages pass axe at 320 px | `tests/e2e/public/{share-link,report-view,reschedule,join-320}.spec.ts`: every state (ok, restricted, revoked, expired, unknown, invalid, clinic unavailable) at 320, 360, 820 and 1280, axe 0 serious or critical, no horizontal scroll, `no-store` and no `Set-Cookie`. Lane `full.P.share-link` at its baseline 5/5. | Met (11-05). |
| 3 | An owner invites, suspends and removes staff end to end (invite email via Mailpit, set password, sign in) | J-A2 `tests/e2e/auth/j-a2-invite.spec.ts`. J-A6 `tests/e2e/auth/j-a6-remove.spec.ts`. Suspend and reactivate in two browser contexts with `auth.sessions` checked: `tests/e2e/settings/team.spec.ts`. Journey 2 `tests/e2e/journeys/journey-02-clinic-onboarding.spec.ts`. `supabase/tests/database/staff_lifecycle.test.sql` (63). `tests/staff/staff-lifecycle-db.spec.ts` (4). | Met (11-03). |
| 4 | An owner enrols TOTP; sensitive actions require aal2 once enrolled | J-A11 `tests/e2e/auth/j-a11-owner-totp.spec.ts` (enrol, sign out, sign-in asks for the code, role grant then passes with the helper's code; step 4 is the password-and-code dialog). `tests/auth/recent-auth.spec.ts` (matrix). `tests/auth/recent-auth-db.spec.ts` (every RECENT_AUTH entry refused with an 11-minute-old password, nothing of its body run). `tests/auth/review-fixes-11-db.spec.ts` (real GoTrue tokens through PostgREST). `supabase/tests/database/review_fixes_11.test.sql`. `tests/auth/sensitive-actions-db.spec.ts`. Fails-without recorded (see the threat table). Helper `tests/helpers/totp.ts` (RFC 6238 vector checked). | Met. Open: 11-P4 (aal2 on every screen, A MEDIUM-2). |
| 5 | A session older than 14 days, or idle for more than 7 days, is signed out by the app (time-travel test) | `supabase/tests/database/session_policy.test.sql` (24: refusal at 14 days + 1 s and 7 idle days + 1 s; issued at the boundary minus 1 s; `sess_iat` added). `tests/e2e/auth/session-policy.spec.ts` (15 days: next navigation lands on `/login`; 8 idle days: refresh refused, `/login`). `tests/auth/session-age-token-hook-db.spec.ts`. `tests/auth/recent-auth-db.spec.ts` (GoTrue refuses the refresh of a 15-day or 8-idle-day session). Fails-without: hook body restored in a rolled-back transaction, `Failed 6/24`. | Met on the local stack. Hosted settings are 11-P3 (secure password change). |
| 6 | Every remaining v1 component is deleted (no soak, PO-15) | `node scripts/ui/v1-orphans.mjs`: 0 orphan component files, 745 of 745 source files reached (after 11-06). Deletion: components 5 files, 267 lines; `docs/temp/free-nextjs-admin-dashboard-main` 309 files, 24,157 lines. `npm run ci:ui-policy`: PASS, 0 enforced findings (all rules at error, empty baseline). jsx-a11y at error (E-73). Codemod: `tests/ci/palette-codemod.spec.ts`. Fails-without: a raw-palette class in a scratch file gives exit 1 (recorded, removed). | Met. Open: FF-16 (legacy v1 props still used by 96, 38, 18 and 4 files). |
| plan | Journey 2 and journey 10 | `tests/e2e/journeys/journey-02-clinic-onboarding.spec.ts` (11-03). `tests/e2e/journeys/journey-10-patient-messaging.spec.ts` (11-05; sink provider, signed delivery report, the queue row reads "delivered"). | Met. |
| plan | PWA "Install app" and "Check for updates" in Profile | `tests/e2e/pwa/profile-entries.spec.ts`. `components/shell/use-update-check.ts` (one hook for More, the user menu and Profile). | Met (11-05). |
| plan | Patient profile in one round trip; `patient.view` once per opening | `supabase/tests/database/patient_profile.test.sql` (67, including the role matrix and void cases). `tests/patients/patient-profile-db.spec.ts` (6). `tests/patients/patient-view-audit.spec.ts`. `tests/e2e/patients/profile.spec.ts` (one `patient.view` row across tab switches; deep link reloads the same tab; axe per tab at three widths). Lane `in-app.R.patient` 1/1 (`@budget`). | Met (11-02). |
| plan | Labs relabelled to "Documents" | `grep -rniE "lab report\|labs\b\|Lab Reports"` in `components app lib`: only code identifiers left (NOTES 11-02, relabel sweep). The record's tab is "Documents". The v1 `patient-lab-documents.tsx` is deleted. | Met (11-02). |
| plan | Settings regroup with redirects | `app/(dashboard)/settings/{clinic,team,schedules,plan,integrations}`. 308 redirects from `/staff`, `/settings/billing`, `/settings/developer` (`next.config.ts`, E-39). `tests/e2e/settings/team.spec.ts` (308s, axe on the five settings pages). | Met (11-03). |
| plan | Auth events kept 180 days within a size budget | `supabase/tests/database/auth_events.test.sql` (34: closed lists, another user's id refused, retention at 180 and 179 days, cap, no grant on `ops.*`). `tests/ops/ops-cleanup-db.spec.ts` (new count keys). | Met (11-04; caps E-54, E-82). |

The plan's "Done" line for 11-05 (public pages at 320 px, Install and Check, journeys 2 and 10) is met.

## Threat register (plan T-11-01 to T-11-11)

| ID | Mitigation built | Proof |
|---|---|---|
| T-11-01 | INVOKER reads, permission per role, field allow-list, 100-row cap. | `registers.test.sql`. Fails-without: `has_permission` replaced by `IF false` in a rolled-back transaction, `Failed tests 7-8, 14` (clinic B rows gone only because RLS still filters). |
| T-11-02 | Role matrix per part, `patient.view` once per opening, no prefetch, `no-store`. | `patient_profile.test.sql`; `patient-view-audit.spec.ts`; `tests/e2e/patients/profile.spec.ts`. |
| T-11-03 | Role matrix, self and last-owner guards, recent auth on grants, demotion, removal and transfer. | `staff_lifecycle.test.sql`. Fails-without: status gate `status IS NOT NULL` in a rolled-back transaction, `Failed 4/63` (suspended member still reads). |
| T-11-04 | Refusal in the token hook (server side) and `sess_iat` in the proxy. | `session_policy.test.sql`. Fails-without: 000030 hook body restored, `Failed 6/24` (a 15-day session still refreshed). |
| T-11-05 | `requireRecentAuth` server side; database `assert_recent_auth` on every D-11 command (11-07, 11-07b). | `review_fixes_11.test.sql` (stale password refused, nothing written). Fails-without: `requireRecentAuth` replaced by `{ ok: true }` in `transferOwnershipAction`, `recent-auth-db.spec.ts` red (RECENT_AUTH_REQUIRED not returned). Database gate no-op in a copy: 14 failures in `review_fixes_11`. |
| T-11-06 | Unenrol and enrol behind recent auth (E-80). Factor notices from GoTrue (local, E-95). App notices from `lib/email/templates/account-notice.ts`. | `tests/integration/auth/auth-config-applied.spec.ts` (11-07b: a factor added or removed at GoTrue sends both Mailpit emails, with no code and no link). Hosted notices: 11-P3 and FF-19 (open). |
| T-11-07 | Owner email change: Supabase secure change, codes to both addresses, most-sensitive re-auth, audit, notice. | `tests/e2e/auth/email-change.spec.ts`. Hosted "secure email change": 11-P3. |
| T-11-08 | Closed event lists, actor `auth.uid()` only, no IP stored, UA class only, no grants on `ops`, 180-day retention, cap, per-user limits (E-82). | `auth_events.test.sql`. Fails-without: limit removed in a copy, `Failed test 51` (the 11th event in a minute accepted). |
| T-11-09 | Token checks unchanged. Voided document's links revoked. Other clinic never renders. `no-store`. | `patient_profile.test.sql` (void revokes links). Fails-without: revocation removed in a rolled-back transaction, `have: 0 want: 2` (link still resolves). `tests/e2e/public/*`. |
| T-11-10 | 10-minute idle timer, wall-clock deadline (I L-1), PHI cover on `visibilitychange` (E-56), Today exempt. | `tests/e2e/auth/j-a7-idle.spec.ts` (clock moved, no sleeps; back to a hidden record after the deadline; no email in the URL). |
| T-11-11 | Reviewed mapping table; unmapped hits exit 1; screenshots before and after; axe; full PR lane. | `tests/ci/palette-codemod.spec.ts`. `evidence/11-06/codemod-{tracer,tree}.json` (unmapped 0). g3 screenshots `evidence/11-06/screens/{before,after}` (100 passed each; largest pixel diff 5.1 %, the login showcase, as recorded). |

## Reviews and triage

Two reviews ran on the phase diff only (`11-REVIEW.md`). Both were fresh Opus agents (E-3). The plan had named Sonnet for the isolated reviewer.

### Adversarial security review (before fixes)

| Finding | Severity | Triage | Result |
|---|---|---|---|
| HIGH-1 | High | Fix | Closed by 11-07 (45f2821c). Re-check: partly closed. Owner and admin invite and resend, suspend and reactivate, and webhook re-enable were still open. Closed by 11-07b (90fa3b93). |
| HIGH-2 | High | Fix | Closed by 11-07. Re-check: the 24-hour escape remained. Removed in 11-07b (E-91). |
| MEDIUM-1 | Medium | Fix (per-session and per-user buckets) | Closed. The residual GoTrue per-IP bucket is FF-11 (browser re-auth is backlog). |
| MEDIUM-2 | Medium | PO decision | Open. 11-P4. |
| MEDIUM-3 | Medium | Fix (counter, per-minute limit, `source`) | Closed (re-check). |
| LOW-1 | Low | Backlog (history reads without audit) | Backlog. |
| LOW-2 | Low | Fix (owner and admin demotion and removal behind recent auth) | Closed (E-79). |
| LOW-3 | Low | Backlog (suspended member's webhooks) | Backlog (V2-12). |
| LOW-4 | Low | Fix (email via `sessionStorage`, not the URL) | Closed (E-85). |
| LOW-5 | Low | PO check | 11-P3 (hosted "secure password change"). |

Verdict at review: not ready as a security gate until HIGH-1 and HIGH-2 were fixed and MEDIUM-1 had at least the per-user limit. Those are now fixed.

### Independent review (before fixes)

| Finding | Severity | Triage | Result |
|---|---|---|---|
| M-1 | Medium | Fix | Closed (E-86). `patient.view` = 1 after issuing a referral. |
| M-2 | Medium | Fix | Closed (documents tab "Document details"; e2e uploads imaging with abnormal flag, date and notes). |
| L-1 | Low | Fix | Closed (idle guard uses a wall-clock deadline; `J-A7`). |
| L-2 | Low | Accepted as documented | `save.O.suspend` 5/4 against the plan's 1/1 (the sensitive checks are sequential, D-11). Ceiling not raised by this review. |
| L-3 | Low | Fix | Closed (E-89). |
| L-4 | Low | Fix | Closed (E-85). |
| L-5 | Low | Fix | Closed (pgTAP section 5: the directory switch moves the settings version once; `referral_directory_listed` added to the allowed columns). |
| L-6 | Low | Fix | Closed (E-87: `reloadPatientAllergies` answers the list only). |

Verdict at review: no High. Fix M-1, M-2 and L-1 in 11-07. Done.

### Re-check (one time, after 11-07)

| Item | Verdict | 11-07b |
|---|---|---|
| HIGH-1 | Partly closed (owner and admin invite and resend, suspend and reactivate, webhook re-enable) | Closed by 90fa3b93 (E-92, E-93, E-94). pgTAP 20 new cases; Vitest (app and PostgREST); e2e on three projects. |
| HIGH-2 | Closed, with a residual (24-hour escape) | Residual fixed by 90fa3b93 (E-91): no escape at any factor age; `password_totp` step. |
| MEDIUM-1 | Closed as triaged; residual GoTrue per-IP bucket | No change (FF-11). |
| MEDIUM-3 | Closed | No change. |

Nothing in the review is left open except FF-11, MEDIUM-2 (11-P4), and the backlog items above.

### CI run 46326048421 (before 11-07)

14 e2e failures (scribe, developer secrets, public pages, rx-type on phones) and FF-15. The root causes are in E-83, E-84, E-88 and E-87. Fixed in 11-07. Local PR lane after the fixes: `1504 passed (1.8h)`, `380 skipped`, 0 failed, 0 flaky, 0 did not run. `network-block.spec.ts:27` shows as expected failure (`test.fail()`).

## Evidence

### Local run 1 (`evidence/summary.json`, `evidence/static-checks.json`)

Commit `5ac5f012101c720728511a313230c332b3c9f5a4`, `dirty_worktree: false`, generated 2026-11-30 07:34 UTC.

| Check | Result | Source |
|---|---|---|
| Vitest (`vitest-report-gate`) | 459 files, 9,119 tests, 9,119 passed, 0 failed, 0 skipped. Exit code 1 in the summary is the pgTAP step. | `summary.json` run 1 |
| pgTAP | 103 files, 11,327 tests, 11,324 passed, 3 failed, gate **FAIL**. | `summary.json`, `pgtap-run-1.tap` |
| pgTAP failures | `diagnosis_search_snapshot.test.sql` test 12 (one-letter typo, trigram rank). `schedule_range.test.sql` tests 70 and 71 (New York spring-forward slots). The orchestrator reports these pass after a fresh `npx supabase db reset --local`. The run used a database that held the Vitest run's data. The CI pgTAP artifact is authoritative. | `pgtap-run-1.tap` lines 9031, 10957, 10961 |
| pgTAP not run | `clinical_notes_backfill.test.sql` exited 3 before its first test (planned 9, ran 0; `Failed 9/9`). It is not one of the three failures above. It accounts for the floor shortfall: the total is 11,327 against a floor of 11,336, which is 9 short. The cause is not diagnosed here. The NOTES record this file passing in the full pgTAP runs after a fresh reset (for example 11-07b: `files=103 tests=11336 passed=11336 failed=0`). The CI pgTAP artifact decides. | `pgtap-run-1.tap` lines 8342-8345, 11676-11678; NOTES 11-CI fix pass 1, 11-07b |
| Typecheck | exit 0 | `static-checks.json` |
| ESLint (`--quiet`, errors only) | exit 0. Warnings: 199 (NOTES 11-07b). | `static-checks.json`, NOTES |
| Inventory | exit 0, 0 flagged | `static-checks.json` |
| Other static gates | `ci:ui-policy` PASS (0 enforced findings); `ci:ai-l1` PASS; migration-immutability PASS (6 new above 169); schema snapshot PASS; openapi and openapi-breaking PASS; env-example PASS; auth-policy PASS (47); workflow-policy PASS. `assert-no-env-files` fails locally only on the git-ignored `.claude/worktrees/*/.env.*` files (not in a CI checkout). | NOTES 11-07b |

The local pgTAP gate fails on run 1 as shown. The gate is decided by the CI artifact, not by this run.

### Local runs in the NOTES (tool output recorded there)

- pgTAP after a fresh reset (11-07b): `files=103 tests=11336 passed=11336 failed=0`, PASS. Floor 11336.
- Vitest full (11-07): `Test Files 3 failed | 456 passed (459)` before fixes. Those three files were rerun and passed (`Tests 144 passed (144)`).
- Full PR lane (11-07): `1504 passed`, `380 skipped`, 0 failed, 0 flaky.
- Lane rows (300 ms, `evidence/11-0x/lane-rows-300ms.{json,md}`): every new screen at 1/1 or its measured value, with calls and depth at or under their ceilings. The ceilings were lowered or added for these rows only. None were raised.

### Over target (report-only, recorded)

- `visits_page` p95 over a 47-day range (FF-2).
- `today_board`: 191.7 ms p95 after the 11-00 fix, still above the 150 ms report-only target (same as 09E).
- `schedule_range`: 351.7 and 381.2 ms, unchanged by this phase (09E accepted spread).
- `save.O.suspend`: 1,008 to 1,035 ms against 500 ms report-only. Calls 5/5 and depth 4/4, at the ceiling.

### Evidence files

- `evidence/summary.json`, `evidence/static-checks.json`, `evidence/full-run-1.json`, `evidence/pgtap-run-1.tap`, `evidence/commit.txt` (local run 1).
- `evidence/11-00` to `evidence/11-06` (lane rows, command latency, codemod reports, orphans, screenshots).
- The `perf-latency` summary, `command-latency.json`, axe report and deletion diff stat are recorded in the NOTES; the CI lines above will carry the CI copies.

# V2-14 Security verification and closure: verification

Every number below comes from tool output in `evidence/` or from the CI run. None are hand-typed: values were substituted by a script reading `evidence/summary.json`, `evidence/ci-run.json` and the CI artefacts.

## Gate status

PR-2 open, awaiting gate G5 (PO). Gate approval is not recorded yet.

Approver: the PO. Nothing in the risk register is accepted until the PO signs it (`docs/v2/RISK_REGISTER.md`).

## Gate CI evidence

<!-- CI-EVIDENCE: from `node scripts/phase-evidence.mjs .planning/phases/14-security-verification/evidence --ci-run 49069281455` (evidence/ci-run.json) -->
- CI run `49069281455`: `success` @ `168b703ad4b880cc09ebba34bf5190db5bb76055`; jobs static, security, test, build, e2e: `static=success, security=success, changes=success, build=success, e2e-latency=success, test-db=success, zap=success, test-shard 1/3=success, test-shard 3/3=success, test-shard 2/3=success, e2e-shard 3/6=success, e2e-shard 2/6=success, e2e-shard 1/6=success, e2e-shard 4/6=success, e2e-shard 6/6=success, e2e-shard 5/6=success, test=success, e2e=success`.
- Local evidence (two full runs plus static checks): `evidence/summary.json`, `evidence/pgtap-run-1.tap`, `evidence/pgtap-run-2.tap`, `evidence/static-checks.json`.
- Playwright (CI e2e job): passed `see the e2e job summary (merged Playwright report, artefact `playwright-pr`)`, "Retried to pass (flaky)": `0 (e2e job summary of run 49069281455)`.
- Nightly `zap-auth` run: `not yet run: the nightly job runs on feature/v2 after merge (lane run on 127.0.0.1:4000 recorded 0 High, lanes/14-B2-NOTES.md)`, artefact `zap-auth-baseline`.
<!-- END CI-EVIDENCE -->

## G5 criteria to proof

Plan gate: "0 Critical/High open; Mediums fixed or risk-accepted by the PO; coverage floors enforced" (14-PLAN front matter, roadmap section 16 G5).

| # | Criterion | Artefact that proves it | Result |
|---|---|---|---|
| 1 | 0 Critical and 0 High open | `14-TRIAGE.md` (no open row above Medium; SEC-14-005 is a waived scanner High, RR-01); `reviews/v214-review-adversarial.md` and `reviews/v214-review-recheck.md` | `PO to confirm at G5` |
| 2 | Every Medium fixed or listed for the PO | `14-TRIAGE.md`: ADV-01, ADV-02, SEC-14-019, SEC-14-B1-01/02, SEC-14-009, SEC-14-013 Fixed. SEC-14-036 (aal2, D5) is the only Medium left: Awaiting PO D5 (RR-06) | PO decision D5 |
| 3 | Adversarial review done with fresh context, findings fixed, fixes re-checked | `reviews/v214-review-adversarial.md` (0 C / 0 H / 2 M / 1 L / 2 I), `reviews/v214-review-recheck.md` (all Fixed; NEW-01 Info) | Met |
| 4 | Generated authZ matrix 100 % green | `evidence/pgtap-run-1.tap`, `evidence/pgtap-run-2.tap` (files `authz_matrix`, `authz_matrix_access`, `authz_surfaces`, `authz_completeness`: ok, 0 failed); `.planning/phases/05-db-authorisation-entitlements/AUTHZ-MATRIX.md` (generated report); `tests/authz/generator-drift.spec.ts` | `pgTAP 134 files, 22386 tests, 0 failed (both runs)` |
| 5 | pgTAP and vitest gates pass at their floors, 0 skipped | `evidence/summary.json`; CI job `test` (`assert-pgtap-report`, `assert-vitest-report`) | `evidence at `168b703a` (dirty_worktree=false): run 1: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed); run 2: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed)` |
| 6 | Static checks pass (typecheck, lint, inventory, drift, semgrep rule tests, policy checks) | `evidence/static-checks.json` | `typecheck exit 0, eslint exit 0, inventory exit 0, files_linted 871, p1_34_boundary_messages 0` |
| 7 | ZAP baseline has no High: unauthenticated on every PR, authenticated receptionist and owner nightly | CI job `zap` (artefact `zap-baseline`); nightly job `zap-auth` (artefact `zap-auth-baseline`, blocking on High); triage rows SEC-14-010..012, SEC-14-B2-06 | `CI 49069281455 job zap=success; nightly zap-auth not yet run (after merge)` |
| 8 | Scanners blocking and green: Semgrep, OSV (production), gitleaks, `db lint`, `db advisors` | CI job `security` and `test` in `evidence/ci-run.json`; SARIF kept in the evidence bundle (F-3) | `static=success, security=success, changes=success, build=success, e2e-latency=success, test-db=success, zap=success, test-shard 1/3=success, test-shard 3/3=success, test-shard 2/3=success, e2e-shard 3/6=success, e2e-shard 2/6=success, e2e-shard 1/6=success, e2e-shard 4/6=success, e2e-shard 6/6=success, e2e-shard 5/6=success, test=success, e2e=success` |
| 9 | Coverage floors enforced (80 % lines / 70 % branches per domain) | CI `test` job step `coverage-summary.mjs --enforce` on the merged report; spec `tests/ci/coverage-summary.spec.ts`; coverage artefact ``coverage` (summary copied to evidence/scanners/coverage/coverage-summary.json)` | `billing 94.3% lines / 81.3% branches; scheduling 98.6% lines / 92.5% branches; queue 96.8% lines / 91.8% branches; prescriptions 92.3% lines / 83.8% branches; permissions 100.0% lines / 100.0% branches` |
| 10 | Consult route-JS ceiling | `scripts/ci/route-js.mjs --enforce-ceilings` (`/consultation/[id]` 480.5 kB gzip); `tests/ci/route-js.spec.ts` | `471.0 kB gz (482275 bytes), ceiling 480.5 kB: ok` |
| 11 | Abuse suites green: webhook forgery, coupons, refunds, AI gating, prompt injection, no AI purchase path (PO-21) | `tests/security/abuse/*.spec.ts` in the vitest report (`evidence/summary.json`); triage SEC-14-B2-01..05 | `evidence at `168b703a` (dirty_worktree=false): run 1: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed); run 2: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed)` |
| 12 | Auth verification (AUTH-08/09, FT-05, FT-06, D-9 liveness, D5 baseline) | `tests/auth/verify-*.spec.ts`, pgTAP `session_liveness_14`, `review_fixes_11`, `session_policy`; triage SEC-14-019, SEC-14-024..036 | `evidence at `168b703a` (dirty_worktree=false): run 1: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed); run 2: vitest 10441/10441 passed, 0 failed, 0 skipped (536 files); pgTAP gate PASS 22386/22386 (134 files, 0 failed)` |
| 13 | Risk acceptances recorded, none self-accepted | `docs/v2/RISK_REGISTER.md` RR-01..RR-18 (all "Proposed" or "Awaiting PO", RR-01 and RR-02 "Accepted under CTO delegation, PO to confirm") | PO signatures pending |
| 14 | Migrations 000200..000204 apply from scratch, schema snapshot and types in sync | `evidence/static-checks.json` (migration immutability, drift check); pgTAP files `security_fixes_14`, `session_liveness_14`, `security_fixes_b_14`, `review_fixes_14` | `typecheck exit 0, eslint exit 0, inventory exit 0, files_linted 871, p1_34_boundary_messages 0` |
| 15 | Zero retried tests | CI e2e and vitest job logs | `0 (CI 49069281455: e2e "Retried to pass (flaky): 0"; vitest and pgTAP gates 0 failed, 0 skipped)` |

## Reviews and triage

- Triage log: `14-TRIAGE.md` (SEC-14-001..036, lane rows, ADV-01..05, NEW-01, SEC-14-FR-*).
- Adversarial review: `reviews/v214-review-adversarial.md`. Re-check: `reviews/v214-review-recheck.md`. Lane 14a review: `14-NOTES.md`.
- Fails-without records: in each lane notes file (`lanes/14-B1-NOTES.md`, `14-B3-NOTES.md`, `14-B5-NOTES.md`, `14-INTEGRATION-NOTES.md`, `14-FIXROUND-NOTES.md`).

## Open for the PO

| Item | Detail |
|---|---|
| D5 (11-P4) | aal2 on every screen vs sensitive actions only; recommendation: sensitive actions only. SEC-14-036, RR-06. |
| Risk register | Sign or decline RR-01..RR-18. |
| SEC-14-015 | `pg_trgm` in `public`: accept or move (RR-04). |
| Gitleaks allowlist | Path allowlist for `semgrep/vendor/secrets.yml` (14-NOTES F-7b). |
| 14-P3 hosted checks | Realtime "Allow public access" off on staging and production (SEC-14-034); "Exposed schemas" matches `config.toml`, no `private` (ADV-04); `curl -I` header check and HSTS preload. Not testable from the repo. |

## Superseded runs (root-caused, not retried to green)

| Run | Result | Root cause | Fix |
|---|---|---|---|
| Local evidence at `1305cadf` (2 runs) | pgTAP 22385/22386 in both runs: `diagnosis_search_snapshot` #12 | `tests/reference/diagnosis-search-parity.spec.ts` never deleted its global trigram fixture "Qzxdx Hypertol"; pgTAP runs after Vitest on the same stack | `3e13adfe`: the spec deletes its fixed-uuid rows in `afterAll` |
| Local evidence at `3e13adfe` (run 2) | Vitest 10440/10441: `tests/export/zip-writer.spec.ts` RSS bound (68681728 vs 67108864) | Worker RSS includes uncollected garbage and other work in the worker: a nondeterministic proxy | `9d870f4d`: the spec bounds bytes held between input and sink (< 4 MB) and checks output reaches the sink before the input ends |
| Local evidence at `9d870f4d` | Stopped by the lead before completion | Test-file edits for the CI fixes were on disk during the run | Re-run at `168b703a` (above) |
| CI `49066083318` at `9d870f4d` | `test` failed (shards 1 and 3) | `coverage-summary.spec` read stdout while the runner's `$GITHUB_STEP_SUMMARY` captured the markdown; `p1-34-lint-gates` ran the real-tree counters twice, 181-183 s each under shard contention (105 s on feature/v2), over the 180 s budget | `168b703a`: the spec runs the script with `GITHUB_STEP_SUMMARY` empty; one shared counters promise, 360 s budget |

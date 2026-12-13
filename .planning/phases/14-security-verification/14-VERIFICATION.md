# V2-14 Security verification and closure: verification

Every number below comes from tool output in `evidence/` or from the CI run. None are hand-typed: placeholders `<<...>>` are filled by the lead from `evidence/summary.json`, `evidence/ci-run.json` and the CI artefacts.

## Gate status

PR-2 open, awaiting gate G5 (PO). Gate approval is not recorded yet.

Approver: the PO. Nothing in the risk register is accepted until the PO signs it (`docs/v2/RISK_REGISTER.md`).

## Gate CI evidence

<!-- CI-EVIDENCE: from `node scripts/phase-evidence.mjs .planning/phases/14-security-verification/evidence --ci-run <<CI run id>>` (evidence/ci-run.json) -->
- CI run `<<CI run id>>`: `<<conclusion>>` @ `<<commit SHA>>`; jobs static, security, test, build, e2e: `<<from evidence/ci-run.json>>`.
- Local evidence (two full runs plus static checks): `evidence/summary.json`, `evidence/pgtap-run-1.tap`, `evidence/pgtap-run-2.tap`, `evidence/static-checks.json`.
- Playwright (CI e2e job): passed `<<n>>`, "Retried to pass (flaky)": `<<0 expected, from the job log>>`.
- Nightly `zap-auth` run: `<<run id>>`, artefact `zap-auth-baseline`.
<!-- END CI-EVIDENCE -->

## G5 criteria to proof

Plan gate: "0 Critical/High open; Mediums fixed or risk-accepted by the PO; coverage floors enforced" (14-PLAN front matter, roadmap section 16 G5).

| # | Criterion | Artefact that proves it | Result |
|---|---|---|---|
| 1 | 0 Critical and 0 High open | `14-TRIAGE.md` (no open row above Medium; SEC-14-005 is a waived scanner High, RR-01); `reviews/v214-review-adversarial.md` and `reviews/v214-review-recheck.md` | `<<PO to confirm>>` |
| 2 | Every Medium fixed or listed for the PO | `14-TRIAGE.md`: ADV-01, ADV-02, SEC-14-019, SEC-14-B1-01/02, SEC-14-009, SEC-14-013 Fixed. SEC-14-036 (aal2, D5) is the only Medium left: Awaiting PO D5 (RR-06) | PO decision D5 |
| 3 | Adversarial review done with fresh context, findings fixed, fixes re-checked | `reviews/v214-review-adversarial.md` (0 C / 0 H / 2 M / 1 L / 2 I), `reviews/v214-review-recheck.md` (all Fixed; NEW-01 Info) | Met |
| 4 | Generated authZ matrix 100 % green | `evidence/pgtap-run-1.tap`, `evidence/pgtap-run-2.tap` (files `authz_matrix`, `authz_matrix_access`, `authz_surfaces`, `authz_completeness`: ok, 0 failed); `.planning/phases/05-db-authorisation-entitlements/AUTHZ-MATRIX.md` (generated report); `tests/authz/generator-drift.spec.ts` | `<<from evidence/summary.json: pgTAP files, tests, failed>>` |
| 5 | pgTAP and vitest gates pass at their floors, 0 skipped | `evidence/summary.json`; CI job `test` (`assert-pgtap-report`, `assert-vitest-report`) | `<<from evidence/summary.json>>` |
| 6 | Static checks pass (typecheck, lint, inventory, drift, semgrep rule tests, policy checks) | `evidence/static-checks.json` | `<<from evidence/static-checks.json>>` |
| 7 | ZAP baseline has no High: unauthenticated on every PR, authenticated receptionist and owner nightly | CI job `zap` (artefact `zap-baseline`); nightly job `zap-auth` (artefact `zap-auth-baseline`, blocking on High); triage rows SEC-14-010..012, SEC-14-B2-06 | `<<run ids>>` |
| 8 | Scanners blocking and green: Semgrep, OSV (production), gitleaks, `db lint`, `db advisors` | CI job `security` and `test` in `evidence/ci-run.json`; SARIF kept in the evidence bundle (F-3) | `<<from evidence/ci-run.json>>` |
| 9 | Coverage floors enforced (80 % lines / 70 % branches per domain) | CI `test` job step `coverage-summary.mjs --enforce` on the merged report; spec `tests/ci/coverage-summary.spec.ts`; coverage artefact `<<artefact name>>` | `<<per-domain numbers from the coverage artefact>>` |
| 10 | Consult route-JS ceiling | `scripts/ci/route-js.mjs --enforce-ceilings` (`/consultation/[id]` 480.5 kB gzip); `tests/ci/route-js.spec.ts` | `<<measured kB from the CI step>>` |
| 11 | Abuse suites green: webhook forgery, coupons, refunds, AI gating, prompt injection, no AI purchase path (PO-21) | `tests/security/abuse/*.spec.ts` in the vitest report (`evidence/summary.json`); triage SEC-14-B2-01..05 | `<<from evidence/summary.json>>` |
| 12 | Auth verification (AUTH-08/09, FT-05, FT-06, D-9 liveness, D5 baseline) | `tests/auth/verify-*.spec.ts`, pgTAP `session_liveness_14`, `review_fixes_11`, `session_policy`; triage SEC-14-019, SEC-14-024..036 | `<<from evidence/summary.json>>` |
| 13 | Risk acceptances recorded, none self-accepted | `docs/v2/RISK_REGISTER.md` RR-01..RR-18 (all "Proposed" or "Awaiting PO", RR-01 and RR-02 "Accepted under CTO delegation, PO to confirm") | PO signatures pending |
| 14 | Migrations 000200..000204 apply from scratch, schema snapshot and types in sync | `evidence/static-checks.json` (migration immutability, drift check); pgTAP files `security_fixes_14`, `session_liveness_14`, `security_fixes_b_14`, `review_fixes_14` | `<<from evidence/static-checks.json>>` |
| 15 | Zero retried tests | CI e2e and vitest job logs | `<<0 expected>>` |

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

# V2-13 DPDP lifecycle: verification

The results below come from tool output in `evidence/` and the linked CI run. None are hand-typed.

## Gate CI evidence (PR #42, merged)

| Run | Commit | Merge | Source |
|---|---|---|---|
| CI [46528562511](https://github.com/thecliniqai/cliniqai-app/actions/runs/46528562511) | `d3e0f2c59b9961a8199f32383f91bce00f83203b` (PR head) | `f547b5513f7aa45d55487f27b65a66c65266c5ae` (PR #42 into `feature/v2`) | `evidence/ci-run.json`, `evidence/ci-pgtap-report.tap` (from `scripts/phase-evidence.mjs --ci-run 46528562511`); GitHub run log |

`scripts/phase-evidence.mjs --ci-run 46528562511` reported:
- CI success at the head commit above: static, security, test, build and e2e all succeeded.
- pgTAP gate PASS: 108 files, 11916 tests, 0 failed.

From the run log:

| Step | Result |
|---|---|
| Vitest "Report gate" | `vitest-report-gate: files=460 tests=9166 passed=9166 failed=0 skipped/todo=0` |
| Playwright run summary | desktop-chrome 932, iphone-15 138, pixel-7 431, pwa-ipados 7, setup 8 passed; **Retried to pass (flaky): 0**; 0 failed |
| Latency budgets step | `23 passed` |

## Roadmap acceptance (V2-13)

- **Dry-run purge counts reviewed.**
  - The report is `evidence/retention-dry-run.json`. `scripts/dpdp/retention-report.mjs` wrote it on the local stack with the synthetic fixture: 20 rules, `all_match: true`.
  - The isolated reviewer (Sonnet, fresh context) checked every count against the fixture and the schedule. Verdict: "APPROVE THE HOUSEKEEPING RULES: yes". See 13-NOTES "CI notes".
- **Approval recorded after the isolated reviewer's check.**
  - The record is `13-APPROVAL.md`, rendered by `retention-report.mjs --approval` from the database rows.
  - It covers the 12 D-3 housekeeping rules, with 12 `retention.rule_approved` platform audit rows.
  - The production approval is PO action P-1.
- **Erasure end to end on synthetic patients:** `tests/e2e/privacy/erasure.spec.ts` (three devices) and `purge_execution.test.sql`.
- **Erased rows hidden from non-owner roles:** `patient_restriction_rls.test.sql` covers each role against each table, storage objects, and a fails-without proof.
- **Audit rows cannot be updated or deleted:** `audit_tamper.test.sql` covers every role and token forgery, and shows the seals detect a superuser edit.

## Earlier runs (not gate evidence; recorded for the retry policy)

Neither failure below passed on a retry.
- **PR #41 / #42, security:**
  - gitleaks flagged a false positive in #41's history: a retention rule key literal in a pgTAP line.
  - The line was rewritten and the branch squashed into #42. The PO deleted the old branch.
- **PR #42, static (CI on 82cfa715..d77377ee):**
  - V2-11's new ui-policy rule `window-dialog` flagged a local function named `confirm`.
  - It was renamed in d3e0f2c5.

- **PR #45 (this docs PR), e2e (CI 46541888166):**
  - `journey-09-clinic-isolation` failed on all three attempts: "clinic B's phone must not appear in clinic A's pages" found
    `+919000046516` in `/consultation/<B visit>`.
  - Root cause: the run's clinic-B patient (global-setup) drew its phone from `+91 90000xxxxx`, a 100,000-number range that many specs
    (V2-13's privacy e2e among them, with `+9190000<clock digits>`) also use for clinic-A patients. A clinic-A patient that shared the
    number made the "no clinic B data in clinic A's pages" marker match; it persisted across the retries, so all three failed. Not a data
    leak.
  - Fixed in this PR: the run's patients now get `+9196` plus 8 random digits and the privacy specs `+9199` plus 8 random digits, ranges
    no other spec uses.

- **PR #45, test (CI 46553468506):** V2-11's `tests/auth/review-fixes-11-db.spec.ts` MEDIUM-1 expected the eleventh re-auth attempt to be
  `rate_limited`, but got `ok: true`.
  - Root cause: the limiter counts in fixed 10-minute windows aligned to the epoch (000160). Eleven attempts that straddle a window
    boundary land in two buckets, so the result depends on the time of day.
  - Fixed in this PR: the spec starts its attempts at least 90 s inside a window (timeout 180 s).

## Not covered by CI (PO evidence, pending)

- Production dry run and approval of the housekeeping rules: P-1 (after deploy).
- Confirmation of the adopted schedule (P-2) and of D-13 (P-3).

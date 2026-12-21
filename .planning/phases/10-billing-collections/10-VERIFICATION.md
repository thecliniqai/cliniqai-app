# V2-10 Billing and collections: verification

The results below come from tool output in `evidence/` and the linked CI run. None are hand-typed.

## Gate CI evidence (PR #24, merged)

| Run | Commit | Merge | Source |
|---|---|---|---|
| CI [46213894139](https://github.com/thecliniqai/cliniqai-app/actions/runs/46213894139) | `bb7222623577eaf0ef5dbbf72de59888aabcf6c0` (PR head) | `4fb1b33f732a0218b2cc07aa4918af367b5eed6d` (PR #24 into `feature/v2`) | `evidence/ci-run.json`, `evidence/ci-pgtap-report.tap` (from `scripts/phase-evidence.mjs --ci-run 46213894139`); GitHub run log |

`scripts/phase-evidence.mjs --ci-run 46213894139` reported:
- CI success at the head commit above, with static, security, test, build and e2e all success.
- pgTAP gate PASS: 87 files, 10258 tests, 0 failed.

From the run log:

| Step | Result |
|---|---|
| Vitest "Report gate" | `vitest-report-gate: files=446 tests=8922 passed=8922 failed=0 skipped/todo=0` |
| Playwright run summary | desktop-chrome 856, iphone-15 130, pixel-7 374, pwa-ipados 7, setup 8 passed; **Retried to pass (flaky): 0**; 0 failed |
| Latency budgets step | `21 passed` |

Two `security/network-block` lines in the run summary are that spec's expected `test.fail()` case.

## Earlier runs on PR #24 (not gate evidence; recorded for the retry policy)

- **CI 46179893668** (head `3805a342`, before the review fixes): green.
- **CI 46192757178** (head `5689b506`):
  - The first attempt of the `test` job failed in "Pre-pull pg_prove" with `toomanyrequests: Data limit exceeded`, an image registry rate limit. pgTAP and Vitest did not run. `gh run rerun --failed` passed.
  - The e2e job had **1 test retried to pass**: `schedule/calendar.spec.ts` AC-5 on iphone-15. It was root-caused (the local Realtime tenant restarts every 10 minutes) and fixed in `92ea6b10`; see `10-NOTES.md` "Flaky root cause".
- **CI 46206896718** (head `92ea6b10`): every test passed with 0 retried. The lane then hit its 85-minute global limit during teardown; the limit was raised in `bb722262` (E-75).

Per-plan local tool output (lane rows, command latency) is in `evidence/10-01` to `evidence/10-06`, and the commands and counts are in `10-NOTES.md`.

## Approval

Gate approved by Claude under the CTO authority the PO delegated (6 Dec target). CI run and merge commit recorded above. The PO may overturn any decision in `10-NOTES.md`.

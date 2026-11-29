# V2-12B AI gateway and AI Scribe (Preview): verification

The results below come from tool output in `evidence-12B/` and the linked CI run. None are hand-typed.

## Gate CI evidence (PR #28, merged)

| Run | Commit | Merge | Source |
|---|---|---|---|
| CI [46296106380](https://github.com/thecliniqai/cliniqai-app/actions/runs/46296106380) | `6cf33fc15abe04d1b99e68f2bf2cbb58e6bef63d` (PR head) | `6f65dc440db420493949b9b636ea3f53da86cdb5` (PR #28 into `feature/v2`) | `evidence-12B/ci-run.json`, `evidence-12B/ci-pgtap-report.tap` (from `scripts/phase-evidence.mjs --ci-run 46296106380`); GitHub run log |

`scripts/phase-evidence.mjs --ci-run 46296106380` reported:
- CI success at the head commit above, with static, security, test, build and e2e all success.
- pgTAP gate PASS: 96 files, 10911 tests, 0 failed.

From the run log:

| Step | Result |
|---|---|
| Vitest "Report gate" | `vitest-report-gate: files=452 tests=8923 passed=8923 failed=0 skipped/todo=0` |
| Playwright run summary | desktop-chrome 876, iphone-15 131, pixel-7 388, pwa-ipados 7, setup 8 passed; **Retried to pass (flaky): 0**; 0 failed |
| Latency budgets step | `21 passed` |

Two `security/network-block` lines in the run summary are that spec's expected `test.fail()` case.

## Earlier runs on PR #28 (not gate evidence; recorded for the retry policy)

None of these failures passed on a retry. Each was root-caused and fixed in a commit; see `12B-NOTES.md` "CI forward-fixes".
- **CI 46262724542:** L1-R5 copy, route registries, nav-per-role, hosted-dump CHECK drift, and the register sheet on pixel-7.
- **CI 46272824095:** ui-policy `mono-font`. The 12A consent failures were fixed upstream in 12A (`9e1d0b50`).
- **CI 46281846299:** two 12A defects that depend on the time of day: the quiet-hours claim in pgTAP, and the developer-secrets axe transition.
- **CI 46289117309:** two earlier-phase defects that depend on the time of day:
  - the 09D check-in visit was booked at now + 1 h, which lands on the next clinic day;
  - the 09E stale-write test fails after the clinic's midnight. It failed on all three attempts, so it was not a retry-only pass.

## Not covered by CI (PO evidence, pending)

- AI-17 provider setup (GCP projects, caching and logging off, ZDR request, budget alert, DPA): PO actions 12B-P1 and 12B-P2 are pending.
- Live L3 eval report: PO action 12B-P3 is pending. It is a G5 precondition under planner rec C-1. The harness is proven on the stub here.
- The scribe ships switched off. Switching it on is 12B-P4, after 12B-P3.

## Approval

Gate approved by Claude under the CTO authority the PO delegated (6 Dec target). CI run and merge commit recorded above. The PO may overturn any decision in `12B-NOTES.md`.

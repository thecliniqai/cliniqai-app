# V2-13b SaaS subscriptions (PR 13b-i): verification

The results below come from tool output in `evidence/` and the linked CI run. None of them is typed by hand.

## Gate CI evidence (PR #43, merged)

| Run | Commit | Merge | Source |
|---|---|---|---|
| CI [46600322391](https://github.com/thecliniqai/cliniqai-app/actions/runs/46600322391) | `637a6c6ee5ce5c9728cb7b451ca21ac24a67d85a` (PR head) | `6c2bd8b6eba650e212608ec03c78e1aa060364b6` (PR #43 into feature/v2) | `evidence/ci-run.json`, `evidence/ci-pgtap-report.tap` |

`scripts/phase-evidence.mjs --ci-run 46600322391` reported:
- CI success at the head commit above: static, security, test, build and e2e all succeeded.
- pgTAP gate PASS: 115 files, 12685 tests, 0 failed.

From the run log:

| Step | Result |
|---|---|
| Vitest "Report gate" | `vitest-report-gate: files=473 tests=9431 passed=9431 failed=0 skipped/todo=0` |
| Playwright PR lane | `1528 passed`; **Retried to pass (flaky): 0**; the 2 expected failures are the network-block KNOWN-BUG controls |
| Latency budgets step | `23 passed` |

## Roadmap acceptance (V2-13b, the PR 13b-i part)

- **Signup, mandate, trial, day-15 debit, renewal, cancel and lock, on the Fake:**
  - e2e specs: `tests/e2e/onboarding/signup-checkout.spec.ts` and `tests/e2e/billing/owner-billing.spec.ts`.
  - pgTAP: `billing_provider`, `billing_lifecycle` and `owner_billing`.
- **Webhooks are verified and idempotent, and provider truth wins:**
  - `billing_provider.test.sql` and the webhook route specs: forged, replayed, oversize and unknown events are refused or recorded
    once.
  - The TypeScript and SQL lifecycle machines share one case table (`tests/billing/next-state-cases.ts`).
- **GST invoices:**
  - `saas_invoices.test.sql`, the tax-split table and invoice numbering.
  - The PDF golden hash (`tests/billing/invoice-pdf-golden`).
- **Retention:** `billing_retention.test.sql` checks the six rules: dry-run counts, live equals dry, and a second pass does nothing.
- **Reviews:**
  - An isolated reviewer (Sonnet) and an adversarial reviewer (Opus), then one fix round (13B-08a, migration 000185).
  - The triage is in 13B-NOTES.

## Earlier runs (not gate evidence; recorded for the retry policy)

- **CI 46584058891 (head 058dca92):** all five jobs green, but e2e had 2 retried tests, both on Pixel 7.
  - The tests: scribe opt-out/in, and the developer-secrets webhook.
  - Root cause: `staleDevice` aged the session while `/today` was still live.
  - Fixed in 637a6c6e (FF-15). It was not merged on the retry.
- Earlier 13b-i rounds are in 13B-NOTES, "13b-i PR #43: CI rounds".

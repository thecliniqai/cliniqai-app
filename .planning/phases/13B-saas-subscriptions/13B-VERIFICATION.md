# V2-13b SaaS subscriptions: verification (PR 13b-i #43 and PR 13b-ii #48)

The results below come from tool output in `evidence/` and the linked CI runs. None of them is typed by hand.

## Gate CI evidence

| PR | Run | Commit | Merge | Source |
|---|---|---|---|---|
| 13b-i #43 | CI [46600322391](https://github.com/thecliniqai/cliniqai-app/actions/runs/46600322391) | `637a6c6ee5ce5c9728cb7b451ca21ac24a67d85a` (PR head) | `6c2bd8b6eba650e212608ec03c78e1aa060364b6` | `evidence/13b-i/ci-run.json`, `evidence/13b-i/ci-pgtap-report.tap` |
| 13b-ii #48 | CI [47278398297](https://github.com/thecliniqai/cliniqai-app/actions/runs/47278398297) | `af145f82041b162553eb59ab23fd4077c286a9bf` (PR head) | `074b56b2376741d153d873aff4e860bf037351e1` | `evidence/13b-ii/ci-run.json`, `evidence/13b-ii/ci-pgtap-report.tap` |

`scripts/phase-evidence.mjs --ci-run <id>` reported for each run:
- **46600322391:** CI success at the head commit, with static, security, test, build and e2e all succeeded. pgTAP gate PASS: 115 files,
  12685 tests, 0 failed.
- **47278398297:** CI success at the head commit, with all five jobs succeeded. pgTAP gate PASS: 122 files, 13747 tests, 0 failed.

From the run logs:

| Step | 46600322391 (13b-i) | 47278398297 (13b-ii) |
|---|---|---|
| Vitest "Report gate" | `files=473 tests=9431 passed=9431 failed=0` | `files=484 tests=9726 passed=9726 failed=0` |
| Playwright PR lane | `1528 passed`; **Retried to pass (flaky): 0** | `1557 passed`; **Retried to pass (flaky): 0** |
| Latency budgets step | `23 passed` | `23 passed` |

In both runs, the two expected failures are the network-block KNOWN-BUG controls.

## Roadmap acceptance (V2-13b)

- **Signup, mandate, trial, day-15 debit, renewal, cancel and lock, on the Fake:**
  - e2e: `tests/e2e/onboarding/signup-checkout.spec.ts` and `tests/e2e/billing/owner-billing.spec.ts`.
  - pgTAP: `billing_provider`, `billing_lifecycle` and `owner_billing`.
- **Webhooks are verified and idempotent, and provider truth wins:**
  - `billing_provider.test.sql` and the webhook route specs.
  - One case table shared by the TypeScript and SQL lifecycle (`tests/billing/next-state-cases.ts`, now including the FUND transition).
- **GST invoices with the discount line, credit notes in the CN series:**
  - `saas_invoices.test.sql` and `refunds_credit_notes.test.sql` (credit notes sum exactly to the invoice; full refund of 88442 gives
    74950 + 6746 + 6746).
  - `tests/billing/credit-note-split.spec.ts` checks TypeScript against SQL.
  - The PDF golden hashes.
- **Coupons (SUB §14.10 criteria 1, 2, 4, 6, 8):**
  - `coupons.test.sql` and `review_fixes_13b_ii.test.sql`: kinds, caps with reservations, no stacking, IST windows, the carry rules,
    the reserve/begin interleavings, and the D-10 gate.
  - `tests/billing/coupon-race-db.spec.ts`: two parallel redemptions of a single-use code; fails without the lock.
  - e2e: `coupon-free-cycles`, `coupon-uat` and `coupon-limits` (uniform refusal; the 6th code is limited).
  - Percent and amount coupons are proven on the Fake behind `offer_coupons_enabled = false` (criterion 7 is PO action 13B-P8).
- **Refunds (SUB §14.10 criteria 3, 5):**
  - `refunds_credit_notes.test.sql` covers: idempotent settle, the cap, the 6-month guard, access unchanged, the Dashboard import, and
    a rejected refund freeing its headroom.
  - `tests/billing/refund-webhooks-db.spec.ts` (fails without the receipt lookup).
  - e2e: `refund-credit-note` (the owner downloads the credit-note PDF).
- **Retention:** `billing_retention.test.sql`, with six rules (000186); `saas_billing_8y` also counts refunds and invoiced redemptions.
- **Reviews:**
  - Each PR had an isolated reviewer (Sonnet) and an adversarial reviewer (Opus), then one fix round: 13B-08a (000185) and
    13B-08b (000194).
  - 13b-ii's one High (ADV-1, concurrent checkout freeing a linked reservation) is fixed. Its fails-without proof is recorded in
    13B-NOTES.

## Earlier runs (not gate evidence; recorded for the retry policy)

No PR was merged on a retry. Each retry below was root-caused and fixed.

| Run (head) | Retried test | Root cause | Fix |
|---|---|---|---|
| CI 46584058891 (058dca92) | 2 on Pixel 7 | `staleDevice` aged the session while `/today` was live | FF-15 |
| CI 46613667028 (docs #47, closed) | scribe @golden | a hex patient tag pseudonymised the shorthand's `BD` | FF-21 |
| CI 46630747082 (docs #47, closed) | journey-07 on iPhone 15 | cookies cleared under a live page | FF-22, `switchUser` |

During the 13b-ii merge, `message_governance.test.sql` failed on every branch from 2 Dec 2026: it enqueued at a fixed past night.
The fix is recorded as E-75.

Earlier rounds are in 13B-NOTES, "13b-i PR #43: CI rounds".

# V2-12A verification

Gate G4 (light). Approved by Claude under the PO's delegation (CTO authority, 6 Dec target); the PO may re-open it.

## Merge and CI (tool output: `evidence-12A/ci-run.json`)

- PR #26 merged into `feature/v2` as merge commit `2ba38e95` (head `9e1d0b50b4877b3f746f56f263189ba7b0824b3b`), `gh pr merge --merge`.
- CI run https://github.com/thecliniqai/cliniqai-app/actions/runs/46272950777, attempt 1, conclusion success: static, security,
  test, build, e2e all success. pgTAP report from the run's artifact: gate PASS, 94 files, 10765 tests, 0 failed.
- 0 retried tests: the e2e job reports 1386 passed / 367 skipped with no flaky line; no `--failed` rerun was used.
- Earlier red runs on the PR and their root causes (each fixed by a commit, never by a retry): 46237769150 (UI policy `vh`,
  ops.cleanup counts), 46244391137 (1-in-100 synthetic number collision in `inbound-retry-db`; pixel-7 register sheet submit
  below the fold after the consent field), 46263571886 (stale ai-l1 exceptions; gitleaks false positive on an RPC name),
  46269806582 (referral consent still inserted directly after 000164 revoked member inserts).

## Local evidence (`evidence-12A/`, `node scripts/phase-evidence.mjs … 1` on the parallel lane stack, commit 9e1d0b50)

- `summary.json`: Vitest 449 files, 8673 tests, 8665 passed, 8 failed, all in five files that need the default stack ports or
  tools absent on this VM (`tests/ci/diagnostics-script`, `tests/ops/{backup-roundtrip-db,restore-guards}` (no `age`),
  `tests/integration/auth/{password-auth,auth-config-applied}` (GoTrue mail to the lane's Mailpit)); all pass in CI.
- `pgtap-run-1.tap`: run after the full Vitest pass on the same database without a reset: 10650/10655; the 5 failures are
  state- or load-dependent (two 50 ms timing asserts, a trigram ranking and a VALIDATE case reading other run data, and
  `review_fixes_12a` 39 counting every patient at a shared synthetic number). The last is made data-independent in this
  close PR (now "at least our two"; the file passes 43/43 alone). CI's pgTAP (fresh database) is 10765/10765.
- `static-checks.json`: typecheck, eslint, inventory exit 0; `service_role_factories` = `lib/supabase/system.ts` only;
  `exception_register_entries` = 0 (ADR-0005 register empty: no `api_v1` service-role use).
- `audit-gate.txt`: PASS (1 high, jsondiffpatch via `ai@4`, waived until 2026-12-06, owner 12B-01). `npm-audit-summary.json`.
- `openapi-breaking.txt`: no breaking change against the baseline frozen in 12A-05.

## Acceptance (plan must-haves) and where each is proven

| Must-have | Proof |
|---|---|
| One SQL governance rule at enqueue and send | `message_governance.test.sql`, `tests/messaging/governance-db.spec.ts` (fails-without recorded, 12A-NOTES 12A-03) |
| Reminders only with consent, still booked at the same time, once per window | `appointment_reminders.test.sql`, `tests/jobs/reminder-scan-db.spec.ts` (fails-without: duplicate without the unique constraint) |
| Shared Postgres limiter, 429 + Retry-After | `rate_limits.test.sql`, two-instance Vitest (fails-without: 140 admitted at 120), `tests/e2e/security/public-token-rate-limit.spec.ts` |
| API v1 without the service role, scopes, no clinical data | `api_v1.test.sql`, `review_fixes_12a.test.sql`, `tests/api/v1-voice-bot-db.spec.ts` (fails-without: lookup without scope) |
| OpenAPI 3.1 generated from zod 4, breaking check | CI static job (`gen-openapi --check`, `openapi-breaking`) |
| Webhook secret shown once, never listed | `tests/webhooks/webhook-secret-masking-db.spec.ts`, `tests/e2e/settings/developer-secrets.spec.ts` |

## Reviews

One isolated review (Sonnet, whole diff) and one adversarial security review (Opus, security-sensitive files), fresh
context, pinned at 59c92d9d. Findings: 1 High (stored key hash usable as the credential), 7 + 2 Medium, Lows. One fix round
(12A-06a, migration 000164): every High/Medium fixed with a fails-without proof (12A-NOTES "12A-06a"); the High re-checked by
catalogue query after the fix (`authenticated` has no SELECT on `api_keys.key_hash`). Backlog items with owners in 12A-NOTES.

## PO actions

`.planning/PO-ACTIONS.md` §8, 12A-P1..P7 (MSG91 template approval and footer re-approval, webhook header, `RATE_LIMIT_KEY_SECRET`
on staging/production before deploy, API v1 enablement and key re-issue, voice-bot DPA, header rename FYI).

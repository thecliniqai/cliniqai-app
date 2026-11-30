# V2-13b SaaS subscriptions & billing: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | Branch `v2/phase-13b-saas-subscriptions` off `origin/v2/phase-11-profile-registers-settings` at b25b5df0 (contains feature/v2 385a02f5 and the 13B plan). feature/v2 is merged in (merge, not rebase) each time V2-11 or V2-13 lands. | V2-13b needs V2-11 (owner TOTP, requireRecentAuth); orchestrator instruction. |
| E-2 | ONE PR for 13b-i and 13b-ii (13B-01..07), one isolated (Sonnet) + one adversarial (Opus) review over the whole diff, one fix round (08a and 08b folded into one, migration 000194). | Both PRs would wait for V2-13 anyway; one review/CI cycle saves a day against 6 Dec (lean process). |
| E-3 | Provisional migration numbers 000190-000197 (map in EXECUTOR-BRIEF.md), renumbered at merge time to sit just above feature/v2's max, plan order kept. | migration-immutability gate accepts only numbers above feature/v2's max; V2-13 takes the block after 000175. |
| E-4 | CTO-1 accepted: multi-branch Recurring Payments mode deferred to v2.1. | Accepted by the PO's delegation (orchestrator brief). |
| E-5 | Plans run one at a time by fresh executor agents on the lane stack (`clinicos13b`, offset 4000); V2-13-dependent parts (retention registry rows, tenant/auth-user deletion, webhook payload nulling) are built last, after V2-13 merges. | One stack, one executor; V2-13 not merged at start. |

## Forward-fix items

## Deferred to V2-13 merge

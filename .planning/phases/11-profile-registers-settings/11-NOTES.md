# V2-11 Profile, registers, staff and settings, public pages: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | Branch `v2/phase-11-profile-registers-settings` off `origin/feature/v2` at 29551811 (V2-10 close merged). | The plan's branch name; the plan was already on feature/v2. |
| E-2 | Planner recommendations X-1..X-4 accepted as written. | Accepted by the PO's delegation brief. |
| E-3 | Plans are built one at a time by fresh Opus executor agents on the one local stack (brief: `EXECUTOR-BRIEF.md`), `npm run stack:recycle` between them; both reviews by fresh Opus agents. | Keeps each executor's context on one plan; the stack is single-user; the delegation brief asks for Opus reviews. |
| E-4 | V2-10 carry-overs are a small plan 11-00 run first: 10-P5 (live client rejoins when the heartbeat finds a missed `clinic_versions` change while joined, setAuth before subscribe, with a recovery test) and F-9 (today_board p95 vs the per-row `invoice_balance` call, set-based fix if so). 10-P4 (Collections nav entry for holders of the billing collections read permission) is built in 11-03 with the nav update. | CTO decisions from V2-10 (yes on 10-P4 and 10-P5); 11-00 touches no screen the later plans rebuild. |
| E-5 | Git identity for commits is `Claude <noreply@anthropic.com>` passed per command. | No configured identity in the checkout; matches earlier phases. |

## Forward-fix items

(none yet)

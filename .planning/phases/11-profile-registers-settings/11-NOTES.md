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
| E-6 | (11-00) 10-P5: the rejoin rule lives in the pure live core (`lib/live/live-core.ts`): a check that finds a missed version while SUBSCRIBED (the existing `live_dropped` case) opens a 2 s grace; no frame at all on the channel in that window = deaf: badge not Live, `deps.rejoin()`. Backoff: first rejoin at once, then a gap of 30 s doubling to 300 s, reset by any signal; a still-deaf channel is retried on a later beat once the gap allows. | The grace avoids rejoining on a broadcast that merely raced the check (frames arrive ~12 ms after commit); the backoff bounds a server that keeps a join deaf; deafness clears on any frame or a new join so a quiet clinic stays Live. |
| E-7 | (11-00) The channel handling moved out of `provider.tsx` into `lib/live/live-channel.ts` (pure, fake-client testable): setAuth before every subscribe (N1), a join awaits the previous channel's removal (realtime-js returns the existing channel of the same topic until it is removed), statuses/frames of a non-current channel are ignored, at most one rejoin in flight. | A Vitest of the provider would need a DOM/React harness the unit lane does not have (node environment); the module keeps the provider a thin wiring layer. |
| E-8 | (11-00) 10-P5 e2e not extended: the deaf state needs the local Realtime tenant's 10-minute rebalance inside the measured window (10-NOTES reproduction took 10.5 min per case); the Vitest recovery test covers the logic, the existing live e2e specs were re-run for regressions. `calendar.spec.ts`'s `monthDelivers` probe is kept. | Not cheap; the brief makes the e2e optional ("if cheap"). |
| E-9 | (11-00) F-9 fixed in NEW migration `000150_today_board_balance.sql` (today_board CREATE OR REPLACE from its 000143 body; the board's live invoices in a CTE `inv`, their net paid in one aggregate `bal` = Σ payments - Σ refunds over `invoice_id IN (inv)`, joined). 11-PLAN's migration numbers shift by one: 000151_registers, 000152_patient_profile, 000153_staff_lifecycle, 000154_session_policy_auth_events, 000155 review fixes. | Measured cause (p95 412.9 -> 191.7 ms, see 11-00); 000150 as the orchestrator directed; same signature and ACL. |
| E-10 | (11-00) `scripts/perf/command-latency.ts` `refund_payment` now passes `p_expected_version` (read with the admin client outside the timed region). | Since 000145 L-3 every timed call was INPUT_INVALID (105 of 105 failed in 10-06 and in this run's baseline): the row timed the error path. |

## Forward-fix items

- 11-00 FF-1 (low): `live_dropped` RUM count semantics, see "## 11-00", Forward-fix items.

## 11-00 V2-10 carry-overs

Scope (E-4, orchestrator brief): A = PO action 10-P5 (the live client rejoins a channel that stays SUBSCRIBED but deaf); B = F-9 (today_board p95).

### A. 10-P5: deaf channel rejoin
- `lib/live/live-core.ts`: a heartbeat/visibility/wake check (not a join check, on a channel joined before it started, after a first confirmation) that finds a
  version the channel never delivered while SUBSCRIBED opens a 2 s grace (`DROP_GRACE_MS`); no frame at all in it = deaf: the badge stops saying Live and
  `deps.rejoin()` is asked. Backoff `REJOIN_MIN_GAP_MS` 30 s doubling to `REJOIN_MAX_GAP_MS` 300 s, reset by any signal; a still-deaf channel is retried on a
  later beat once the gap allows; never while the tab is hidden. Deafness clears on any frame or a new SUBSCRIBED (E-6).
- `lib/live/live-channel.ts` (new, pure): open / close / refreshAuth / rejoin; `realtime.setAuth()` before every subscribe (the 09E PR 2 N1 pattern), a join waits
  for the previous removal, frames/statuses of a non-current channel are ignored, one rejoin in flight (E-7). `lib/live/provider.tsx` wires it
  (`store.setRejoin`), behaviour otherwise unchanged (60 s close after hidden, refresh on visible/online, cleanup registry).
- Found during the e2e run and fixed before commit: the first build also treated the join's own check (seen starts at 0, so the first confirmation always
  "moves") as a drop and rejoined 2 s after every page load; `convergence.spec.ts` B-13 caught it (`no state call while hidden` Expected 0, Received 1, desktop
  and pixel-7) and B-12 (`one state read` Expected 1, Received 2). Fixed with `check(join)` / `canFindDeaf`; unit case added.
- Tests: `tests/live/live-channel.spec.ts` (new, 5 cases, fake realtime client + the real core and channel module): join applies the token first; deaf channel
  -> heartbeat finds schedule 1 -> no frame in the grace -> `remove:0, setAuth, subscribe:1` with the new token, badge not Live, old channel's late CLOSED
  ignored, new join Live, the new channel's signal applies (seen 2, one re-read), a frame on the removed channel ignored; a broadcast inside the grace = no
  rejoin; the join check's first confirmation = no rejoin; bounded (double rejoin runs once; deaf again inside the gap not rejoined, badge not Live; rejoined by a
  beat after the gap).
- e2e (E-8: the real rebalance case is not cheap): `tests/e2e/live/convergence.spec.ts` B-12 extended: after the beat converges the board, exactly one
  `phx_join` of `realtime:today:` follows (counted in `dropBroadcastFrames`, `tests/e2e/support/today-page.ts`), the badge returns to Live and no second board
  read; the state-read assertion admits the rejoin's own check (1..2).
- Fails-without (local edit, restored): `suspectDrop()` call commented out -> `tests/live/live-channel.spec.ts`: `Tests  2 failed | 2 passed (4)`,
  `AssertionError: expected +0 to be 1` (the recovery case and the bounded case). `if (canFindDeaf)` removed -> the join-check case red:
  `AssertionError: expected 1 to be +0`.

### B. F-9: today_board p95
- Measured (`npx tsx scripts/perf/command-latency.ts --out ...`, evidence `evidence/11-00/command-latency-{before,after}.json`, same VM, no recycle between):
  before (HEAD, 000143 body) `read: today_board p50 357.7 ms p95 412.9 ms p99 445.3 ms`; after 000150 `p50 160.7 ms p95 191.7 ms p99 212.1 ms`. 09E evidence:
  p95 143.5 (09E-06), 213.5 (09E-12), 188.2 (09E-13), 157.5 (H-1), 184.8 (09E-09); V2-10: 391.7 (10-05), 503.2 (10-06). Cause confirmed: the per-row
  `private.invoice_balance` call (SQL function with SET search_path, never inlined, the 000145 M-1 cause). Still over its 150 ms report-only target as in 09E.
- Fix: `supabase/migrations/000150_today_board_balance.sql` (E-9): today_board CREATE OR REPLACE from its 000143 body; the live invoices per board visit in CTE
  `inv` (DISTINCT ON, same order and filters), net paid in one aggregate `bal` (Σ payments - Σ refunds, `invoice_id IN (inv)`), joined. Signature, ACL,
  INVOKER, STABLE unchanged (schema snapshot: only today_board's body_md5 moved).
- Parity: `supabase/tests/database/today_board_balance.test.sql` (new, 9): every invoice part's `paid` equals `private.invoice_balance(id).net_paid` as text
  (owner and receptionist front mode 6/6, owner doctor mode 3/3, p_doctor_id 3/3, again after a new payment), exact values
  `1=0,2=400.00,3=1000.00,4=250.75,5=450.00,6=0.00` (no payment, one, three, paise, two part refunds, full refund; void and cancelled no invoice), doctor and
  nurse no invoice part. `today_board.test.sql` and `cancel_void_refund.test.sql` unchanged and green.
- schedule_range: not the same cause. Its last body is 000130 (09E) and reads no invoice; p95 was already 368.9 / 435.2 ms in 09E-12 / 09E-13 evidence and is
  351.7 (before) / 381.2 (after) here. Left as is (09E-accepted spread).
- E-10: `command-latency.ts` `refund_payment` passes `p_expected_version`: before `refund_payment: 105 of 105 calls failed (first: INPUT_INVALID)`, after
  `errors: 0`, `p50 16.9 ms p95 19.4 ms`.
- No latency ceiling touched.

### Registries
`app/api/ready/expected-migration.ts` 000145 -> 000150; `scripts/drift/schema-snapshot.txt` (`--write` 3086 lines, `--check` PASS); `npm run db:types` no diff;
`scripts/ci/assert-pgtap-report.mjs` FLOOR 10258 -> 10267 (10258 + today_board_balance 9) + REQUIRED_FILES; `scripts/ci/assert-vitest-report.mjs` REQUIRED_FILES
+ `tests/live/live-channel.spec.ts`. No action, route, command, grant or P0001 reason added.

### Commands run (counts from tool output)
- `npx supabase db reset --local`: exit 0.
- `npx supabase test db today_board_balance today_board cancel_void_refund`: first run `Failed 2/9` (my doctor-mode cases assumed the doctor role has
  billing:view; it does not; cases corrected), then `today_board_balance ... ok`, `today_board ... ok`, `cancel_void_refund ... ok` (140 tests over the 3 files).
- `npx vitest run tests/live tests/today tests/api/readiness-probe-db.spec.ts`: `Test Files 14 passed (14)`, `Tests 144 passed (144)`; after the join-check fix
  `npx vitest run tests/live/live-channel.spec.ts tests/live/live-core.spec.ts`: `Tests 51 passed (51)`.
- `npm run typecheck`: clean. `npx eslint .`: `0 errors, 381 warnings` (none in changed files). `npm run inventory`: exit 0, `flagged: 0`.
  `npm run ci:ui-policy`: PASS.
- `npm run e2e:build` then `npx playwright test tests/e2e/live tests/e2e/today/today-live.spec.ts tests/e2e/schedule/schedule-live.spec.ts --project=desktop-chrome
  --project=pixel-7 --project=iphone-15 --retries=0`: first build `3 failed, 56 passed` (the join-check defect above), after the fix `59 passed (6.0m)`.
- Same build: `npx playwright test tests/e2e/schedule/calendar.spec.ts tests/e2e/shell/bootstrap.spec.ts tests/e2e/shell/clinic-switcher.spec.ts
  tests/e2e/shell/back-resume-keyboard.spec.ts` (3 projects, `--retries=0`): `53 passed (4.4m)`, `5 skipped` (the specs' own project skips).

### Security-sensitive files
`supabase/migrations/000150_today_board_balance.sql` (an INVOKER read under RLS; no grant change), `supabase/tests/database/today_board_balance.test.sql`,
`lib/live/live-channel.ts` / `lib/live/provider.tsx` (the Realtime token is applied before every join, as before).

### Forward-fix items (11-00)
- FF-1 (low): `live_dropped` is still recorded for a join check's first confirmation and for a version learned across a reconnect (pre-existing metric
  semantics; the rejoin rule no longer uses those cases). Count only `canFindDeaf` checks when V2-14 reviews the RUM catalogue.

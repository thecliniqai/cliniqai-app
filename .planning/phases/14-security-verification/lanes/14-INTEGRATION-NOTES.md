# PR-2 integration notes (lead merge step, V2-14 close)

Branch `v2/phase-14-close`, worktree `clinicOS-wt-pr2`, base after the five lane merges `9a6694c7`. Integration stack
`clinicospr2lead` (offset 500: API 54821, DB 54822); every DB command ran with `CLINICOS_LANE_PORT_OFFSET=500`.

## Decisions

| # | Decision |
|---|---|
| I-1 | Matrix (B3 report): `clinical_notes` UPDATE and `queue_tokens` UPDATE are `rpcOnly`; `TARGET_SIU_05_02B["public.queue_tokens"] = [perm(appointments:view), rpc_only, rpc_only]` (the spec reads `ruleText` of select/insert/update, so `rpc_only` is the generator's text). |
| I-2 | D-9 in the generator: every principal gets an `auth.sessions` row (id = its user id) and `session_id` in its claims, so the matrix runs on live sessions. `REVOKED_SESSION_CELLS` (api_keys update, webhook_subscriptions delete) re-run every principal admitted with a live session using a session id with no row: expected `0` (RLS filters). 18 cells, full-access shard only. |
| I-3 | SEC-14-019/020/021/023 acceptance tests un-skipped, SEC-14-B2-01 `it.fails` -> `it`; comments name the fix (000201 commit `1600a7ef`, B2 fix `67994b31`, SEC-14-020 app fix `1dbfb3ff`). |
| I-4 | 000203 restates `private.rate_limit_policies()` (000192 body, the latest; no later migration redefines it) and `private.available_slots_core` / `private.slot_board_core` from `pg_get_functiondef` on the stack at 000202 (000199 bodies). Grid filter: `g_end > g_start AND (g_start AT TIME ZONE v_tz) = <local start>`. A slot that starts before the gap and ends inside it on the wall clock keeps its real length (e.g. 01:30-03:00 EDT = 30 min); with a slot length that does not divide the hour such a slot can overlap the first slot after the gap (DST zones only; Asia/Kolkata has none). |
| I-5 | `reportClientRenderError`: `enforce(db, "client_error.user")` after `resolveServiceContext()`, silent `{ ok: true }` when limited, `onError: "open"`. `client-error-action-db.spec.ts` empties the user's bucket per case (its cap case calls 53 times, over the per-minute budget by design); the limiter itself is proven in `rate-limit-guard.spec.ts`. |
| I-6 | Harness: `auth-config-applied` and `password-auth` use `LOCAL_MAILPIT_API_URL` (54324 + offset; on a lane stack they used to read the DEFAULT stack's Mailpit); `diagnostics-script` uses `localDbContainer()` and `54322 + lanePortOffset()`. Offset 0 resolves to the old literals. |
| I-7 | `floor=11336` (B1 note): not a bug. `11336` is the FLOOR of the main checkout (`/home/sid/clinicOS`, `v2/phase-11-close`); B1's gate command ran from there (agent shells reset to the main checkout). In this worktree the script prints its own FLOOR (`floor=22315`, below). |
| I-8 | D-9 knock-on found by the full run: `tests/security/abuse/refund-replay.spec.ts` admin leg called `platform_refund_payment_once` with claims without `session_id` (all ten refused: `expected 0 to be 3`). The synthetic admin now has an `auth.sessions` row named in its claims. |
| I-9 | `rate_limits.test.sql` #1 (the closed policy list) gains `client_error.user:60:10:user` (it failed in the first full pgTAP run). |
| I-10 | `age` was missing on this worktree (`backup-roundtrip-db`, `restore-guards` failed to load); installed with the repo's own `ops/bin/install-age.sh` (pinned, SHA-256 verified, into the git-ignored `.cache/ops-bin`). Environment only. |

## Commits (on `v2/phase-14-close`, not pushed)

`7af79627` authz matrix on live sessions + rpc-only cells + revoked-session cells; un-skips · `fc2bc99b` 000203 + app limiter +
DST pgTAP · `6a56b41b` lane-aware harness · `0138fde5` registries (EXPECTED_MIGRATION, snapshot, pgTAP FLOOR/REQUIRED_FILES) ·
`760f47e4` refund-replay live session · `2a079ca9` vitest FLOOR/REQUIRED_FILES · this notes commit.

## Fails-without records

| Item | Without the fix | With |
|---|---|---|
| D-9 revoked-session cells (generator) | `session_is_live()` dropped from `api_keys_update` / `webhook_subscriptions_delete` (ALTER POLICY on the stack, then db reset): `authz_matrix` **Failed 18/9318** (tests 9301-9318, all the revoked-session cells) | 9318/9318 |
| 000203 limiter + DST (`security_fixes_b_14`) | stack at 000202: tests 1-6 failed (no `client_error.user` row; `available_slots_core` / `slot_board_core` `error:22000`), then the file aborted at test 7 with `range lower bound must be less than or equal to range upper bound` (**Failed 14/14**) | 14/14 |
| `schedule_range` 19-19c | stack at 000202: aborted at 19 (`have: error:22000`; **Failed 10/88**, 78 run) | 88/88 |
| `reportClientRenderError` guard leg | `if (!limit.ok) return { ok: true }` replaced by `void limit`: `expected 1 to be +0` (the report was stored with the bucket full) | 19/19 (rate-limit-guard) |
| SEC-14-019/020/021/023, SEC-14-B2-01 | recorded by lanes B5 / B3 / B4 / B2 on the unfixed tree | pass un-skipped (77/77 with tests/authz) |

## Verified (integration stack, offset 500; counts copied from tool output)

- `npm run stack:recycle` (exit 0) → `npx supabase db reset --local` (applies through 000203) → `npm run test:pgtap`:
  `Files=133, Tests=22315 ... Result: PASS`; `node scripts/ci/assert-pgtap-report.mjs pgtap-2.tap`:
  `pgtap-report-gate: files=133 tests=22315 passed=22315 failed=0 skipped/todo=0 floor=22315 required=133` / `PASS`.
- Full `npx vitest run` (same stack, right after): `Test Files  533 passed (533)`, `Tests  10404 passed (10404)`, `Errors  1 error`;
  `node scripts/ci/assert-vitest-report.mjs vitest-2.json`: `files=533 tests=10404 passed=10404 failed=0 skipped/todo=0 floor=9884
  required=402` / `PASS`. The 1 error is a Vitest worker RPC timeout (`[vitest-worker]: Timeout calling "onTaskUpdate"`, birpc's
  fixed 60 s), not a test: it appeared in both 45-minute single-worker full runs, never in a targeted run (p0-12 lint gates alone 53/53,
  p1-34 + guard-actions 1225/1225, no error). Probable cause: the type-aware ESLint lint-gate specs hold the worker's event loop for
  ~97 s in one test (p0-12 99 s, p1-34 97 s per the JSON report), so a pending RPC times out. Not root-caused further; `vitest run`
  exits 1 on it. CI runs the suite sharded (shorter per-worker runs). Open item for the lead (see below).
- Guard specs: included in the full run (all pass); `guard-actions` + `p1-34` re-run 1225/1225; `rate-limit-guard` 19/19.
- `npm run typecheck` pass; `npx eslint .` `0 errors, 203 warnings`; `npm run inventory` `"flagged": 0, "noted": 5`.
- `node scripts/ci/migration-immutability.mjs --base origin/feature/v2`: `PASS (... 178 applied unchanged; 3 new above 200)`.
- `npx supabase db advisors --local --type security --level warn --fail-on error`: exit 0; WARNs `extension_in_public` pg_trgm
  (SEC-14-015, PO) and `unsupported_reg_types` `private.retention_rules.executor` (SEC-14-B3-07). Nothing new from 000203.
- `npx supabase db lint --local --level error --fail-on none` + `node scripts/ci/db-lint-gate.mjs --input db-lint.json`:
  `db-lint-gate: PASS` (one allowlisted entry, `private.ret_clinical_files_horizon`).
- `CLINICOS_LANE_PORT_OFFSET=500 npm run e2e:build`: exit 0 (`output scan clean (2934 files)`). `npx playwright test
  --project=desktop-chrome`: `1012 passed (1.3h)`, `11 skipped` (the project-gated `test.skip` for phone/desktop-only cases),
  JSON `unexpected 0, flaky 0`, 0 retries.
- `grep -rn "it.skip|it.fails|describe.skip|test.skip(" tests/` outside `tests/e2e`: nothing.

## Registries

EXPECTED_MIGRATION `000203`; schema snapshot regenerated (3 function body hashes: `rate_limit_policies`, `available_slots_core`,
`slot_board_core`); `types/database.ts` unchanged (no public signature change); authz files regenerated. pgTAP `FLOOR = 22315`
(history line with arithmetic) and REQUIRED_FILES + `authz_matrix_access`, `authz_surfaces`, `security_fixes_b_14`
(`security_fixes_14`, `session_liveness_14` already added by B3). Vitest `FLOOR = 9884` (95% of 10404) and REQUIRED_FILES + 19
PR-2 specs.

## Proposed 14-TRIAGE rows (for B5 / the lead)

| ID | Source | Finding | Severity | Status | Proof | Commit |
|---|---|---|---|---|---|---|
| 06-04a | B4 | no per-user limiter on `reportClientRenderError` | Low | Fixed | `security_fixes_b_14` #1-4; rate-limit-guard leg | `fc2bc99b` (000203) |
| 09E N7 | B4 | DST gap fails the whole schedule range (22000) | Low | Fixed | `security_fixes_b_14` #5-14; `schedule_range` 19-19c | `fc2bc99b` (000203) |
| SEC-14-INT-01 | integration | lane specs read the default stack's Mailpit / db container on a lane stack | Info | Fixed (harness) | 3 specs pass at offset 500 | `6a56b41b` |

## For the lead

1. Vitest `Errors 1 error` (worker RPC timeout, above): all 10404 tests pass and the report gate passes, but `vitest run` exits 1.
   Options: run the type-aware lint-gate specs in their own Vitest project/pool, or move their ESLint run to a child process. Not done here.
2. 000203 DST note (I-4): a slot straddling the gap with a slot length that does not divide the hour can overlap the first slot after the gap; DST zones only.

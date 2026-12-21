# PR-2 B-close fix round (V2-14 close): adversarial review fixes, gates, harness

Branch `v2/phase-14-close`, worktree `clinicOS-wt-pr2`, integration stack `clinicospr2lead` (offset 500: API 54821, DB 54822).
Every DB command ran with `CLINICOS_LANE_PORT_OFFSET=500`. Inputs: `reviews/v214-review-adversarial.md`, `14-INTEGRATION-NOTES.md`.

## Decisions

| # | Decision |
|---|---|
| F-1 | ADV-01/02 design: both layers. (a) The control: `REVOKE UPDATE` (table level) on `patients` / `tenants` from `authenticated, anon`, then a column grant of exactly the fields a request path writes through the user client (patients: `features/patients/service.ts` updatePatient, `features/terminology/service.ts`, `features/patients/profile-service.ts` AI objection; tenants: `features/clinics/profile.ts`, `features/settings/service.ts` x3, `features/referrals/service.ts` directory listing). (b) Defence in depth: BEFORE UPDATE triggers `patients_lifecycle_guard` / `tenants_lifecycle_guard` refuse a change to a lifecycle/system column while `current_user IN ('authenticated','anon')` (`42501 LIFECYCLE_COLUMN_READONLY`). Why it cannot break legitimate flows: every writer of those columns runs as the owner. The definer commands are `privacy_request_decide` -> `private.restrict_patient`, `execute_privacy_request`, `privacy_request_withdraw`, `patient_restriction_lift` and `patient_reply_opt_out_apply`. The INVOKER writers (`private.purge_finish_tenant`, `restrict_patient`, `ret_clinical_files_horizon`, `ret_patient_identity_horizon`) are EXECUTE postgres-only and are reached through definer / `retention_execute`. A column grant does not bind the owner, and inside a definer `current_user` is postgres, so the guard does not fire. This was checked by catalog query (all functions whose body updates patients/tenants, with secdef flag and EXECUTE grantees). |
| F-2 | `allergies` stays in the patients column grant: it has its own guard (`patients_clinical_fields_guard`), and the clinical roles' direct write is an approved, tested path (`domain_policies.test.sql`). `whatsapp_opt_out`, `preferred_language`, `guardian_*`, `hfr_facility_id`, `national_health_id` are not granted (no request path writes them directly; opt-out is the definer reply path). Tenants `phone`, `email`, `logo_url`, `registration_number` are not granted (no request path writes them; re-grant with the feature that edits them). |
| F-3 | The guard does not cover `objected_at` / `objection_recorded_by` (the stamp trigger rewrites them on a legitimate `ai_processing_objected` change; trigger order is by name) nor `created_by` (`patients_actor_guard` already). The column grant covers all three. |
| F-4 | Five older pgTAP cells restated for the column grant (same counts). `actor_bindings_audit` #24: the soft delete is now the owner path, so the fixture marks the patient erased directly and the receptionist then records the audit. No app code writes `is_deleted`/`status` (`erasePatientRecord` no longer exists). `ai_quota` #38 and `reverify_integrity` #50 now expect `permission denied for table patients` (the column grant is ahead of the stamp trigger and the actor guard). `front_desk_review_fixes` #6 checks the profile column grant. `definer_functions` #2 drops `anon` from restricted_lookup / retention_active. |
| F-5 | ADV-04 sweep: five `private.*` functions were anon-executable (`restricted_lookup`, `retention_active`, `privacy_active`, `audit_log_hash`, `platform_audit_hash`); none was PUBLIC-executable. EXECUTE was revoked from `PUBLIC, anon` for all five. `anon` has no USAGE on `private`, so no working path is lost. `authenticated` / `service_role` keep theirs (RLS helpers, triggers). |
| F-6 | ADV-03: fixed in SQL (the cap lives in `public.ops_ingest_error`, the cheapest correct place). `CSP_VIOLATION` events get their own new-fingerprint cap `ops.error_sink_csp_daily_cap()` = 100/day and their own counter `ops.error_event_overflow.csp_dropped`. Real errors count only non-CSP fingerprints against the 500 cap. The `error_sink_overflow` alert (sums `dropped`) is unchanged, so a CSP flood does not page anyone. The ops_ingest_error body is restated from `pg_get_functiondef` at 000203; only the 000204-marked lines change. |
| F-7 | 000203 DST edge: the grid keeps a slot only if its real end is not after the start of the next kept slot of the same shift (`lead()` over the shift's slots after the gap filter). 45-minute slots on 2031-03-09 New York: 01:45 EST (ends 03:30 EDT) is dropped, 01:00 and 03:15 stay. 30-minute slots are unchanged (01:30 ends exactly at 03:00 EDT; `security_fixes_b_14` dst 1-10 still pass). Shifts are partitioned (`WITH ORDINALITY`), so overlapping shift configs are not newly affected. |
| F-8 | Coverage gate (D-5): `coverage-summary.mjs --enforce` runs in the CI `test` gate job after the shard merge. Per-shard thresholds are not used. It fails on a domain below 80 % lines / 70 % branches, a domain with 0 matched files, or a missing summary. Domain dirs are matched as path segments, so runner and local absolute paths both work. Floors are unchanged. |
| F-9 | Route-JS ceiling (D-7): `ceilings: {"/consultation/[id]": 480.5}` (kB = 1024 B gzip -9, 471.1 + 2 %). `--enforce-ceilings` exits 1 over a ceiling or when a ceiling route is missing from the build. Budgets stay report-only until V2-15. |
| F-10 | ADV-05: expected body hashes are pinned in `scripts/ci/semgrep-vendor-check.mjs` (`EXPECTED_SHA256`), so a rule edit needs two visible edits. A pin without a file, or a file without a pin, fails. |
| F-11 | Item 9 root cause (measured, not guessed). A diagnostic preload (`--require`, records any event-loop gap > 5 s per process; scratch only, not committed) ran in a full run reproducing `Errors 1 error`. It found the longest worker stall was **74 488 ms** during `tests/ops/backup-roundtrip-db.spec.ts`. That spec runs `backup.sh` and the aws container through `spawnSync`; back-to-back sync tests chain via microtasks, so the loop never turns. Other stalls: `hosted-dump-diff` 44.8 s, `guard-actions` 23 s, `drill-lib-db` 23 s. The lint-gate specs stalled at most 8.6 s, so the earlier ESLint hypothesis is ruled out. birpc's 60 s timer fired on the pending `onTaskUpdate`. The 60 s is hard-coded (`DEFAULT_TIMEOUT` in vitest 3.2.7's birpc), so there is no config knob. Smallest repro: backup-roundtrip alone on the unfixed spec gives a 56.4 s contiguous stall (just under 60 s on an idle machine; 74 s under full-run load). Fix: `tests/helpers/spawn-async.ts` (spawnSync result shape, non-blocking) for backup-roundtrip's `backup()` / `aws()` and for hosted-dump-diff's dump and diffs. No assertion changed. After the fix, both specs together log no stall > 5 s. |
| F-12 | Lane-rule fix found on the way: `hosted-dump-diff.spec.ts`'s scratch-database check ran `docker exec supabase_db_clinicos` (the DEFAULT stack). It now uses `localDbContainer()` (same as I-6). |

## Fails-without records

| Item | Without the fix | With |
|---|---|---|
| ADV-01/02/04/03 (`review_fixes_14.test.sql`, stack at 000203) | **Failed 41/71** (ran 61, aborted at `column o.csp_dropped does not exist`). Failing cells: 1-2, 4-11, 13-14, 16-23, 25-26, 28-35 (receptionist/doctor/owner could set anonymised_at, files_purged_at, erased_at, erasure_reason, status, is_deleted, id, created_at, objected_at, objection_recorded_by; tenant_id and created_by were already refused by WITH CHECK / actor guard), 42-43 (catalog: all 12 columns UPDATE-able; guard absent), 45, 47-48, 50, 53-54, 56 (owner/admin set tenants.purged_at / created_at; catalog), 58 (5 anon-executable private functions), 61 (130 CSP fingerprints stored vs cap 100) | 71/71 |
| 000203 DST overlap (section E alone, stack at 000203) | **Failed 4/5**: `have: [[60, 45], [105, 45], [195, 45]]` (01:45 slot 45 min real, overlapping 03:15), overlaps 1 in both functions | 5/5 (inside the 71) |
| Coverage gate / route-JS ceiling / semgrep pins (scripts at HEAD~, new specs) | `coverage-summary.spec.ts` failed to load (no exports in the old script); `route-js.spec.ts` 5 failed / 15; `semgrep-vendor-check.spec.ts` 2 failed / 5 | 9/9, 15/15, 5/5 |
| Item 9 (worker RPC timeout) | full run 1 (all fixes but item 9): `Test Files 536 passed (536)`, `Tests 10441 passed (10441)`, `Errors 1 error` = `[vitest-worker]: Timeout calling "onTaskUpdate"`, with a 74 488 ms stall in backup-roundtrip's worker | see the final run below |

Scheduling coverage specs are new coverage, not fixes of a hole. They assert stored outcomes and pass: `appointment-system-db` 14/14, `waitlist-service-db` 7/7.

## Coverage (D-5; local lower bound, not the CI merged number)

The command was `vitest run <the 15 specs that import features/appointments/system.ts or features/waitlist/*> --coverage.enabled --coverage.include=features/appointments/** --coverage.include=features/waitlist/**`. `features/waitlist/actions.ts` is not loaded by these specs (0/38 here; 37/38 lines, 13/14 branches in the CI full run).

| File | Before (feature/v2 CI 48990187371) | After (local lower bound) |
|---|---|---|
| features/appointments/system.ts | lines 121/172, branches 21/38 | 166/172, 54/60 |
| features/waitlist/service.ts | 137/153, 26/35 | 153/153, 35/39 |
| scheduling total | 81.3 % lines / 69.0 % branches (60/87) | **87.9 % lines (319/363) / 90.0 % branches (90/100)**, with actions.ts counted at 0 |

The other domains (billing 94.3/81.3, queue 96.8/91.8, prescriptions 92.3/83.8, permissions 100/100) are untouched. The CI merged report decides the gate.

## Verified (integration stack, offset 500; copied from tool output)

- `npm run stack:recycle` (exit 0) -> `npx supabase db reset --local` (applies through 000204) -> `schema-snapshot.mjs --local --check`:
  `schema-snapshot: PASS (local: 4863 lines equal the committed snapshot)` -> `npm run test:pgtap`:
  `Files=134, Tests=22386 ... Result: PASS`; `node scripts/ci/assert-pgtap-report.mjs pgtap-report.tap`:
  `pgtap-report-gate: files=134 tests=22386 passed=22386 failed=0 skipped/todo=0 floor=22386 required=134` / `PASS`.
- Full `npx vitest run` (fresh recycle; final run 3): `Test Files  536 passed (536)`, `Tests  10441 passed (10441)`, no `Errors`
  line, exit 0; `assert-vitest-report.mjs`: `files=536 tests=10441 passed=10441 failed=0 skipped/todo=0 floor=9919 required=405` / `PASS`.
  Run 2 (after the item 9 fix, before the gate spec pinned the new FLOOR) also had no unhandled error (largest stall 23.6 s,
  guard-actions); its one failure was `vitest-report-gate.spec.ts` still pinning FLOOR 9884, fixed in `test(14): vitest report gate spec pins the new FLOOR 9919`.
  Guard specs (`tests/security/guard-*.spec.ts`) are inside this run, all passing.
- Targeted: `review_fixes_14` 71/71; the five restated files PASS (34, 41, 112, 54, 61); `appointment-system-db` 14/14;
  `waitlist-service-db` 7/7; tests/ci (semgrep 5, route-js 15, coverage-summary 9, workflow-policy 76, ci-parallel-gates 18,
  schema-snapshot 15, migration-immutability 23) `Tests  161 passed (161)`; backup-roundtrip + hosted-dump-diff 5/5 with no stall > 5 s.
- `npm run typecheck` pass; `npx eslint .` `0 errors, 203 warnings` (unchanged count); `npm run inventory` `"flagged": 0, "noted": 5`.
- `node scripts/ci/migration-immutability.mjs --base origin/feature/v2`: `PASS (... 178 applied unchanged; 4 new above 200)`.
- `npx supabase db advisors --local --type security --level warn --fail-on error`: exit 0; WARNs unchanged (`extension_in_public`
  pg_trgm, `unsupported_reg_types` retention_rules.executor). `db lint` + `db-lint-gate.mjs`: `db-lint-gate: PASS` (one allowlisted entry).
- `CLINICOS_LANE_PORT_OFFSET=500 npm run e2e:build`: exit 0 (`output scan clean (2934 files)`). Route-JS on that build:
  `route-js: ceiling /consultation/[id] 471.1 kB gz (ceiling 480.5) ok`, exit 0 with `--enforce-ceilings`.
- Desktop `npx playwright test --project=desktop-chrome` (fresh recycle): `1 failed`, `11 skipped`, `1011 passed (1.4h)`; JSON
  `expected 1011, skipped 11, unexpected 1, flaky 0` (0 retries locally). The one failure was a test defect that the fix round
  did not cause. In `billing/collections.spec.ts:167` (A5), the regex `/^Receipt-E2E-COLL-[0-9a-f]+\.pdf$/` failed on
  `Receipt-E2E-COLL-p46180.pdf`. The cause is `testTag()` (tests/e2e/support/m0-data.ts): it replaces the first character of an
  all-digit 6-hex tag with g-p, which happens in about (10/16)^6 ≈ 6 % of calls, so the test failed at random. Fix: assert the
  exact name `Receipt-${s.number}.pdf` (stronger). Proof: `-g "receipt prints" --repeat-each=15` -> `38 passed (2.5m)`, exit 0.
  The 09B evidence screenshots the run rewrites were restored with `git checkout`. Proposed triage row: SEC-14-FR-04, Info,
  e2e random failure, Fixed (test).
- The integration stack is left UP (as instructed for the lead).

## Registries

EXPECTED_MIGRATION `000204`. Schema snapshot regenerated (`node scripts/drift/schema-snapshot.mjs --local --write`; `--check` PASS after reset). `types/database.ts` unchanged (`npm run db:types`, no diff). `npm run authz:gen`: no diff; the matrix's UPDATE cells write `set <col> = <col>` on a granted column, and the generated matrix passed. pgTAP FLOOR 22386 (history line) + REQUIRED_FILES `review_fixes_14.test.sql`. Vitest FLOOR 9919 (10441 × 0.95) + REQUIRED_FILES `tests/ci/coverage-summary.spec.ts`, `tests/scheduling/appointment-system-db.spec.ts`, `tests/waitlist/waitlist-service-db.spec.ts` (`route-js.spec.ts` was already required).

## Proposed 14-TRIAGE rows (for B5 / the lead)

| ID | Source | Finding | Severity | Status | Proof | Commit |
|---|---|---|---|---|---|---|
| ADV-01 | adversarial review | patients:edit could write retention/erasure markers on patients | Medium | Fixed | review_fixes_14 A (44 cells) | `bff1b983` (000204) |
| ADV-02 | adversarial review | clinic:manage could set tenants.purged_at / id / created_at | Medium | Fixed | review_fixes_14 B (13) | `bff1b983` |
| ADV-03 | adversarial review | CSP reports could fill the shared error-sink daily cap | Low | Fixed | review_fixes_14 D (6) | `bff1b983` |
| ADV-04 | adversarial review | private.* functions EXECUTE-able by anon | Info | Fixed | review_fixes_14 C (3); definer_functions #2 | `bff1b983` |
| ADV-05 | adversarial review | Semgrep vendor hash was self-attesting | Info | Fixed (pins in script) | semgrep-vendor-check 5/5 | `9653a91c` |
| SEC-14-FR-01 | integration I-4 | 45-min DST slot overlapped the first slot after the gap | Low | Fixed | review_fixes_14 E (5) | `bff1b983` |
| SEC-14-FR-02 | fix round | full vitest run exits 1 on a worker RPC timeout (sync child processes) | Info | Fixed (harness) | final full run exit 0 | `efe05ae5` |
| SEC-14-FR-03 | fix round | hosted-dump-diff spec read the default stack's container | Info | Fixed (harness) | spec 3/3 at offset 500 | `efe05ae5` |
| SEC-14-FR-04 | fix round e2e | receipt download-name regex failed ~6 % of runs (testTag g-p prefix) | Info | Fixed (test) | repeat-each 15: 38 passed | `7ad78011` |

## For the PO / lead

- Hosted project: confirm that "Exposed schemas" matches `config.toml` (no `private`), as ADV-04 notes.
- No policy change. The column grants mirror what the app writes today. If tenant phone, email, logo or registration number editing is added later, that change needs a grant.

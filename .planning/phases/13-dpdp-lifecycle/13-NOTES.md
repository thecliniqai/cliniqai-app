# V2-13 execution notes

Executor: Claude (CTO delegate, PO deadline 6 Dec 2026). Branch `v2/phase-13-dpdp-lifecycle` off `feature/v2` 64878e98 (12A #26 and 12B #28
merged; the plan was already on feature/v2). Planner recommendation C-1 accepted by the PO (identity columns anonymised, sealed clinical
rows unchanged). Migrations: see "Migration numbers" below (renumbered above V2-11 at merge).

## Migration numbers (coordinator, 2026-11-29)

The CI gate (migration-immutability --against origin/feature/v2) accepts only numbers above the highest on feature/v2. V2-11 takes
000170-000175 and merges first, so at merge time this phase's migrations are renumbered to start above feature/v2's highest (expected
000176+), keeping the plan's order (13-04 audit, 13-01 registry, 13-02 privacy, 13-03 purge; the 13-05a fixes are folded in). Final numbers:
000176 audit_tamper_evidence, 000177 retention_registry, 000178 privacy_requests_restriction, 000179 purge_execution. After V2-11 merges, every function this phase CREATE OR REPLACEs is re-based on its latest
definition on feature/v2, so nothing V2-11 added is dropped on a fresh reset.

## Local stack (third parallel lane)

`supabase/config.toml` patched locally and `git update-index --skip-worktree`: `project_id = "clinicos13"`, ports +3000 (api 57321, db
57322, shadow 57320, studio 57323, inbucket 57324, analytics 57327, pooler 57329). Every test command runs with
`CLINICOS_LANE_PORT_OFFSET=3000` (12A forward-fix: e2e 6100, stubs 6101/6102). Suites that only pass on the default stack (password-auth,
auth-config-applied, diagnostics, hosted-dump, backup/restore) are judged by CI.

## Decisions (one line each, CTO delegate)

- D-13 Erasure keeps every patient file: the adopted schedule puts prescriptions, letters and uploads under the clinical legal hold, so an
  erasure before the horizon deletes messages, reminders, share links, command results and AI links only; files go at the horizon
  (`clinical_files_horizon` -> storage queue). The e2e asserts the file row is kept (plan text said "files deleted"; the schedule wins).
- D-14 Retention gate is a per-transaction token, not a bare flag: `private.retention_execute` writes (xid, random token) into
  `private.retention_tx` and sets `clinicos.retention` to the token; `private.retention_active()` (definer) checks both. A caller that sets
  the GUC, or a postgres-owned definer function other than retention_execute, is refused (audit_tamper.test.sql). Stronger than D-7's flag.
- D-15 Seals are per clinic and IST day (plus one per day for the platform log), chained per clinic. A tenant purge cascades the clinic's
  audit rows and seals (same rule as 000107's sealed-visit cascade); residual: whoever can delete a tenant (service role) removes its audit
  trail with it. V2-13c's purge writes the deletion certificate.
- D-16 `audit_logs -> api_keys` FK is NO ACTION (was SET NULL): SET NULL would rewrite a hashed, immutable row. Keys are revoked, never
  deleted; a tenant purge still cascades (checked at the end of the statement).
- D-17 `occurred_at` is forced to `now()` for every audit writer but postgres (a backdated row would land in a sealed day); message-send's
  audit row now carries the write time instead of the runner's clock.
- D-18 Housekeeping moved into the registry (no rule runs twice): rate-limit buckets, idempotency keys and error events left `ops.cleanup`;
  `ops.ai_housekeeping` and its cron were replaced by `ai_calls_90d` and `ai_reservations_expired`. Seeded dry_run, so production purges
  none of them until the PO approves (PO action P-1, right after deploy). Error events are now 30 days (schedule) instead of 180.
- D-19 `billing_8y` is a `keep` rule (counts only): invoices hold no identity columns; `private.patient_horizons` never anonymises a
  patient before 8 years after the newest invoice, so the billing basis governs the linkage.
- D-20 Minors: under 18 at the last visit (DOB, else registration date minus age) -> not before the 21st birthday.
- D-21 RLS hiding is `authz.hidden_patient_ids()` / `hidden_visit_ids()` (definer SETOF, one evaluation per query via
  `<> ALL (ARRAY(...))`) appended to every SELECT/UPDATE/DELETE policy of 16 patient-linked tables; no API role reads
  `private.restricted_patients`.
- D-22 Write refusal is a trigger on 13 clinical tables for every actor (owner and system paths included; API v1 maps PATIENT_RESTRICTED to
  NOT_FOUND); on `patients` only member edits are refused, so a STOP reply still records the opt-out. communication_queue and
  appointment_reminders are not refused (governance blocks the message; a refusal would abort reminder batches).
- D-23 A restrict or erase decision revokes the patient's share links at once; lifting does not restore them (staff issue new ones).
- D-24 `/api/ready` reflects a seal mismatch through the critical alert `audit_seal_mismatch` (-> `alerts_critical_open`), not a new probe
  key; the seal job verifies the last 7 sealed days nightly, a full verify is `ops.verify_audit_seals` (V2-14).
- D-25 The privacy commands' write flag (`clinicos.privacy` + owner role) stays a flag: API roles cannot set a GUC (PostgREST exposes no
  `set_config`); only the SQL editor (superuser) could, and a superuser can bypass any trigger anyway.
- D-26 Withdraw: the requester or the owner, while received or scheduled. Decide reason 3..500 chars. Erasure decisions: restrict, erase,
  reject; other kinds: fulfil, reject.
- D-27 Guardian (D-11): `record_consent` takes guardian name and relation, defaulting to the patient record's guardian; granting
  appointment_communications for a minor without one is GUARDIAN_REQUIRED.
- D-28 Overdue requests show in the register (overdue count, `?view=overdue`), not on Today: Today's board is one RPC with latency
  ceilings; adding a per-owner privacy read there is deferred (forward-fix FF-1).
- D-29 e2e drives the decision through the UI and runs the execution step with `private.execute_privacy_request` at the runner's clock
  (the `privacy.execute` handler, its deferral and idempotency are proven in tests/privacy/lifecycle-jobs-db.spec.ts); posting to
  `/api/jobs/run` in a shared e2e run would claim other specs' jobs.
- D-31 No ADR-0005 register row: `storage.delete` uses the runner's service-role client inside `lib/jobs/internal/**`, an allowed place
  under ADR-0005 D2 (the register stays empty).
- D-30 Nav: a "Privacy requests" entry for owner and admin under settings (IA addition; PO may move it).

## Incidents

- The UI subagent ran three Vitest specs (it took them for unit specs); the global setup paused cron for seconds and its teardown removed
  only run data on this lane's local stack (clinicos13). No other stack was touched; cron verified active afterwards; the stack was reset.

## Forward-fix items

- FF-1 Overdue privacy requests on the owner's Today (D-28).
- FF-2 Full-history seal verification in V2-14 (the nightly job checks 7 days).
- FF-3 V2-13c: tenant purge through `retention_execute` with a tenant filter on the executors; deletion certificate from `ops.retention_runs`.

## 13-05a review fixes (one round)

Reviews: isolated (Sonnet) and adversarial (Opus) on c78698dc. The migrations had never left this branch, so the fixes are folded into
the phase's own files (no 000179; renumbered at merge anyway). Fixed:

- H (both): child rows of a hidden patient were readable: `prescription_items`, `invoice_items`, `payments`, `invoice_refunds` now hide
  through `authz.hidden_prescription_ids()` / `hidden_invoice_ids()`; `communication_queue` also by `appointment_id`;
  `in_app_notifications` by `metadata.patient_id`.
- H (A-1): `create_share_token` refuses a restricted patient's resource for everyone; `resolve_share_token` answers `revoked` for one.
- H (A-2): the four storage SELECT policies (Rx PDF by visit, receipt by invoice, lab file by patient, referral letter by referral) hide a
  restricted patient's objects (new `authz.hidden_referral_ids()`).
- M (A-4): a live sweep run that grows past max(1000, 2 x the approved dry run) fails `deviation` and suspends its rule.
- M (A-6): withdrawing an erasure keeps a restriction another executed restrict (or scheduled/executed erase) still needs; lift and
  withdraw restore the patient's prior status (stored on the restriction row).
- M (I-2): `platform.approve_retention_rule` is no longer granted to the service role (it could name any admin as `p_actor`).
- M (I-5): a failed bucket call ends the storage pass (no attempt burn); processing rows past their last attempt become failed.
- M (I-6): the 30-day PHI rule also clears `communication_queue.metadata`.
- M/L (both): audit `occurred_at` uses `clock_timestamp()`, and a day is sealed only two hours after it closed (no false mismatch from a
  transaction open across midnight).
- L: system entries cap `p_now` at `now()` (no early erasure or retention); queued storage paths must sit under the clinic's prefix;
  `ret_audit_days` skips a day another runner holds and accumulates clinic counts; decide-dialog copy no longer claims the patient is told;
  the concurrent-sweep spec asserts the exact count.

Accepted / deferred (with reason):

- A-5 (M) service role can delete a tenant and its audit trail by cascade: accepted residual (D-15). Revoking DELETE on tenants breaks
  the test teardown and the demo seed; V2-13c's purge RPC will own tenant deletion with a tombstone (FF-3). PO-visible in PO-ACTIONS.
- I-3 (M) erasure keeps files (D-13): needs the PO's confirmation of the schedule's legal hold (PO action P-3).
- I-4 (M) housekeeping stops until the PO approves the rules in production (D-18): PO action P-1, first step after deploy.
- I-7 seal backlog older than 31 days at first deploy: production has no data older than weeks; a one-off `ops.seal_audit_day` loop is in
  the PO runbook only if needed.
- I-9 (L) a minor with no DOB and no age is treated as an adult: registration requires one of them in the UI; accepted.
- I-11 (L) a requester stops seeing their own request once the patient is restricted (hidden like every row of the patient): by design (D-5).
- I-14 hash covers the whole row: fixed by hashing `jsonb_strip_nulls` of the row, so a later nullable column does not change old
  rows' hashes (a column with a non-null default would: such a migration re-seals; FF-4 for V2-14).
- Adversarial Info items (superuser can mint the token; external anchoring of seals; owner with a second account skips the cool-off;
  privacy note visible to request holders): accepted, documented here.

## 12A forward-fix items assigned to V2-13 (coordinator, 2026-11-29)

- (1) A share token minted before a restriction: closed by 13-05a A-1 (`create_share_token` refuses a restricted patient's resource,
  `resolve_share_token` answers revoked for one, the decision revokes existing links).
- (2) `api_key_usage_daily` writable by clinic:manage: fixed in 000179 §5 (insert/update/delete policies dropped, privileges revoked;
  the API RPCs write it as definer; authz matrix rule select-only).
- (3) Pin the share-link origin at send time: deferred (FF-5): not a DPDP item and touches the messaging send path; V2-14 backlog.

## Runs (stack clinicos13, CLINICOS_LANE_PORT_OFFSET=3000, --retry=0 / --retries=0)

- pgTAP lane after the fix round and a db reset: 101 files, 11491 tests PASS; `assert-pgtap-report.mjs` PASS (floor 11491, 101 required).
- Full Vitest once (before the fix round): 8913 tests, 14 failed: lane-only (diagnostics, hosted-dump, backup/restore `age`,
  auth-config-applied, password-auth) and four registry updates (expected migration, matrix DELETE map, alert list, teardown NO ACTION
  list), fixed. Affected specs after the fix round (65 files, 1814 tests) pass, teardown spec included (privacy_requests readable by the
  service role for the leak check).
- e2e `tests/e2e/privacy` on desktop-chrome, pixel-7, iphone-15: 12 passed (incl. setup). `tests/e2e/shell/loading-states.spec.ts` fails
  on this lane only: `tests/e2e/support/server-latency.cjs` delays the Supabase origin at the fixed port 54321, so no skeleton appears on
  the +3000 stack; CI (default ports) judges it, including the new `/settings/privacy` row.

## CI notes

- PR #41 security job: gitleaks `generic-api-key` false positive on the rule-key literal in an idempotency.test.sql fixture line of
  c78698dc. The line was rewritten (`where key in (...)`); because history cannot be rewritten (no force-push) and an ignore entry is a
  security-control change left to the PO, the phase moved to a squashed branch `v2/phase-13-dpdp-lifecycle-r2` (one commit over
  feature/v2) and #41 was closed.
- Dry-run review (isolated reviewer, Sonnet): "APPROVE THE HOUSEKEEPING RULES: yes"; non-blocking notes applied (the
  communications_12m dry run now uses the live branch's reminder condition; the fixture comment corrected). The local approval of the
  12 D-3 rules was then recorded by `retention-report.mjs --approve` / `--approval` (13-APPROVAL.md) and the stack reset.

## Merge with V2-11 (feature/v2 3566d2d5)

- Merged (no rebase); migrations 000176-000179 (above V2-11's 000175). Re-based: `ops.cleanup` keeps V2-11's auth_events / overflow
  180-day deletes; no other function this phase replaces was changed by V2-11 (checked 000170-000175). V2-11's new reads
  (patients_page, visits_page, referrals_page, patient_profile, patient_history_page, patient_documents_page, team_page) are SECURITY
  INVOKER, so the hidden-patient RLS covers them.
- V2-11 split the patient record into tab routes and removed `patient-detail-view.tsx`: the privacy card and the restricted banner now live
  on the record's Consent tab (`/patients/[id]/consent`), one RLS read there (the layout's one-call profile read is unchanged). The nav entry
  follows V2-11's IA: "Privacy" under /settings/*.
- Registries regenerated (authz:gen, routes, db:types, schema snapshot, expected migration 000179). pgTAP lane after a reset: 108 files,
  11916 tests PASS; FLOOR 11916. Affected Vitest (94 files, 2301 tests): all pass but the lane-only backup/restore specs and one
  `tests/messaging/governance-db.spec.ts` case that failed once in the mixed run and passes alone with --retry=0 (12A's spec; no V2-13 code
  on its path); CI judges with 0 retries. Privacy e2e on the three devices: 12 passed. Dry-run report regenerated (all_match), approval
  re-recorded (13-APPROVAL.md), stack reset after.

## Post-merge forward-fix (docs PR #45)

- CI 46541888166 (PR #45): `journey-09-clinic-isolation` (receptionist leg) failed all three attempts because a privacy e2e patient of
  clinic A shared the run's clinic-B phone: both came from the same `+91 90000xxxxx` range that many specs use. The run's patients now
  get `+9196` + 8 random digits (global-setup) and the privacy specs `+9199` + 8 random digits. Not a leak; not a retry-only pass.
- CI 46553468506 (PR #45): V2-11's re-auth limit spec (MEDIUM-1) depends on the time of day; it straddled a fixed 10-minute limiter window.
  The spec now waits until it is at least 90 s inside a window before the attempts (forward-fix of a V2-11 test; no product change).

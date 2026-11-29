# V2-13 execution notes

Executor: Claude (CTO delegate, PO deadline 6 Dec 2026). Branch `v2/phase-13-dpdp-lifecycle` off `feature/v2` 64878e98 (12A #26 and 12B #28
merged; the plan was already on feature/v2). Planner recommendation C-1 accepted by the PO (identity columns anonymised, sealed clinical
rows unchanged). Migrations 000170-000173 (000179 reserved for review fixes).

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

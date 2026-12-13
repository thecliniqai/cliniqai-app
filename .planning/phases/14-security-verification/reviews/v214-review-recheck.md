# V2-14 PR-2: security re-check of the ADV-01..ADV-05 fixes (isolated reviewer)

Scope: only the fixes in `supabase/migrations/000204_review_fixes_14.sql`, `supabase/tests/database/review_fixes_14.test.sql` and
`scripts/ci/semgrep-vendor-check.mjs`, checked against the findings in `v214-review-adversarial.md`, plus the DST slot-grid change in
000204. Worktree `/home/sid/clinicOS-wt-pr2`, HEAD `1305cadf`. Evidence comes from code reading and read-only catalog SELECTs on
`supabase_db_clinicospr2lead`, where `schema_migrations` max = `000204`. No DML or DDL was run. The slot-grid simulation is a pure
computed SELECT that reads no tables.

## Verdict

| ID | Finding | Verdict | Notes |
|---|---|---|---|
| ADV-01 | patients lifecycle/retention columns writable by `patients:edit` | **Fixed** | Column grant plus guard trigger. No bypass found. No legitimate app write broken. |
| ADV-02 | tenants `purged_at` / `id` writable by `clinic:manage` | **Fixed** | Column grant plus guard trigger. The other purge-eligibility inputs are not writable. No app write broken. |
| ADV-03 | CSP reports use up the shared daily error-fingerprint cap | **Fixed** | Separate CSP cap and overflow counter. Real errors count only non-CSP fingerprints. |
| ADV-04 | `private.*` executable by anon/PUBLIC | **Fixed** | 0 `private` functions are executable by PUBLIC/anon. `authenticated` keeps what the RLS triggers need. |
| ADV-05 | Self-referential vendored Semgrep hash | **Fixed** (as recommended) | Hashes are pinned in the script. Info residual: only `*.yml` is enumerated. |
| DST | 000204 grid filter in `available_slots_core` / `slot_board_core` | **No regression** | Asia/Kolkata: 0 slots dropped or duplicated across all of 2026 × 12 slot lengths × 3 shifts. |

New findings: one Info (NEW-01). No Critical, High, Medium or Low.

---

## ADV-01: Fixed

**Fix as applied** (000204:43-73):
- `REVOKE UPDATE ON public.patients FROM authenticated, anon` is followed by a column `GRANT UPDATE` on 12 columns.
- A `BEFORE UPDATE` trigger, `patients_lifecycle_guard`, refuses changes to the following columns when `current_user IN ('authenticated','anon')`:
  `id, tenant_id, created_at, is_deleted, status, erased_at, erasure_reason, anonymised_at, files_purged_at`.

**Catalog after 000204:**
```
tblacl | patients | authenticated | SELECT                      (no table-level UPDATE/INSERT/DELETE)
colacl | patients | authenticated | UPDATE | full_name,phone,date_of_birth,sex,address,abha_id,updated_at,age,allergies,
                                             chronic_conditions,emergency_contact,ai_processing_objected
trg    | patients | patients_lifecycle_guard | 19 (BEFORE UPDATE ROW) | private.patients_lifecycle_guard | O
```
Neither table has an ACL entry for PUBLIC or for any role other than `authenticated` / `service_role` / `postgres`.

**Bypass attempts:**
- **Direct PATCH of a lifecycle column.** Refused at the privilege check (42501) because no column grant exists. The trigger is a second layer behind it.
- **PostgREST upsert / `INSERT … ON CONFLICT`.** `authenticated` holds no `INSERT` on `patients`. The `patients_insert` policy exists but has
  no grant behind it, so the upsert fails before the conflict arm runs.
- **Creation RPC.** The only insert path is `private.step_create_patient(uuid, jsonb)`, a definer function. Its column list is fixed:
  `tenant_id, full_name, phone, date_of_birth, age, sex, address, allergies, chronic_conditions, emergency_contact, abha_id,
  ai_processing_objected, created_by`, and `created_by` is set to `auth.uid()`. No lifecycle column can be supplied through the jsonb.
- **Definer and invoker functions that `UPDATE public.patients`.** The full catalog list (regex over `prosrc`) is below. None takes a
  caller-controlled lifecycle value.
  - `record_patient_allergies` writes allergies only.
  - `privacy_request_withdraw` and `patient_restriction_lift` are definer functions gated by the privacy permissions. They are the approved paths.
  - `private.patient_reply_opt_out_apply` and `private.execute_privacy_request` are definer functions that `authenticated` cannot execute.
  - `private.ret_*`, `private.restrict_patient` and `private.purge_finish_tenant` are invoker functions, but their ACL is `postgres=X/postgres`
    only. They are reached through definer `private.retention_execute` (owner postgres), so `current_user` is postgres there. The guard
    does not fire, and the guard does not break them.
  - Every definer writer is owned by `postgres`.
- **`current_user` vs `session_user`.** PostgREST runs `SET LOCAL ROLE authenticated`, so `current_user = authenticated` and
  `session_user = authenticator`. The guard function is not `SECURITY DEFINER`, so `current_user` inside the trigger is the caller.
  A caller cannot `SET ROLE` to postgres.
- **`service_role`.** The guard does not cover it, and it holds table-level UPDATE. `grep` finds no `patients` / `tenants`
  writes in `features/*/system.ts`, `lib/supabase/system.ts`, the webhook routes or `app/api/jobs/run`, so no request-path service-role
  write accepts caller columns.
- **Views.** `pg_depend` / `pg_rewrite` lists no view or matview over `patients` or `tenants`, so no owner-privileged updatable view exists.
- **Other columns with the same effect.**
  - `private.patient_horizons` reads `p.created_at` (guarded and not granted), `p.date_of_birth` / `p.age` (granted; see NEW-01),
    `visits.scheduled_at/created_at` and `invoices.created_at`.
  - `visits` UPDATE is granted only on `updated_at, specialty, metadata`. `invoices` and `consent_records` are SELECT-only for `authenticated`.
  - `updated_at` is granted, but no retention or purge function reads `patients.updated_at`. The only reader is `patient_profile`, for display.
- **Trigger ordering.** The BEFORE triggers fire in name order:
  `patients_actor_guard < patients_ai_objection_stamp < patients_clinical_fields_guard < patients_lifecycle_guard < patients_restricted_write`.
  The objection stamp sets only `objected_at` / `objection_recorded_by`, which the guard does not watch, so no earlier trigger trips it.
  Trigger functions need no EXECUTE privilege when they fire, so the `REVOKE ALL` on the guard does not stop it from running.

**Legitimate app writes:**

| Path | Columns | Status |
|---|---|---|
| `features/patients/service.ts:118-131` `updatePatient` | full_name, phone, date_of_birth, age, sex, address, chronic_conditions (conditional), emergency_contact, abha_id, updated_at | all granted |
| `features/terminology/service.ts:184-190, 275-281` | chronic_conditions, updated_at | granted |
| `features/patients/profile-service.ts:373-374` `setPatientAiObjection` | ai_processing_objected | granted |

The ungranted columns `preferred_language, whatsapp_opt_out, guardian_*, hfr_facility_id, national_health_id` have no user-client
writer in `app/ features/ lib/`. They are read only, or written by definer or retention code.

## ADV-02: Fixed

**Fix as applied** (000204:76-102):
- A column grant on 19 settings columns.
- `tenants_lifecycle_guard` refuses changes to `id, created_at, purged_at` from `authenticated` / `anon`.

**Catalog after 000204:**
```
tblacl | tenants | authenticated | SELECT
colacl | tenants | authenticated | UPDATE | name,updated_at,address,specialties,working_hours,timezone,letterhead_top_margin,
         letterhead_bottom_margin,owner_is_practicing_doctor,default_consultation_fee,default_followup_fee,accepted_payment_methods,
         clinical_establishment_reg_no,state_medical_council_reg_no,gstin,drug_license_no,referral_directory_listed,rx_paper_size,
         rx_letterhead_mode
trg    | tenants | tenants_lifecycle_guard | 19 (BEFORE UPDATE ROW)
```

**Bypass attempts:**
- **Other purge-eligibility inputs.** `private.purge_eligible` reads `tenant_subscriptions.status` / `purge_at`,
  `tenant_deletion_requests.purge_after`, `purge_batches.status` and `tenants.purged_at`.
  - All three of those tables are SELECT-only for `authenticated`, with no column grants.
  - No granted `tenants` column feeds eligibility, the purge executor, or the platform lifecycle list.
  - No function reads `tenants.updated_at` together with a tenants alias.
- **Upsert / insert.** `authenticated` has no INSERT on `tenants`. The only insert is `create_clinic_with_owner(text)`, a definer function that takes the name only.
- **Definer writers of `tenants`.** The only one is `private.purge_finish_tenant`, an invoker function whose ACL is postgres only and which runs under `ret_tenant_purge`.

**Legitimate app writes:**
- `features/clinics/profile.ts:103-112`: name, address, specialties, timezone, working_hours, updated_at.
- `features/settings/service.ts:122-137`: name, address, specialties, timezone, owner_is_practicing_doctor, the two fees,
  accepted_payment_methods, 4 registration numbers, updated_at.
- `features/settings/service.ts:236-242`: the 4 registration numbers, updated_at.
- `features/settings/service.ts:294-301`: the rx paper and letterhead columns, updated_at.
- `features/referrals/service.ts:692-694`: referral_directory_listed, updated_at.

All of these columns are granted. `logo_url, phone, email, registration_number` are only read (`features/prescriptions/pdf/payload.ts:91`, receipts),
so leaving them ungranted breaks nothing today, as 000204:27-28 states.

## ADV-03: Fixed

How the fix works in `public.ops_ingest_error` (000204:280-296):
- `v_is_csp := v_error_code IS NOT DISTINCT FROM 'CSP_VIOLATION'` decides which class an event is in.
- The count of new fingerprints for the day includes only rows of the same class.
- CSP events are capped at `ops.error_sink_csp_daily_cap()` = 100, and drops go to `csp_dropped`.
- Non-CSP events are capped at `error_sink_daily_cap()` = 500, and drops go to `dropped`.

Attempts to break it:
- **Can the anonymous sink emit a non-CSP code?** No. `lib/security/csp-report.ts:70,175` hard-codes `error_code: CSP_ERROR_CODE`
  (`"CSP_VIOLATION"`). `ops_ingest_error` needs the server-held ingest key, so an outside caller cannot choose the class.
- **Can CSP events still push real errors into overflow?** No. The two counts are disjoint, and both are taken under the same per-day advisory lock, so concurrent callers cannot overshoot either cap.
- **Does the alert still work?** `ops.alert_rule_error_sink_overflow` sums `dropped` only, so a CSP flood does not raise it. The pgTAP test checks that the alert still fires for real-error drops (`review_fixes_14.test.sql:203-218`).
- **Does the new column break existing readers?** Every existing writer and reader names its columns. Retention deletes by `ctid`. The new column has a default, so nothing breaks.

Accepted residual (not a finding): an attacker can still use up the 100 CSP slots, which hides later genuine CSP violations for that UTC day.
`csp_dropped` has no alert. That fits the Low severity of the original finding.

## ADV-04: Fixed

```
anon_or_public_exec (private.*, proacl NULL or PUBLIC/anon EXECUTE): 0 rows
private.restricted_lookup   | definer | postgres=X authenticated=X service_role=X
private.retention_active    | definer | postgres=X authenticated=X service_role=X
private.privacy_active / audit_log_hash / platform_audit_hash | invoker | postgres=X authenticated=X service_role=X
schema USAGE private: anon=f authenticated=t service_role=t
pg_default_acl: postgres | (all schemas) | f | postgres=X/postgres     (new postgres-owned functions get no PUBLIC EXECUTE)
```

Why `authenticated` keeps EXECUTE: `restricted_lookup` is called by the invoker trigger `private.refuse_restricted_write`, which runs as `authenticated`, so removing it would break writes.

Why the remaining exposure is acceptable: `private` is not in `supabase/config.toml:6` `schemas = ["public","storage","graphql_public"]`, so `authenticated` cannot call it over the API.

The original Info note still applies: the hosted "Exposed schemas" setting must match `config.toml`.

## ADV-05: Fixed (as recommended)

What the fix does:
- `scripts/ci/semgrep-vendor-check.mjs:22-27` pins `EXPECTED_SHA256` for each of the 4 packs.
- `vendoredFileProblems` requires the body to match both the header and the pin.
- `checkVendorDir` rejects an unexpected or missing `*.yml`.
- CI runs the check before the scan (`.github/workflows/ci.yml:163`).
- A local run prints `semgrep-vendor-check: 4 vendored packs intact`.

Info residuals (no severity change):
- **Unchecked file types.** `checkVendorDir` lists only `f.endsWith(".yml")` at the top level. `semgrep scan --config semgrep/vendor` also loads
  `*.yaml` and subdirectories, so such a file would load unchecked. That file can only add rules, not edit or delete the pinned ones, so it
  cannot weaken the scan. Fix if wanted: reject any non-`.yml` entry or any subdirectory in the vendor dir.
- **Still review-dependent.** Both pins sit in the same repository, and CODEOWNERS review is not a required check (RL-5). Integrity still
  rests on review of a two-place diff. This is the mitigation the finding asked for.

## DST slot-grid change (000204 5a/5b): no regression

What changed from 000203:
- The grid now numbers shifts (`WITH ORDINALITY … s_no`).
- Inside each shift, it computes `lead(g_start) OVER (PARTITION BY s_no ORDER BY n)` over the rows kept by the 000203 filters (window functions run after `WHERE`).
- It drops a slot when `next_start < g_end`.
- `SELECT DISTINCT` was already in 000203 (`000203:105,174`), so duplicate handling is unchanged.

**Proof for a zone without DST:**
- In a fixed-offset zone, `g_end = g_start + step` always holds.
- The next kept slot in the same shift is `g_start + step`, so `next_start = g_end` and every slot passes `next_start >= g_end`.
- Overlapping or misaligned shifts are in different `s_no` partitions, so they are untouched, as before.

The simulation used the exact 000204 expressions, with no table reads:
- Shifts 00:00-04:00, 09:00-13:00 and 12:10-23:59.
- Slot lengths of 5, 7, 10, 15, 20, 25, 30, 40, 45, 50, 60 and 90 minutes.
- Every day of 2026.

```
tz               | rows 000203 | rows 000204 | (date,step) changed | dates
Asia/Kolkata     | 311345      | 311345      | 0                   |
America/New_York | 311302      | 311300      | 2                   | 2026-03-08
```

New York, 00:00-06:00 shift on both DST days:
- **Dropped:** only 2026-03-08 at steps 7, 45 and 50. These are the slots that end inside the gap and overlap the next one.
- **Overlap check:** the self-join on the kept rows finds no overlapping slots.

Bookings:
- The change narrows only the free-slot list and the board in DST zones.
- Booking and overlap checks use `visit_slot` ranges, not the grid. Kolkata output is byte-identical, so Indian bookings are unaffected.

Pre-existing DST notes, not introduced by 000204 and Info only for non-IST zones:
- **Fall-back day.** The ambiguous hour resolves to its later instant. The slot before the repeated hour comes out one hour long (for example 00:30→01:00
  local = 04:30Z→06:00Z at 30-minute steps), and no slots are offered in the first 01:00-02:00.
- **Spring-forward day.** At 90-minute steps, one slot is 30 minutes long.

---

## New findings

### NEW-01: Info. Retention-relevant demographics can be changed by direct PATCH with no DB audit row

- **Where:** `date_of_birth` and `age` are, correctly, in the patients column grant (000204:44). `private.patient_horizons` uses them for the
  minor rule: when the last visit was before the 18th birthday, the horizon becomes DOB + 21 years.
- **Path:**
  1. A `patients:edit` user sends `PATCH /rest/v1/patients?id=eq.<pid>` with `{"date_of_birth":"<recent date>"}`. This skips `updatePatient`, the only place that audits demographic changes (`changedFields`).
  2. The patient's identity-anonymisation horizon is extended by up to about 21 years, and no audit row records the change.
  3. The reverse edit can only remove the minor extension. It cannot go below `last_visit + clinical_years`.
- **Why Info:**
  - DOB is legitimately editable data.
  - The effect is limited to one clinic and only retains data longer.
  - It is not a bypass of the ADV-01 control.
- **Fix (optional):** add an AFTER UPDATE audit trigger on `patients` for `date_of_birth` / `age`, like `patients_allergies_audit`, so direct
  writes are audited the same way the app path is.

## Appendix: catalog list of functions that write `patients` / `tenants`

```
create_clinic_with_owner(text)                          | definer | auth_exec=t | insert into tenants
private.step_create_patient(uuid,jsonb)                 | definer | auth_exec=f | insert into patients
record_patient_allergies(uuid,uuid,jsonb,jsonb,uuid)    | definer | auth_exec=t | update patients
private.patient_reply_opt_out_apply(uuid,uuid)          | definer | auth_exec=f | update patients
private.ret_clinical_files_horizon(...)                 | invoker | auth_exec=f | update patients
private.ret_patient_identity_horizon(...)               | invoker | auth_exec=f | update patients
private.restrict_patient(uuid,uuid,uuid,text,uuid)      | invoker | auth_exec=f | update patients
privacy_request_withdraw(uuid,uuid,uuid)                | definer | auth_exec=t | update patients
patient_restriction_lift(uuid,uuid,text,uuid)           | definer | auth_exec=t | update patients
private.execute_privacy_request(uuid,timestamptz)       | definer | auth_exec=f | update patients
private.purge_finish_tenant(purge_batches,uuid,timestamptz) | invoker | auth_exec=f | update tenants
```
Every function in this list is owned by `postgres`.

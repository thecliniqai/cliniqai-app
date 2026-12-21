# V2-14 PR-2 — adversarial security review (isolated reviewer)

Scope: `git diff e0fea416..HEAD` on `v2/phase-14-close` (worktree `/home/sid/clinicOS-wt-pr2`), then a whole-tree sweep focused on
grants/RLS/definer functions. Catalog evidence comes from read-only SELECTs against the local stack `supabase_db_clinicospr2lead`
(migrations applied through 000203). No DML or DDL was run, so the exploit paths below come from reading the catalog and the code.
None was executed.

## Summary

| Severity | Count | IDs |
|---|---|---|
| Critical | 0 | |
| High | 0 | |
| Medium | 2 | ADV-01, ADV-02 |
| Low | 1 | ADV-03 |
| Info | 2 | ADV-04, ADV-05 |

The phase diff itself (000201/000202/000203, `record_vitals`, D-9 session liveness, CSP report route, limiter additions,
SESSION_REVOKED mapping, Semgrep vendoring, ZAP auth) contains no exploitable defect. The two Medium findings are whole-tree issues
that predate this phase. Both come from table-level `UPDATE` grants that let a direct PostgREST PATCH set system-owned
lifecycle columns that the retention and purge pipelines rely on.

---

## ADV-01 — Medium — Any `patients:edit` user (receptionist) can write the retention markers on `public.patients` and steer the retention jobs

- **Where:** table-level grant `UPDATE ON public.patients TO authenticated`. Policy `patients_update`. No guard trigger on
  `anonymised_at`, `files_purged_at`, `erased_at`, `status` or `is_deleted`. Consumers are in
  `supabase/migrations/000177_retention_registry.sql:209,227,275,283,476-481`.
- **Confidence:** confirmed by catalog and code reading. Not executed (the review was read-only).
- **Evidence:**
  - Grants query: `public.patients | rls=t | authenticated: SELECT,UPDATE` (table-level, so every column).
  - Policy: `patients_update USING (tenant_id IN tenant_ids_with('patients:edit') AND id <> ALL(hidden_patient_ids())) WITH CHECK (tenant_id IN tenant_ids_with('patients:edit'))`.
  - Triggers on `patients`: `patients_clinical_fields_guard` (allergies and chronic_conditions only), `patients_actor_guard` (created_by only),
    `patients_ai_objection_stamp`, audits for allergies and AI objection, `refuse_restricted_write`, and clinic-version triggers. None of
    them covers `anonymised_at`, `files_purged_at`, `erased_at`, `status` or `is_deleted`.
  - `private.ret_consent_records_1y` deletes consent proof `WHERE p.anonymised_at < p_now - INTERVAL '1 year'` (000177:476-481).
  - `private.ret_patient_identity_horizon` anonymises only `WHERE p.anonymised_at IS NULL` (000177:275,283).
  - The clinical-files purge selects only `WHERE p.files_purged_at IS NULL` (000177:209,227).
- **Exploit path:** a receptionist (or any role with `patients:edit`) of an active clinic takes their own access token and calls
  `PATCH /rest/v1/patients?id=eq.<pid>` with the public publishable key and the body `{"anonymised_at":"2000-01-01T00:00:00Z"}`.
  - On the next retention pass, `ret_consent_records_1y` deletes that patient's `consent_records`, which are the statutory proof of
    consent. The identity is never anonymised, because the patient no longer matches `anonymised_at IS NULL`.
  - `{"files_purged_at": "<any>"}` removes the patient's files from the horizon purge permanently.
  - `{"erased_at": "<now>"}`, `{"status": "erased"}` or `{"is_deleted": true}` hide the patient from search, registers and every
    command, and no erasure audit row is written.
  - Each of these writes bypasses the DPDP request flow (`privacy_request_decide`), which needs `privacy:decide`.
  - The impact stays inside one clinic, but it destroys or retains regulated records against the approved retention registry, and it
    is done by the least-privileged staff role with no audit trail.
- **Fix:** replace the table-level grant with column grants for the profile fields the app edits:
  - `REVOKE UPDATE ON public.patients FROM authenticated; GRANT UPDATE (full_name, phone, …the profile-form columns…) ON public.patients TO authenticated`.
  - Keep `erased_at`, `erasure_reason`, `anonymised_at`, `files_purged_at`, `status`, `is_deleted`, `tenant_id`, `id`, `created_by`,
    `objected_at` and `objection_recorded_by` writable only by definer commands.
  - As defence in depth, add a BEFORE UPDATE guard that refuses changes to these columns when `auth.uid() IS NOT NULL` and the
    privacy GUC (`clinicos.privacy`) is not set.
  - Add authz-matrix cells for column-level writes. The current matrix tests row reach, not columns.

## ADV-02 — Medium — `clinic:manage` (owner/admin) can set `tenants.purged_at` and remove the clinic from the purge pipeline

- **Where:** table-level grant `UPDATE ON public.tenants TO authenticated`, policy `tenants_update`, and the consumers in
  `supabase/migrations/000190_tenant_archive_purge.sql:301,317,421`, `000191_review_fixes_13c.sql:720`.
- **Confidence:** confirmed by catalog and code reading. Not executed.
- **Evidence:**
  - Grants query: `public.tenants | rls=t | authenticated: SELECT,UPDATE` (table-level). The columns include `purged_at` and `id`.
  - Triggers on `tenants`: timezone audit, specialties gate, clinic-versions, create-subscription and default-location. None of them
    covers `purged_at`.
  - `private.purge_eligible` joins `public.tenants t ON … AND t.purged_at IS NULL`.
  - The purge executor picks the next tenant of a batch `WHERE x.purged_at IS NULL`. If none is left, it marks the batch `done`.
  - The platform lifecycle dashboard lists purges only `AND t.purged_at IS NULL`.
- **Exploit path:**
  1. While the clinic is `full`, an owner or admin sends `PATCH /rest/v1/tenants?id=eq.<own tenant>` with `{"purged_at":"2026-01-01T00:00:00Z"}`.
     The app's settings code never sends this column, but PostgREST accepts it.
  2. When the subscription lapses or is archived, or after the owner's own deletion request, the clinic never shows as eligible.
  3. Any approved batch that contains it skips it and completes as `done`. No tombstone or deletion certificate is produced, and the
     platform UI shows nothing.
  4. All PHI is retained indefinitely, against SUB §6.3/§6.6 and the DPDP purge horizon.
  5. The same grant also exposes `id`. The FKs will normally refuse a change, but `id` should not be writable either.
- **Fix:** replace the table-level grant with column grants for the profile and settings columns that `features/settings/service.ts` and
  `features/clinics/profile.ts` write. Exclude `purged_at` and `id`. As defence in depth, add a guard trigger that refuses any change
  to `purged_at` from a user session. Add a pgTAP cell for it.

## ADV-03 — Low — Anonymous CSP reports can use up the database-wide daily new-fingerprint cap of the error sink

- **Where:** `app/api/csp-report/route.ts:63-93`, `lib/security/csp-report.ts:171-217` (`CSP_KEYS_PER_DAY = 50` per instance), and
  `public.ops_ingest_error` (the shared per-day cap `ops.error_sink_daily_cap()`, 500).
- **Confidence:** confirmed by reading. The scale needed (number of instances and addresses) is estimated.
- **Evidence:**
  - `ops_ingest_error` counts every new fingerprint of the day against one cap and drops the rest into `ops.error_event_overflow`.
    CSP events and real server errors share that cap.
  - The CSP vocabulary is closed but large: about 87 route patterns × 22 directives × about 17 blocked classes.
  - Per request, 10 violations are admitted. The limiter allows 30 requests a minute per address, so one address fills one instance's
    50 keys in seconds.
  - The per-instance budget resets on every cold start and every new serverless instance.
  - `clientIp` takes the first `x-forwarded-for` entry. That is safe on Vercel, but an IPv6 /64 gives an attacker many distinct buckets.
- **Failure scenario:**
  1. An unauthenticated attacker sends concurrent report batches from a few addresses, which spreads them over at least 10 instances or
     cold starts.
  2. The batches fill the 500 new-fingerprint slots early in the UTC day.
  3. Every genuine server or client error after that, including errors during an attack the attacker is running at the same time, is
     dropped into overflow and never reaches `ops.error_events` or the alert rules that read it.
- **Fix:** give CSP events their own daily cap or overflow bucket in `ops_ingest_error`, keyed by `error_code = 'CSP_VIOLATION'`, so they
  can never spend the server-error budget. Optionally, key the limiter on the IPv6 /64 for `ip` scopes.

## ADV-04 — Info — `private.restricted_lookup` and `private.retention_active` are executable by `anon`

- **Evidence:** the catalog query lists `private.restricted_lookup(p_tenant, p_patient, p_visit)` (SECURITY DEFINER, no caller check;
  it answers whether a patient is restricted) and `private.retention_active()` among the anon-executable definer functions.
- **Why not higher:**
  - `anon` has no USAGE on schema `private` (`has_schema_privilege('anon','private','usage') = f`).
  - `private` is not in the PostgREST `schemas` list (`supabase/config.toml:6`), so the function cannot be called over the API today.
  - It would become a cross-tenant oracle if `private` were ever exposed, or if a public wrapper passed caller arguments through.
- **Fix:** `REVOKE EXECUTE … FROM PUBLIC, anon` (and from `authenticated` where RLS helpers do not need it). Also confirm that the hosted
  project's "Exposed schemas" setting matches config.toml.

## ADV-05 — Info — The vendored Semgrep hash check is a self-attesting checksum

- **Evidence:** `scripts/ci/semgrep-vendor-check.mjs` compares each file's body with a sha256 written in the same file's header.
- **Note:** this catches an accidental edit, but anyone who edits a rule can also update the header. Real integrity comes from code
  review of `semgrep/vendor/*`. Consider listing the expected hashes in a separate file covered by CODEOWNERS, or in this script,
  so that a rule change touches two places.

---

## Checked and found sound

- **000201 `record_vitals`:**
  - Session actor; the tenant must equal the session's active `full` clinic; `vitals:edit` is checked.
  - Inputs are bounded to 4 kB, with the vitalsSchema keys, ranges and integer checks; a caller-sent `recorded_by` is ignored.
  - The visit must be in this tenant and not hidden by `hidden_visit_ids()`; the notes row is locked `FOR UPDATE`.
  - The seal and version are enforced by the table triggers; the audit row is written in the same transaction.
  - Grants: `authenticated` only. `UPDATE (vitals)` on `clinical_notes` is revoked; catalog shows `clinical_notes` is SELECT only for authenticated.
  - Caller `features/visits/service.ts` passes `ctx.tenantId` and maps errors.
- **000201 `REVOKE UPDATE (priority, called_at, completed_at) ON queue_tokens`:** `queue_tokens` is now SELECT only for authenticated.
- **000201 D-9:**
  - `private.assert_session_live()` is called first in all 14 listed commands.
  - `recent_auth_ok` checks liveness at both levels.
  - The `api_keys_update` and `webhook_subscriptions_delete` policies add `session_is_live()`.
  - `session_is_live` requires a UUID `session_id` claim matching a live `auth.sessions` row.
  - `lib/db/errors.ts` maps 42501 + SESSION_REVOKED to UNAUTHENTICATED and nothing else.
- **000201 `specialty_data_ok`:** strict key and type allow-lists; no API grant; called in `save_consultation_draft_core`.
  `normalize_indian_phone_e164` is pinned with `search_path=''`.
- **000201 `apply_provider_state`:**
  - The fallback price is restricted to `plans.kind='base'`.
  - The checkout path takes the price from the server-side overview, never from the client.
  - Subscription/tenant mismatch and stale snapshots are refused.
- **000201 job fixes** (`alert_rule_dead_letter`, `backup_runner_stale`, `cleanup`, `replay_job`): logic only, `search_path` pinned, no new grants.
- **000202** drops a redundant index only.
- **000203:**
  - `rate_limit_policies` adds `client_error.user` (user scope, so it is keyed by `auth.uid()` server-side).
  - The DST grid filter in `available_slots_core` / `slot_board_core` (INVOKER, `search_path=''`) changes no authorisation.
- **CSP report route:**
  - Content-type allow-list, declared and streamed 16 kB bounds, limiter before body read (fail closed), closed-vocabulary events.
  - No URL, path, query, referrer or sample is stored; fixed response bodies; sessionless in `proxy.ts`; written through the ingest RPC
    (no service role).
  - `ops_ingest_error` re-validates and scrubs `route_path`, name, code and message.
- **Headers:** `report-uri`/`report-to` and `Reporting-Endpoints` are same-origin. The rest of the policy is unchanged.
- **`features/auth/service.ts` changePassword:**
  - Spends the `auth.reauth.session`/`auth.reauth.user` buckets before GoTrue, fail closed, keys derived by the DB from the session.
  - A user can only exhaust their own buckets.
- **`features/observability/actions.ts`:** limiter after session and membership resolution. Open on a fault is acceptable for a sink
  report.
- **Definer sweep (381 definer functions in app schemas):**
  - No definer function lacks a `search_path` setting.
  - The anon-executable set is the expected token/key-hash/ingest/readiness/peek entry points plus the two `private` helpers in ADV-04.
  - The heuristic scan for authenticated-executable definers without a session or tenant check flagged only helpers and commands that
    delegate to `privacy_guard` / `ai_gate` (checked by reading).
- **`rate_limit_hit` (anon):**
  - `ip` scope needs a 64-hex HMAC, so an anonymous caller cannot burn a victim's bucket without the server secret.
  - Other scopes derive the key from the session; `internal` scope is refused.
- **Service role:** only `lib/supabase/system.ts` via the closed `REASON_OWNER` set. Spot-checked the export download route: session,
  `clinic:manage`, most-sensitive recent auth, then the `tenant_export_download` RPC, then a 15-minute signed URL; no-store and no-referrer.
- **Storage policies** (`prescriptions`, `clinic-records`): strict path regexes, tenant prefix from `tenant_ids_with`, hidden
  patient/visit/referral/invoice exclusions. The rx insert requires a signed visit whose signer is the caller.
- **Referrals cross-tenant path:**
  - The target clinic's update is limited to status → acknowledged by `referrals_target_update_guard`.
  - The directory-listed target, target doctor membership and consent are enforced by `referrals_directory_consent_guard`.
- **Other column grants:**
  - `memberships` UPDATE columns are limited to profile and schedule fields (own row or `clinic:manage`).
  - `in_app_notifications` (`read_at`, `is_read`), `api_keys` (`name`, `revoked_at`, `updated_at`), `webhook_subscriptions`
    (`is_active`, `updated_at`) and `prescriptions` (pdf columns, with a path-shape CHECK and seal guard) are narrow.
- **CI:** Semgrep runs the vendored packs plus `p/secrets` from the registry. The ZAP auth job is loopback only, with synthetic seeded
  sessions and cleanup; pinned image digest; `persist-credentials: false`. Dependabot cooldown is set.
- **New tests:** sampled the abuse specs (webhook-forgery and others) and the changed DB specs. They assert database state and
  outcomes, and no `skip`, `skipIf` or `runIf` was found in the changed test files.

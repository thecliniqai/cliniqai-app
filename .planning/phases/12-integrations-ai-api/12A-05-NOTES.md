# 12A-05 API v1 for the voice bot, generated OpenAPI, masked webhook secrets (000163_api_v1_principal)

Parallel lane (own worktree and local stack `clinicos12a5`, ports 563xx / e2e 5100); this branch does not contain 000161
(12A-03) or 000162 (12A-04). Notes live here, not in 12A-NOTES.md, to avoid a merge conflict.

## Decisions (one line each)

- Actor model: the write RPCs run the existing staff commands (`register_and_book`, `reschedule_visit`, `cancel_visit`) as the
  key's principal (the creating member) for the transaction only (`private.api_act_as` sets `request.jwt.claims`/`claim.sub`,
  the `x-clinicos-tenant` header and `clinicos.api_key_id`, restored by `api_act_end`; a refusal's subtransaction rolls them
  back). No step function is redefined, so 12A-03's governance of `step_enqueue_booking_message` / `step_enqueue_visit_message`
  applies to API bookings unchanged after the merge.
- Audit: a new BEFORE INSERT trigger `audit_logs_api_principal` (runs after `audit_logs_actor_guard` by name) rewrites rows
  written while `clinicos.api_key_id` is set, on a definer path only, to `actor_type 'api_key'` + `api_key_id`, after checking the
  key is the acting member's key of the row's clinic. `private.log_command_audit` is not redefined (12A-03/04 may extend its list).
- Every RPC answers jsonb `{ok, data}` / `{ok:false, code}` instead of raising, so the usage counter, the rate-limit hit and the
  stored idempotent answer persist on a refusal; unknown errors re-raise (500, nothing stored).
- Idempotency: `private.idempotency_*` with principal `api_key:<key id>`; the request hash is computed in SQL from the RPC
  arguments (the plan's `p_request_hash` parameter dropped: the app cannot hand the database a hash that disagrees with the body).
  Deterministic refusals (SLOT_TAKEN, ROW_CHANGED, NOT_FOUND...) are stored like successes; the inner commands get a fresh
  `client_request_id` (the API key's 24 h window governs replays).
- Error codes: the plan's seven plus NOT_FOUND 404, SLOT_UNAVAILABLE 409 (off duty, blocked, in the past), INVALID_STATE 409
  (not reschedulable/cancellable), VALIDATION_FAILED 422, INTERNAL 500. One list in SQL (`private.api_v1_status`) and in
  `lib/api/contracts/common.ts`.
- Principal checks: hash shape, key not revoked/expired, principal membership active, same clinic and user as the creator, the
  creator still holds `clinic:manage` (a demoted creator's key is INVALID_KEY, as before 12A); then access level full and the
  clinic switch (both CLINIC_LOCKED), then api.key then api.tenant (a key-refused hit does not spend the clinic bucket), then scope.
- Scopes immutable after create (rotate = new key); a new key needs at least one scope and its last4; principal forced to the
  creator's active membership; an appointments key cannot also hold webhooks:manage (CHECK). The scope -> permission mapping is
  inlined in the trigger (the trigger runs as the member, who has no grant on private functions).
- Suspension does not revoke (the key is refused while suspended); removal revokes (trigger on `status -> removed`); a deleted
  membership nulls the principal (FK SET NULL) and the key is refused. Ownership transfer: no feature exists, nothing to keep.
- Endpoints (D-9): `GET /api/v1/slots`, `GET|POST /api/v1/appointments`, `PATCH /api/v1/appointments/{id}` (body
  `{scheduled_at, expected_version}` reschedules, `{status:"cancelled", reason?, expected_version}` cancels: the plan's four
  resource files, no extra cancel route), `POST /api/v1/patients/lookup`.
- Lookup is a POST with `{mobile}` (a read: no Idempotency-Key) so the number never sits in a URL or an access log.
- Book accepts an existing `patient_id` or a `new_patient` of name, mobile, optional date of birth and sex only (a first-time
  caller), never clinical fields; duration defaults to the doctor's slot length; no overbook or override from the API.
- Slots: 1..14 days; list: 1..31 days, at most 500 rows; slots of a doctor whose stored schedule is NULL are never offered (08 R-9).
- Reschedule/cancel through the API notify the patient (`p_notify = true`), cancel promotes the waitlist as a staff cancel does.
- 04 IND L1: the `appointment.rescheduled` event key also carries `:v<row_version>` (it already held the new time), so
  A -> B -> A -> B emits three events; a retried move of one version still dedupes.
- Webhook secret: column grants (SELECT/UPDATE without `signing_secret` / `previous_signing_secret`; INSERT keeps
  `signing_secret` because the app generates it); `secret_last4` maintained by a trigger; `webhook_secret_rotate` returns the
  new secret once; `webhook_delivery_claim` (dropped and recreated: wider result) returns the previous secret while valid and
  the deliverer sends `t=..,v1=<new>,v1=<old>`; the verifier accepts any matching `v1`.
- Clinic switch (C-3): `public.tenant_api_settings` (RLS SELECT clinic:manage, written only by `api_v1_set_enabled`, owner of
  the active full clinic, audited `api.enable`/`api.disable`); the developer page shows a Switch to the owner, the state to
  admins.
- `API_V1_ENABLED` allowed in every tier (the env schema refusal removed); `apiV1Enabled()` is the flag alone; default false.
- Deviation (recorded): the generated spec lives at `lib/api/openapi/openapi.json` and the frozen baseline at
  `lib/api/openapi/openapi.baseline.json`, because `app/api/v1/openapi.json/` is the route directory that serves it.
- Generator run as `node --import tsx scripts/api/gen-openapi.mjs [--check]` (contracts are TS); the breaking check is plain
  `node scripts/api/openapi-breaking.mjs`. Both in the CI static job. No JSON Schema 2020-12 validator in the repo (only ajv 6):
  `tests/helpers/openapi-validate.ts` validates the subset the contracts emit and throws on an unknown keyword (no new dependency).
- `ServiceContext.actorType` is `"user"` only now (no API-key service context exists); `recordAudit` lost its API-key insert
  path; the DPDP export is the session route only (`exports:create` permission; the `exports:create` key scope is gone).
- Removed (D-9, C-2): the v1 visits, patients (+ export, DELETE erasure), prescriptions, lab-orders, referrals routes,
  `lib/api/{auth,envelope,openapi-spec,rate-limiter,patient-dto,visit-dto,doctor-guard}.ts`, `features/dpdp/erasure.ts`
  (no caller left), `getSystemDb("api_v1")` and the ESLint ADR-0005 register entry (register now empty).
- Developer settings: create dialog with presets "Voice bot (appointments)" / "Custom" (scope checkboxes; picking
  webhooks:manage clears appointment scopes), key shown once, list `clq_live_…last4` + scopes + created/expires/last used/
  today's requests/status (Expired computed server-side), revoke; webhook list `whsec_…last4` + previous-secret validity,
  "Rotate secret" (no confirm: the old secret stays valid 24 h), the new secret shown once.
- Not wired into the D-14 manifest list: API v1 limits are internal policies enforced inside the RPCs; proven by
  `tests/api/v1-voice-bot-db.spec.ts` (two instances, route 429 + Retry-After) and `api_v1.test.sql`.

## Fails-without (High: clinical access by an appointments key)

`private.api_principal` replaced on the local stack (psql `CREATE OR REPLACE`) without the block
`IF o_code IS NULL AND NOT (p_scope = ANY (v_key.scopes)) THEN o_code := 'SCOPE_DENIED'; END IF;`:

- pgTAP `api_v1.test.sql`: `Failed 20/73 subtests`, among them
  `# Failed test 27: "slots-only key: lookup refused"  have: ok  want: SCOPE_DENIED` (and 26 list, 28 book, 17 pre-12A key).
- Vitest `tests/api/v1-voice-bot-db.spec.ts -t "patients:lookup"`: `FAIL ... a key without patients:lookup gets 403 SCOPE_DENIED on
  /patients/lookup (no patient row)  AssertionError: expected 200 to be 403`.

Restored from the migration text; both pass again (73/73, 13/13).

## Registries bumped (FLOOR arithmetic for the merge)

- `app/api/ready/expected-migration.ts` = 000163; `scripts/drift/schema-snapshot.txt` (`--local --write`, `--check` PASS);
  `types/database.ts` (`npm run db:types`). After the merge with 000161/000162 regenerate all three once.
- pgTAP `FLOOR` 10310 -> 10479 = 10310 + api_v1 73 + authz_matrix 96 (6720 -> 6816, the generated rows of `tenant_api_settings`);
  REQUIRED_FILES + `api_v1.test.sql`. After the merge: 10310 + (000161/000162 files) + 73 + (authz_matrix regenerated over every
  new tenant table: measure). `access_lock_rls` tenant-table count 43 -> 44 here (+1 per 12A-03/04 tenant table on merge;
  regenerate with `npm run authz:gen`).
- Updated pgTAP files (count unchanged): definer_functions (17 new rows, grants, access classes), api_keys_notices_columns,
  referrals_rules (D-11 scopes), rate_limits (the "refused calls wrote nothing" count scoped to its own key), fk_indexes via the
  migration's full index on `principal_membership_id`; authz_matrix/authz_completeness/access_lock_rls regenerated from
  `tests/authz/table-matrix.ts` (`tenant_api_settings` row; api_keys insert carries a scope and last4).
- Vitest REQUIRED_FILES: + `tests/api/v1-voice-bot-db.spec.ts`, `tests/webhooks/webhook-secret-masking-db.spec.ts`,
  `tests/api/openapi-breaking.spec.ts`; − the deleted v1 specs. FLOOR 6455 unchanged (re-measured at the 12A close).
- Guard manifest: v1 rows = the five voice-bot operations + docs + openapi.json; actions + `getApiAccess`, `setApiEnabled`,
  `rotateWebhookSecret`; `lib/auth/sensitive-actions.ts` + `api_keys.switch`, `webhooks.rotate_secret`.
- `npm run inventory`: 0 flagged (D1 non-action list loses erasure.ts, lib/api/auth.ts, lib/api/doctor-guard.ts).
- `scripts/perf/command-latency.ts`: `read: api_v1_slots`, `read: api_v1_patient_lookup`, `api_v1_book` (one fresh key per row).
- `lib/observability/server-routes.ts` route list; `.env.example` regenerated (API_V1_ENABLED note).

## Doc amendments applied

ADR-011 amendment (per-endpoint anon RPCs, key hash, scopes, no scopes for old keys) in `docs/v2/ARCHITECTURE_DECISIONS.md`;
TARGET §3.5 erratum (one RPC per endpoint, generated spec, breaking check); ADR-0005 "Register state after V2-12A 12A-05"
(register empty). Roadmap P1-37 and the other close-time errata stay with the 12A close.

## For the orchestrator / merge

- 12A-03 governance may require consent for the booking confirmation: `api_v1.test.sql` asserts the API booking enqueues one
  `communication_queue` row (test "the booking message is enqueued through the staff command's own step"); if 12A-03 makes the
  synthetic patient need an opt-in, give that fixture patient the consent or change the expectation to the governed outcome.
- `scripts/perf/command-latency.ts` row `refund_payment` fails locally with INPUT_INVALID on this base (not touched here).

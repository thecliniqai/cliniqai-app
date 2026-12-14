# Lane B3 notes: DB fixes (000201, 000202) and the batch registries

PR-2 (V2-14 close), lane B3, branch `v2/phase-14-close-b3`, base `e0fea416`. Lane stack `clinicospr2b3` (offset 600); every DB
run with `CLINICOS_LANE_PORT_OFFSET=600`. Scope: NEXT-PHASES-PLAN §2 PR-2 row B3, 14-PLAN "Inherited items" and 14-05 step 3,
14-TRIAGE SEC-14-014/015, plus the lead's routed items from lane B5 (SEC-14-019, SEC-14-021, SEC-14-023) and lane B2
(SEC-14-B2-01). Lane B4's two SQL items (client-error limiter, 09E N7 DST gap) were **not done here** (see "For the lead").

## Decisions

| # | Decision |
|---|---|
| B3-1 | Every replaced function is restated from the applied schema (`pg_get_functiondef` on a stack with all migrations through 000200), i.e. its newest CREATE OR REPLACE; only lines marked `000201` change. |
| B3-2 | SEC-14-014: CREATE OR REPLACE of `normalize_indian_phone_e164` (000017 body) with `SET search_path = ''` and `pg_catalog.`-qualified calls (`btrim`, `regexp_replace`, `length`, `substr`). Behaviour unchanged (pgTAP). |
| B3-3 | IND L5: only the dead-letter half is fixed (`dead_letter` skips webhook rows with `last_error = 'outcome_unknown'`, which the claim retries). The "backlog counts unregistered `drill.*` kinds" half is **not changed**: 04-07b decided that jobs of an unknown kind are caught by `queue_oldest_due` on purpose; the remedy for orphaned drill jobs is to cancel them when drills are switched off (runbook). |
| B3-4 | `runner_stale` null `last_ok_at`: fixed in `ops.cleanup` (keeps the newest ok **pg_cron** pass as well as the newest ok pass of any source), not in the rule, so the detail is right without changing the rule. |
| B3-5 | `record_vitals` (S-3) does the merge, the BMI, the recorder and the audit row in the database in one transaction (the app's read-then-write merge moved in, which also closes its lost-update window). No `client_request_id`: a replay re-applies the same reading (naturally idempotent apart from a second audit row), so the vitals sheet needs no change. Validation equals `vitalsSchema` (same ranges table as `save_consultation_draft_core`). Tenant = active clinic (`authz.full_tenant_ids()`), permission `vitals:edit`, a restricted patient's hidden visit reads as not found; the seal stays with `clinical_notes_guard`. |
| B3-6 | After the switch no request path writes `clinical_notes` directly (`lib/db/clinical-notes.ts` `updateClinicalNotes` / `readStoredVitals` removed; `scripts/perf/command-latency.ts` writes with the service role), so `REVOKE UPDATE (vitals) ON clinical_notes FROM authenticated`. The `clinical_notes_update` RLS policy is left in place (harmless without a grant; dropping it is a later contract step). |
| B3-7 | S-4: `private.specialty_data_ok(jsonb)` (INVOKER, IMMUTABLE, no API grant) mirrors `specialtyDataSchema` (empty object, or GP / dental / paediatrics keys, types, ranges, FDI teeth, enums). The zod catch-all `z.record` arm is replaced by `emptySpecialtyDataSchema` (`z.object({}).strict()`), so both paths accept the same shapes. `obgyn`, `dermatology`, `orthopedics` have no stored shape yet and are refused (CLQ-18 templates do not write specialty_data for them). |
| B3-8 | S-11 / SEC-14-023: `REVOKE UPDATE (priority, called_at, completed_at) ON queue_tokens FROM authenticated`; no app writer (`grep from("queue_tokens")` = selects only). |
| B3-9 | `vault.decrypted_secrets` least privilege: **not revocable from a migration.** `service_role`'s SELECT/DELETE on `vault.secrets` / `vault.decrypted_secrets` and USAGE on `vault` are granted by `supabase_admin`; a `REVOKE` run as `postgres` (the migration role, local and hosted) is a silent no-op (tried in a rolled-back transaction: still `t`). Verified instead: the only app readers are `ops.kick_job_runner` and `public.ops_ingest_error` (definer, owned by postgres); no app or script code uses the service-role client on `vault` (it is not in the API schemas, `supabase/config.toml` `schemas = ["public", "storage", "graphql_public"]`); anon/authenticated have no access. Recommendation: risk-accept as a platform default (register row), revisit if Supabase exposes a supported way. |
| B3-10 | SEC-14-015 `pg_trgm` in `public`: **not moved.** The plan proposes risk acceptance (moving it means rebuilding the trigram indexes, low value); the PO must decide (lead lists it). The advisor still reports it (below). |
| B3-11 | D-9 (SEC-14-019): `private.assert_session_live()` raises `SESSION_REVOKED` (42501) only when there **is** a user and the session is not live; a call without a user is left to the command's own actor check (its answer unchanged). `private.recent_auth_ok` asks `session_is_live()` at both levels, which covers every recent-auth command at once (api keys, API v1 switch, webhooks create/rotate, AI opt-in, owner/admin invite and resend, remove/suspend/reactivate/change role, platform refund). The 14 D-9 commands without a recent-auth step call it first: `invite_staff`, `resend_invitation`, `revoke_invitation`, `set_member_roles`, `request_tenant_export`, `tenant_export_download`, `cancel_clinic_deletion`, `retention_settings_set`, `privacy_request_decide`, `patient_restriction_lift`, `save_billing_profile`, `cancel_invoice`, `refund_payment`, `void_invoice`. Not changed (D-9: no tax on hot commands): queue commands and `create_invoice`, `add/update/remove_invoice_item`, `set_invoice_discount`, `record_payment`, `collect_payment`, `complete_and_bill`. Policies `api_keys_update` and `webhook_subscriptions_delete` gain `AND public.session_is_live()` (ALTER POLICY). App: `mapDbError` maps 42501 `SESSION_REVOKED` to `UNAUTHENTICATED` ("Please sign in again."). |
| B3-12 | SEC-14-021: the cap is in `resend_invitation` itself, not a limiter policy: `invitations.token_version` already counts sends (1 + resends), so "at most 3 resends per invitation" (AUTH §4.4) is `token_version > 3 → RATE_LIMITED` (P0001, already mapped to RATE_LIMITED). No new column, no new limiter bucket (the limiter scopes are user/session/tenant/ip, none keyed by an invitation), no action change; it holds for direct RPC calls too. The 20/hour clinic budget (`invite.tenant`) still applies. |
| B3-13 | B1-owned files are **not** edited (lead's instruction): `tests/authz/table-matrix.ts`, `tests/authz/table-matrix.spec.ts`, the generated `authz_matrix.test.sql` / `authz_completeness.test.sql` and `AUTHZ-MATRIX.md`. The exact cells to change are listed under "For the lead". |
| B3-15 | SEC-14-B2-01 (from B2): `billing_internal.apply_provider_state` restated from the applied body; the NULL-price fallback joins `plans` and keeps `kind = 'base'` only (kinds on the stack: base, trial, addon). An add-on provider plan leaves the price NULL; the state transition itself is unchanged. |
| B3-14 | Existing pgTAP files that call a D-9 command with synthetic claims (no `session_id`) now get a live session: a rolled-back `AFTER INSERT` trigger on `auth.users` creates `auth.sessions (id = user id)` for every user the file creates, and each `build_object('sub', X, …)` claim gains `'session_id', X` (mechanical transform, 20 files). `remove_member.test.sql` (which counts sessions) instead gets explicit sessions for its two acting owners and `session_id = sub` in its helper. |

## Changes

- `supabase/migrations/000201_security_fixes.sql`: sections 1-6 (header lists them). `000202_contract_cleanup.sql`: `DROP INDEX ops.jobs_tenant_id` (redundant: `jobs_tenant_last_claimed_at (tenant_id, last_claimed_at)` leads with `tenant_id`, which serves the claim's per-tenant scan and the tenants FK check).
- App: `features/visits/service.ts` (`recordVisitVitals` → `rpc("record_vitals")`), `lib/db/clinical-notes.ts` (direct writers removed), `features/consultation/schema.ts` (strict specialty_data), `lib/db/errors.ts` (`SESSION_REVOKED`).
- New pgTAP: `security_fixes_14.test.sql` (62; section 8 = SEC-14-B2-01), `session_liveness_14.test.sql` (22). Edited pgTAP: `consult_draft_save` (nurse vitals via the command, grant row false, one attribution probe changes the pulse), `queue_tokens` (receptionist update refused), `definer_functions` (record_vitals classified bound / authenticated / refuses), 20 files for live sessions (B3-14).
- Edited specs: `tests/visits/visit-service-guards.spec.ts` (mocked: the RPC call shape, no direct write, refusal message, zod first), `tests/security/role-rls.spec.ts`, `tests/consultation/record-state-parity.spec.ts`, `tests/integration/consultation-flow.spec.ts` (vitals through the command), `tests/ops/backup-runs-db.spec.ts` (pg_cron passes; +1 case: a manual/test pass does not clear it), `tests/db/error-map.spec.ts` (+1 row SESSION_REVOKED).

## Fails-without records

- `security_fixes_14.test.sql` before 000201/000202 (lane stack at 000200, base `e0fea416`): **44 of 59 failed** — tests 1, 5-6, 8, 11-12, 15-49, 54-55, 58 (SEC-14-014 search_path; IND L5 x2; backup_runner_stale manual pass; cleanup keeps pg_cron pass; last_ok_at null; replay deferrals `pending:0:20`; record_vitals 25 (function missing, grant `UPDATE (vitals)` held, the forged PATCH with `systolic 400` and a colleague's `recorded_by` was stored); S-4 9 refusals (all accepted before); S-11 grant + direct receptionist rewrite of `called_at`/`completed_at`; `jobs_tenant_id` present). Controls passed: 2-4, 7, 9-10, 13-14, 50-53, 56-57, 59.
- `session_liveness_14.test.sql` with section 6 removed from 000201 (db reset, run, restore, reset): **14 of 22 failed** — 1-2 (all 14 commands answered without SESSION_REVOKED), 6 (`recent_auth_ok('sensitive')` true on the ended session), 9-12 (api_key_create, api_v1_set_enabled, webhook_subscription_create, set_ai_opt_in accepted the ended session), 13 (the ended session created a key), 15-16 (ended session revoked the key / deleted the subscription), 21-22 (4th resend succeeded, token_version 5); 14 and 18 failed as knock-ons (the key and the subscription were already written/deleted by the ended session).
- SEC-14-B2-01: `security_fixes_14` with the pre-fix `apply_provider_state` body loaded over the fixed one (then restored): **#61 failed** (`have: addon, want: -`); the T1 and base-plan controls passed. B2's `tests/security/abuse/no-ai-purchase.spec.ts` (local copy, `it.fails` → `it`, not committed): 12/12 passed after the fix.
- `tests/db/error-map.spec.ts` with the HEAD `lib/db/errors.ts`: `× 42501 SESSION_REVOKED (V2-14 D-9)` (1 failed | 80 passed).
- `tests/ops/backup-runs-db.spec.ts` new case: covered by pgTAP test 8 above (same probe).
- B5's acceptance specs (local copies, `it.skip` removed, **not committed**): `verify-session-liveness-db` 3/3, `verify-invite-resend-db` 3/3, `verify-queue-token-grants-db` 2/2 passed after the fix (B5 recorded their failures on the unfixed tree).

## Verified (commands, counts from tool output)

- `npx supabase test db --local …/security_fixes_14.test.sql` → 62/62 PASS; `…/session_liveness_14.test.sql` → 22/22 PASS.
- `npm run test:pgtap` after `npx supabase db reset --local` (final) → `Files=130, Tests=15006`; failures only in B1-owned generated files: `authz_completeness` test 6 (`queue_tokens:authenticated:UPDATE`, `clinical_notes:authenticated:UPDATE` no longer granted) and `authz_matrix` 56 cells (573-583, 585-598, 1613-1623, 1625-1638, 3589-3590, 3595, 3823-3824, 3829) — see "For the lead".
- `npx supabase db advisors --local --type security --level warn --fail-on error` → exit 0; **no `normalize_indian_phone_e164` (SEC-14-014) warning**. Remaining WARNs: `extension_in_public` pg_trgm (SEC-14-015, PO) and `unsupported_reg_types` `private.retention_rules.executor` (new, see triage rows).
- `npx supabase db lint --local --level error --fail-on none > db-lint.json && node scripts/ci/db-lint-gate.mjs --input db-lint.json` → `db-lint-gate: PASS` (one existing allowlisted entry).
- Vitest (`CLINICOS_LANE_PORT_OFFSET=600 npx vitest run` over 148 files: tests/visits, consultation, queue, integration, today, staff,
  settings, prescriptions, rate-limit, the jobs/ops/readiness/CI specs named in the brief, every spec that calls a D-9 command, and B5's
  three specs un-skipped) → `Test Files 4 failed | 144 passed (148)`, `Tests 11 failed | 2250 passed (2261)`. The 11: 9 in
  `tests/integration/auth/auth-config-applied.spec.ts` and `password-auth.spec.ts` (Mailpit hard-coded at 54324, not lane-aware;
  B5-5 recorded the same, not related) and 2 caused by D-9 (`tests/staff/multi-role-lock-db.spec.ts`,
  `tests/staff/invite-dedupe-role.spec.ts`: psql sessions with synthetic claims and no live session) — fixed (a live `auth.sessions`
  row + `session_id`), re-run 2 files / 3 tests passed. `tests/billing` 35 files / 516 tests passed. Earlier targeted run (vitals,
  jobs, readiness, snapshot, immutability, queue, today): 34 files, 692 tests, the 2 failures fixed (`table-matrix.spec.ts` is B1's,
  reverted; `backup-runs-db` updated). Final: `tests/ci/schema-snapshot`, `migration-immutability`, `api/readiness-probe-db`,
  `tests/rate-limit` 8 files / 67 passed; `node scripts/drift/schema-snapshot.mjs --local --check` PASS.
- `npm run typecheck` pass; `npx eslint <changed files>` 0 errors (8 pre-existing warnings in untouched lines); `npm run inventory` `0 flagged, 5 noted`. No route, action signature or guard manifest changed, so the guard specs were not required.
- D-9 latency (budget + 1 ms p95): `private.assert_session_live()` costs **26-27 µs per call** (5 x 10,000 calls with a live session, SQL loop). `CLINICOS_LANE_PORT_OFFSET=600 npx tsx scripts/perf/command-latency.ts --calls 100`: `refund_payment` (a D-9 command) **p95 16.4 ms** (11-01 evidence: 20.6 ms); all 29 commands p95 ≤ 63.5 ms, 0 errors. The script exited 1 on read/range targets (search, schedule_range etc.) on a machine shared with other lanes' runs; those reads are untouched by this lane. Its cleanup also failed on a statement timeout (synthetic rows left on the lane stack, removed by the db reset that followed).

## Proposed 14-TRIAGE rows (for lane B5 / the lead)

| ID | Source | Finding | Severity | Status | Proof | Commit |
|---|---|---|---|---|---|---|
| SEC-14-014 | db advisors | `normalize_indian_phone_e164` mutable search_path | Low | Fixed | `security_fixes_14` #1-4; advisors clean | B3 000201 |
| SEC-14-015 | db advisors | `pg_trgm` in public | Low | Open: plan proposes risk acceptance; PO decides | advisors WARN 0014 | — |
| SEC-14-019 | B5 (D-9) | sensitive commands accept an ended session | Medium | Fixed | `session_liveness_14` #1-18; B5 `verify-session-liveness-db` 3/3 | B3 000201 |
| SEC-14-021 | B5 (AUTH §4.4) | no per-invitation resend cap | Low | Fixed | `session_liveness_14` #19-22; B5 `verify-invite-resend-db` 3/3 | B3 000201 |
| SEC-14-023 | 08 S-11 | queue token timestamps writable directly | Low | Fixed | `security_fixes_14` #54-55; `queue_tokens` #33; B5 `verify-queue-token-grants-db` 2/2 | B3 000201 |
| SEC-14-B3-01 | 09B S-3 | vitals attribution/ranges bypassable by direct PATCH | Low | Fixed | `security_fixes_14` #16-40 | B3 000201 |
| SEC-14-B3-02 | 09B S-4 | specialty_data unvalidated | Low | Fixed | `security_fixes_14` #41-53 | B3 000201 |
| SEC-14-B3-03 | 04-07 IND L5 | dead_letter counts outcome_unknown webhook rows | Low | Fixed (drill half: by design, B3-3) | `security_fixes_14` #5-7 | B3 000201 |
| SEC-14-B3-04 | 04-07b | backup_runner_stale accepts any ok pass; last_ok_at null after cleanup; replay keeps deferrals | Low | Fixed | `security_fixes_14` #8-15 | B3 000201 |
| SEC-14-B3-05 | 04-07d/e | redundant `jobs_tenant_id` index | Info | Fixed | `security_fixes_14` #58-59 | B3 000202 |
| SEC-14-B3-06 | 04-07 triage | `service_role` reads `vault.decrypted_secrets` | Low | Risk-accept proposed (platform grant, not revocable as postgres; B3-9) | `security_fixes_14` #56-57 | — |
| SEC-14-B2-01 | B2 (PO-21) | provider sync can set an add-on (AI) price on a clinic with no price | Low | Fixed | `security_fixes_14` #60-62; B2 `no-ai-purchase` 12/12 | B3 000201 |
| SEC-14-B3-07 | db advisors (new) | `unsupported_reg_types`: `private.retention_rules.executor` is `regprocedure` (blocks `pg_upgrade`; operational, not a security hole) | Low | Open → V2-15 (store the signature as text in an expand/contract migration) | advisors WARN | — |

## Registries (owned here) and how to regenerate them after the merge

Changed on this branch: `EXPECTED_MIGRATION = "000202"`; `FLOOR = 15006` with a FLOOR-history line (14922 + 62 + 22); REQUIRED_FILES
`+ security_fixes_14.test.sql`, `+ session_liveness_14.test.sql`; schema snapshot and `types/database.ts` (`record_vitals`).
After merging all lanes, on the merged tree (lane stack or the default stack, never hosted):

```
npx supabase db reset --local
npm run authz:gen                                   # B1's generator, after the matrix cells below are applied
npm run db:types                                    # types/database.ts
node scripts/drift/schema-snapshot.mjs --local --write
npm run test:pgtap                                  # Files=/Tests= total -> FLOOR in scripts/ci/assert-pgtap-report.mjs (+ history line)
node scripts/ci/assert-pgtap-report.mjs pgtap-report.tap
npx vitest run tests/ci/schema-snapshot.spec.ts tests/ci/migration-immutability.spec.ts tests/api/readiness-probe-db.spec.ts
```
(prefix each DB command with `CLINICOS_LANE_PORT_OFFSET=<offset>` on a lane stack.) No other lane adds a migration, so
`EXPECTED_MIGRATION` stays `000202`.

## For the lead

1. **B1 matrix (do not edit here):** in `tests/authz/table-matrix.ts` set `public.clinical_notes` `update: rpcOnly` (was
   `any(perm("consultations:edit"), perm("vitals:edit"))`; note: written only by `save_consultation_draft` and `record_vitals`) and
   `public.queue_tokens` `update: rpcOnly` (was `perm("appointments:edit")`); in `tests/authz/table-matrix.spec.ts`
   `TARGET_SIU_05_02B["public.queue_tokens"] = ["perm(appointments:view)", "rpc_only", "rpc_only"]`. On base `e0fea416` this turned
   cells 573-583, 585-598 (clinical_notes update) and 1613-1623, 1625-1638 (queue_tokens update) from `1` to `denied`, and
   `authz_completeness` #6 drops `clinical_notes:authenticated:UPDATE` and `queue_tokens:authenticated:UPDATE`.
   **D-9:** `api_keys update` and `webhook_subscriptions delete` cells for owner/admin/admin+doctor of A (base cells 3589-3590,
   3595, 3823-3824, 3829) now need a live session: the generator's principals send no `session_id`. Preferred fix in B1's
   generator: give each principal a live `auth.sessions` row and put its id in the claims (then the expectations stay `1`, and
   the session-less legs can be added as `0`). Alternative: expect `0` for those cells.
2. B5's three acceptance specs pass un-skipped on this branch's DB (3/3, 3/3, 2/2); un-skip them at merge.
3. If any other lane's new pgTAP or vitest calls a D-9 command with synthetic claims, it needs a live session (B3-14).
4. B2's `no-ai-purchase.spec.ts` SEC-14-B2-01 case passes with `it` on this DB: flip it at merge.
5. **Not done here (B4's SQL, for 000203 in the B-close round):** (a) `client_error.user` limiter policy + `reportClientRenderError`
   enforcement + guard leg; (b) 09E N7 DST gap in `private.slot_board_core` / `private.available_slots_core` and
   `schedule_range.test.sql` cases 19/19b. Reason: both arrived after the D-9 and B2 items; (a) edits the guard manifest and
   rate-limit files B4 also changed on the merged branch, which is better done on the merged tree; (b) restates two large slot
   bodies from 000199 and belongs with its own fails-without.

## For the PO

- SEC-14-015 `pg_trgm` in public: accept (plan's proposal) or schedule the move.
- SEC-14-B3-06 Vault: accept `service_role` read access to Vault as a platform default (cannot be revoked from a migration).

# 15-C1 lane notes: production env, migrate workflow, bootstrap (15-01)

Branch `v2/phase-15-c1-prod-env`, lane stack `clinicospr3c1` (offset 500, API 54821, DB 54822). Synthetic data only. Nothing
here touched a hosted project, a real secret or a production workflow run.

## What was already true

- `lib/env.ts` already had most of the production tier: `rzp_test_` refused, `sink`/`dev`/`disabled` messaging refused,
  Mailpit refused, loopback URLs refused, `JOBS_RUNNER_SECRET != CRON_SECRET`, `OPS_ALERT_EMAIL` required, `TEST_NOW` refused,
  the Fake refused, drill and diag switches refused, Turnstile test keys refused, preview deployments refused. Dev routes
  were already gated by tier (`/dev/ui` via `galleryEnabled`, `/api/dev/billing-fake` via `TEST_CLOCK_TIERS` + compile-out).
- `/api/v1` (errata X2): allowed in production, off by default at three layers (env, `platform_settings.api_v1_enabled`,
  `tenant_api_settings.api_enabled`).

## Files

| File | What |
|---|---|
| `supabase/migrations/000205_production_guards.sql` | `platform_settings.environment` (`local`/`staging`/`production`, default `local`); `private.provider_plan_id_looks_test`; trigger `plan_prices_production_guard` (test-looking provider plan id refused while production); trigger `platform_settings_environment_guard` (production one-way; becoming production refused while a test-looking id exists); `platform.set_environment(env, reason, actor)` (platform_actor rule: aal2 admin or postgres/service_role with admin p_actor; audited; same value no-op) |
| `supabase/tests/database/production_guards.test.sql` | 41 tests |
| `lib/env.ts` | production only: `NODE_ENV` must be `production`; every production secret its own value (pairs with an existing rule excluded); a Razorpay key needs its webhook secret even when `BILLING_PROVIDER` is defaulted |
| `scripts/prod/check-readiness.mjs`, `scripts/prod/checks/*.mjs` | tracer: `--local`, `--print`, `--pasted <dir>`; checks env-schema, dev-shortcuts, api-v1-default-off, razorpay-key-mode, reference-rows, environment-row, plan-ids, migrations-current, migrate-workflow, security-txt |
| `scripts/prod/migrate.mjs` (new, C1) | the workflow's steps: guard / dry-run / dump / apply / verify; production target only in GitHub Actions on feature/v2 + the staging target guard rules on the production ref; `--rehearse-local` loopback only |
| `.github/workflows/production-migrate.yml` | dispatch only; jobs `plan` (dry run → summary) and `apply` (dump → push → verify), both `environment: production` |
| `scripts/ci/workflow-policy.mjs` | `production` Environment known; rules `production-dispatch-only`, `production-environment-gate`, `production-secret-step-scope` |
| `tests/ci/workflow-policy.spec.ts` | 11 new tests; one old line used `production` as the example unknown Environment, changed to `prod` and a new assertion for `production` |
| `tests/prod/env-production.spec.ts` | 25 tests (every refusal case; cases shared with the checker) |
| `tests/prod/api-v1-default-off.spec.ts` | 5 tests (replaces the planned api-v1-404 test, errata X2) |
| `tests/prod/readiness-local.spec.ts` | 15 tests |
| `tests/prod/production-migrate-steps.spec.ts` | 15 tests |
| `tests/prod/migrate-rehearsal.mjs` | the local rehearsal (by hand; resets the lane stack) |
| `docs/runbooks/production-setup.md`, `production-bootstrap.sql`, `production-migrate.md` | per 15-01 steps 4-5, D-2, D-3 |
| registries | `app/api/ready/expected-migration.ts` 000205; `types/database.ts` (`npm run db:types`, `--local` = this lane's config); `scripts/drift/schema-snapshot.txt` (`--local --write`); `scripts/ci/assert-pgtap-report.mjs` floor 22435 + production_guards required; `tests/authz/table-matrix.ts` + generated `authz_surfaces.test.sql` and `AUTHZ-MATRIX.md` (`npm run authz:gen`); `platform_rpcs.test.sql` exact-RPC list + `set_environment` |
| `.planning/.../lanes/15-C1-migrate-rehearsal.json` | the rehearsal's JSON report (tool output) |

## Decisions

- **C1-D1 environment setter:** `platform.set_environment` (aal2 via `private.platform_actor`, audited, one-way to production;
  no path back to `local`). Enforced again by a trigger on every path (a direct UPDATE in the SQL editor too). The bootstrap
  SQL calls it. Default `local` keeps local stacks, CI and the existing staging project unchanged.
- **C1-D2 test-looking ids:** not `plan_<8-40 alphanumerics>`, or containing test/fake/synth/dummy/sample/example/mock/stub.
  **Honest limit:** Razorpay test- and live-mode plan ids share the `plan_` shape, so the DB cannot tell a real test-mode id
  from a live one; it refuses our fixture ids (`plan_FakeStandard`, `plan_SyntheticStd01`, ...), runbook placeholders and
  paste errors. A fixture id without a marker (`plan_T14b3Base`) is not caught (it only exists in non-production tests).
  Compensation: env refuses `rzp_test_` in production; the checker reads the key mode from `/api/ready`
  (`providers.razorpay`, C2); production-setup.md §7 has the PO fetch the plan with the LIVE key (a test-mode id answers 400).
- **C1-D3 trigger functions are SECURITY INVOKER** (every writer can read both tables; a writer that cannot is refused =
  fail closed). Only `platform.set_environment` is definer, so definer_functions.test.sql needed no change.
- **C1-D4 two approvals:** both workflow jobs sit in `production` (no reviewer-free Environment ever holds the production
  DB URL); the PO approves `plan`, reads the pending list, then approves `apply`.
- **C1-D5 production jobs run from feature/v2** (the existing policy requires the feature/v2 guard + exact-ref step for every
  Environment job). When v2 moves to `main` at go-live, workflow and policy move together.
- **C1-D6 env additions kept minimal**; the plan's "refuse equality with staging-known values by hash list" was not built
  (Claude cannot know staging values; the C49 rotation checklist covers it). The new "each secret its own value" rule covers
  reuse inside production.
- **C1-D7 BILLING_PROVIDER unset in production without keys still boots** (comp fallback if KYC is late: every billing call
  fails closed with `billing_not_configured`); the checker reports key mode `off` as info, not pass.

## Conflicts noted (for the lead / PO)

- **Bootstrap "calls only platform.* RPCs" vs "platform admin row":** no RPC can create the first admin (every platform.* RPC
  needs an existing one). The bootstrap does the one direct insert into `platform_admins` (audited by trigger), as
  `platform-admin-bootstrap.md` §2 already states. Everything else goes through `platform.update_settings`,
  `platform.set_environment`, `platform.create_plan_price`.
- **Rehearsal cannot run `supabase db push`:** the agent permission policy denied `supabase db push --db-url <loopback>
  --dry-run`. The rehearsal therefore runs the local equivalents (`migration list/up --local`) for the two push steps; guard,
  dump (backup.sh) and step order are the workflow's own code. The `db push` argv is unit-tested (production-migrate-steps).
  The PO's first dispatch is the first real run of `db push` through this workflow.

## Test commands and results (copied from output)

- `npx supabase test db --local supabase/tests/database/production_guards.test.sql` → `Files=1, Tests=41 ... Result: PASS`
- Full pgTAP after `npx supabase db reset --local`: `npm run test:pgtap` → `Files=135, Tests=22435 ... Result: PASS`;
  `node scripts/ci/assert-pgtap-report.mjs <report>` → `files=135 tests=22435 passed=22435 failed=0 skipped/todo=0 floor=22435 required=135`, `PASS`.
  (A first full run on the stack without a fresh reset failed one unrelated data-dependent test, clq9 test 68; after the
  reset it passed. Same symptom as noted in 11-VERIFICATION.)
- `CLINICOS_LANE_PORT_OFFSET=500 npx vitest run tests/prod tests/ci/workflow-policy.spec.ts tests/config/env-schema.spec.ts tests/config/env-boot.spec.ts tests/api/api-v1-switch.spec.ts tests/api/readiness-probe-db.spec.ts tests/authz/generator-drift.spec.ts tests/ci/schema-snapshot.spec.ts tests/ci/env-example.spec.ts`
  → `Test Files 12 passed (12)`, `Tests 550 passed (550)`; `tests/ci/pgtap-report.spec.ts` → `Tests 13 passed (13)`.
- `node scripts/prod/check-readiness.mjs --local` → 9 PASS/INFO, `FAIL security-txt contains a REPLACE-ME placeholder`,
  `RESULT: 1 check(s) failed` (expected until PO action 11). With security.txt filled in temporarily: `RESULT: all checks passed`, exit 0 (restored).
- Bootstrap SQL on the lane stack (psql via docker exec): placeholders → `BOOTSTRAP_REFUSED: a placeholder is unchanged`;
  `plan_FakeStandard01` → `BOOTSTRAP_REFUSED: live_plan_id is not a live-shaped Razorpay plan id`; state `99` → refused;
  valid synthetic values → verify row `1 | production | f | 27 | 1 | 0 | 4`, COMMIT; second run → same row (idempotent).
  The real verify SQL (`--print`) output from that stack fed to `--pasted` → all pass except `reference-rows` (catalogues not
  loaded locally) and `security-txt`. Stack reset afterwards (environment back to `local`).
- Rehearsal: `CLINICOS_LANE_PORT_OFFSET=500 node tests/prod/migrate-rehearsal.mjs` → `"passed": true`; dry-run
  `1 pending: 000205_production_guards.sql`; dump `ok|pre-migrate/2026-12-13T080034Z.tar.age`; apply done; verify `0 pending`
  (report: `lanes/15-C1-migrate-rehearsal.json`).
- `npm run typecheck` → clean. `npx eslint` on every changed file → 0 errors (one pre-existing warning in table-matrix.ts).
- `node scripts/ci/workflow-policy.mjs` → `PASS (9 workflow(s))`.
- `node scripts/ci/migration-immutability.mjs --base origin/feature/v2` → `PASS (... 178 applied unchanged; 5 new above 200)`
  (origin/feature/v2 does not have PR #62's 000200-000204 yet).
- `npx supabase db advisors --local --type security --level warn --fail-on error` → exit 0; 2 pre-existing WARNs
  (pg_trgm in public, regprocedure column), none from 000205.

## Fails-without records

- `rzp_test_` refusal removed from lib/env.ts → `× a Razorpay test-mode key (rzp_test_) is refused in production...`,
  `× production refuses: Razorpay test-mode key (rzp_test_) (names RAZORPAY_KEY_ID)`, `Tests 2 failed | 23 passed (25)`. Restored.
- New env block disabled → `Tests 5 failed | 20 passed (25)` (NODE_ENV, secret reuse x2, webhook secret). Restored.
- `plan_prices_production_guard` disabled → `Failed tests: 10, 32-34, 36-37, 41` of 41. Re-enabled.
- `platform_settings_environment_guard` disabled → `Failed tests: 10, 27-29, 39-41` of 41. Re-enabled.
- workflow-policy `isProduction = false` → `Tests 11 failed | 1 passed | 76 skipped (88)` for the 15-01 block. Restored.
- readiness `plan-ids` local check disabled → `× fails plan-ids on a seeded test-looking provider plan id`. Restored.
- migrate.mjs GitHub-Actions-only gate removed → `Tests 2 failed | 13 passed (15)`. Restored.

## Handoffs to lead

1. **C2:** the checker reads the Razorpay key mode from `/api/ready` as `providers.razorpay` (`live`|`test`|`off`; also accepts
   `providers.billing`). Please align C2's field name or tell C1.
2. **C3:** the workflow's dump step uses Environment `production` names `PRODUCTION_BACKUP_S3_{ACCESS_KEY_ID,SECRET_ACCESS_KEY}`
   (secrets), `PRODUCTION_BACKUP_{AGE_RECIPIENTS,S3_ENDPOINT,S3_BUCKET,S3_REGION}` and `PRODUCTION_STORAGE_S3_{ENDPOINT,REGION}`
   (variables), `PRODUCTION_STORAGE_S3_{KEY_ID,SECRET}` (secrets), prefix `pre-migrate/`. Align with C3's production backup
   stack names; production-setup.md §4 lists them.
3. **C5:** `scripts/prod/g6-checklist.mjs` line `api-v1` still points at `tests/prod/api-v1-404.spec.ts`; the test is
   `tests/prod/api-v1-default-off.spec.ts`. `migrations` line can cite `tests/prod/migrate-rehearsal.mjs` and
   `production-migrate-steps.spec.ts`. production-bootstrap.sql and production-setup.md §7 point at
   `docs/runbooks/uat-campaign.sql` (C5) — the only link that does not resolve until C5 merges.
4. **Registries:** if C5 adds 000206, re-run `npm run db:types`, `schema-snapshot.mjs --local --write`, bump
   `EXPECTED_MIGRATION`, re-measure the pgTAP floor (C1 measured 22435 at 000205).
5. **Files outside the C1 list touched (registries for 000205):** `tests/authz/table-matrix.ts` (+ generated
   `authz_surfaces.test.sql`, `AUTHZ-MATRIX.md`) and `supabase/tests/database/platform_rpcs.test.sql` (exact RPC list).
6. The adversarial reviewer should look at: migrate.mjs target guard + redaction, the policy rules, the bootstrap refusals,
   the secret-looking-paste refusal in check-readiness `--pasted`.

## PO actions created or changed

| Action | Runbook | Verify |
|---|---|---|
| Create GitHub Environment `production` (PO reviewer, feature/v2, 5 secrets, 7 variables) | production-setup.md §4 | §4 verify line |
| Dispatch + approve `production-migrate` (twice per run) | production-migrate.md §3 | its verify block |
| Run `production-bootstrap.sql` with psql `-v` values; fetch the live plan with the live key | production-setup.md §7 | bootstrap verify row; `live plan fetch: 200` |
| Hooks, Vault runner secrets, cron check | production-setup.md §5 | cron counts |
| Readiness on production | production-setup.md §10 | `node scripts/prod/check-readiness.mjs --print`, then `--pasted <dir>` |
| security.txt contact (existing PO action 11) | — | `check-readiness --local` security-txt PASS |

## Review fix round (adversarial review `reviews/v215-review-adversarial.md`, branch fast-forwarded to `e5d8e0fb`)

| Finding | Fix | Test / evidence |
|---|---|---|
| R-3 (dump skipped on "no history") | `migrate.mjs dump` is never skipped. The pending set and the state come from the DATABASE (`supabase_migrations.schema_migrations`, `ops.backup_runs` presence, counts of public tables / auth users / storage objects) read through `ops/bin/psql-restricted.sh`; counts printed and written to the summary. History drift (applied version without a file, pending file older than the newest applied) is refused. backup.sh's outcome is classified from its log lines (`classifyBackup`): `ok` (exit 0 + `backup.done`), `stale` (exit 3 + `backup.deadman runner_stale`; psql's own error exit is also 3, which was ambiguous before), `empty` (record-step failure accepted ONLY when the state read found no `ops.backup_runs` and the archive was uploaded with its digest); else failed. | unit: drift + `classifyBackup` cases; rehearsal `REHEARSAL_RESET_TO=000001` (no ops schema): dump done `(empty project: no ops.backup_runs row yet)`, archive listed, digest in summary (`lanes/15-C1-migrate-rehearsal-empty.json`) |
| R-4 (no plan/apply binding) | `plan`'s dry-run step (`id: dryrun`) writes job output `pending` (`none` or comma list); `apply` passes it as `APPROVED_PENDING` to the dump and apply steps; both recompute and refuse (exit 2, nothing dumped/applied) on any difference or a missing/malformed list. workflow-policy PASS. | unit: `parseApproved` / `approvalProblems`; CLI refuses a malformed list before any DB read; both rehearsals run a dump with a tampered list first: `dump:2` `REFUSED: the pending migrations changed since plan was approved`, then the real list passes |
| R-5 (dry-run parse fails open) | `pendingFromDryRun` returns files only after the CLI's listing header `Would push these migrations:` (and needs ≥1 file there), `[]` only on the sentinel `Remote|Local database is up to date.` (both strings read from the pinned CLI 2.120.0 binary); anything else throws. On production the CLI's set must equal the history-derived set. | unit: empty / other text / file names without header / header without files / near-sentinel all throw |
| R-6 (second admin on re-run) | bootstrap step 0 refuses when an active platform admin other than `admin_user_id` exists. | lane stack: valid run COMMIT (verify row `1 / production / f / 27 / t / 1 / 0 / 9`), re-run same id COMMIT, other id → `BOOTSTRAP_REFUSED: another active platform admin exists`; active admins stayed 1 |
| R-8 | production-setup.md: `curl -u "<live key id>"` with the secret pasted at curl's prompt; Vault secrets created in the Vault UI with a warning about SQL-editor history (name-only check query kept); `PRODUCTION_BACKUP_S3_*` = access key of `PreMigrateWriterUser` (`docs/ops/backup-restore.md` §2 step 8). | docs |
| R-2 (my half) | the dump step reads backup.sh's digest file and writes "Pre-migrate archive (digest authority)" (object key, SHA-256, bytes) to the run summary plus step outputs `archive_key` / `archive_sha256`. production-migrate.md §5: restore only with `ops/restore-drill/run.sh --expect-sha256 <that digest>`; never restore a pre-migrate archive whose digest is not in a production-migrate run summary. | rehearsals: `sha256_in_summary: true` |
| Info: staging ref | production target refuses unless `SUPABASE_PROJECT_REF_STAGING` is set (20-char ref) and differs from the production ref; the workflow passes `vars.SUPABASE_PROJECT_REF_STAGING` to every migrate step; production-setup.md §4 adds it as a production Environment variable (now 8 variables). | unit: staging URL + staging ref refused; missing variable refused |
| Info: plan approval | production-migrate.md §1: approving `plan` hands the DB secret to the code at that feature/v2 SHA, so it is a code approval. | docs |

Fails-without (each restored, `cmp` against the backup copy):
- R-5 `return []` instead of throwing → `× review R-5: an unrecognised dry-run output is an error`, `Tests 1 failed | 20 passed (21)`.
- R-4 `approvalProblems` always empty → `× review R-4: apply refuses unless the recomputed pending set equals...`, `1 failed | 20 passed`.
- R-3 `classifyBackup` accepting any failure → `× review R-3: the dump outcome comes from backup.sh's log lines...`, `1 failed | 20 passed`.
- R-3 drift check removed → `× review R-3: the pending set comes from the migration history, and history drift is refused`, `1 failed | 20 passed`.
- staging-ref refusal removed → `× review Info: refuses the staging ref...`, `1 failed | 20 passed`.
- R-6 guard removed → the second-admin run COMMITs with `active_admins 2`.

Runs (copied from output):
- `npx vitest run tests/prod tests/ci/workflow-policy.spec.ts` → `Test Files 5 passed (5)`, `Tests 154 passed (154)` (production-migrate-steps now 21).
- `node tests/prod/migrate-rehearsal.mjs` (reset to 000205): `passed true`, steps `guard:0 dry-run:0 dump:2 dump:0 apply:0 verify:0`, backup_run `ok|pre-migrate/2026-12-13T091626Z.tar.age`.
- `REHEARSAL_RESET_TO=000001` (183 pending, no ops schema): `passed true`, same steps, `(no ops schema: no row)`, archive listed, digest in summary.
- `npm run typecheck` clean; `npx eslint scripts/prod tests/prod` 0 problems; `node scripts/ci/workflow-policy.mjs` → `PASS (9 workflow(s))`.
- Not touched: the lead's order-independence edits to `readiness-local.spec.ts` / `api-v1-default-off.spec.ts` live on the integration branch; this round did not edit those two files.

New PO-facing change: Environment `production` needs the variable `SUPABASE_PROJECT_REF_STAGING` (8 variables), and the backup
stack must exist before the FIRST migrate dispatch (the empty-project dump is no longer skipped).

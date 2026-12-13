# V2-15 adversarial security review (PR-3)

Reviewer: fresh-context Opus agent, no implementer context, read-only checkout detached at `8601d875`, diff `59104461..8601d875`
(2026-12-13). Nothing was modified, no database, Docker or network was used; the only execution was `checkWorkflow()` from
`scripts/ci/workflow-policy.mjs` as pure node against `production-migrate.yml` and mutated copies. The findings below are the
reviewer's report, kept verbatim in substance; the disposition column is the lead's (fix round, see `15-SUMMARY.md`).

**Verdict:** no Critical or High finding. 3 Medium, 6 Low, Info items, 2 unconfirmed suspicions.

| ID | Sev | Where | Finding | Recommended fix |
|---|---|---|---|---|
| R-1 | Medium | `ops/backup/production/run-backup.sh:41-52`, `stack.mjs` `codeBuildProject` | `DB_URL`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_AGE_RECIPIENTS` are CodeBuild env vars; any `codebuild:StartBuild` caller can override them (`environmentVariablesOverride`). Nothing pins them to the deployed values: an override can send the SSM-injected DB password to an attacker host (libpq cleartext auth under `sslmode=require`), or exfiltrate a full dump encrypted to attacker keys. | Bake project ref, bucket, endpoint and a recipients hash into the SHA-pinned buildspec at render time; refuse differing env; check DB host/user against the ref; `PGREQUIREAUTH=scram-sha-256`; restrict `StartBuild` to the scheduler (document or SCP). |
| R-2 | Medium | `stack.mjs` writers, `ops/backup/backup.sh` | Archives are age-encrypted to public recipients and unsigned: a leaked writer credential (the static pre-migrate key) can plant a newer archive that decrypts cleanly; a restore of "the newest" archive loads attacker-chosen data/policies. Object Lock keeps genuine versions but not "newest". | Producer-side digest authority (signature/HMAC, or the SHA-256 recorded by the producing job) verified by the restore tooling before restore; `aws:SourceIp` or short rotation for the static user. |
| R-3 | Medium | `scripts/prod/migrate.mjs:186-200`, `pendingFromDryRun` `:93` | The pre-migrate dump is skipped when every local migration appears in the dry-run text ("no history"); a data-bearing DB with a missing/empty `schema_migrations` (missed history step after a restore, CLI change) is applied with no fresh backup. | Decide from DB state, or never skip in production (allow an empty dump); print counts. |
| R-4 | Low | `production-migrate.yml` apply job, `migrate.mjs apply` | No binding between the pending set the PO approved in `plan` and what `apply` pushes hours later (`db push --yes` on whatever is pending then). | `plan` emits the pending list as a job output; `apply` recomputes and refuses on a difference. |
| R-5 | Low | `migrate.mjs:93-95`, `:228-240` | `pendingFromDryRun` fails open: an unrecognised output format reads as "0 pending", so `plan` says nothing pending and `verify` passes. | Require an explicit up-to-date sentinel or one recognised listing header, else fail (or diff `schema_migrations` directly). |
| R-6 | Low | `docs/runbooks/production-bootstrap.sql:136-138` | A re-run with a different `admin_user_id` silently adds a second active platform admin via the direct insert. | Step 0 refuses when an active admin other than `admin_user_id` exists. |
| R-7 | Low | `docs/runbooks/uat-campaign.sql` `\o :csv_path` | The code CSV (bearer secrets) is created with the default umask (often world-readable). | Pre-create with mode 600 after validation, or require `umask 077` and check the mode. |
| R-8 | Low | `docs/runbooks/production-setup.md:121`, `:89`, `:66` | Live Razorpay secret on a `curl -u id:secret` command line (shell history, `ps`); the jobs runner secret typed into the SQL editor (query history); `PRODUCTION_BACKUP_S3_ACCESS_KEY_ID` described as "the write-only backup role" (a role has no static key; it is `PreMigrateWriterUser`). | `curl -u "<id>"` (prompt) or netrc; Vault UI or a history warning; name the right principal. |
| R-9 | Low | `supabase/tests/restore_drill_checks.sql` (items 14-16) | No object-level check for anon EXECUTE on restored functions; a partial reset (tables done, functions not) passes while exposing `public` SECURITY DEFINER functions to anon. | Assert anon EXECUTE only on the allowlisted anon functions via `aclexplode(proacl)`. |

## Info

- `platform_settings.environment` one-way rule: `postgres` can bypass it (DISABLE TRIGGER, `session_replication_role = replica`,
  deleting the singleton row, which also switches the `plan_prices` guard off). No API grant, so only `postgres`; acceptable.
- Production target guard checks `PRODUCTION_DB_URL` against `SUPABASE_PROJECT_REF_PRODUCTION` (same Environment) but does not
  refuse the staging ref: a staging URL plus staging ref pasted by mistake would pass. Cheap fix: refuse the staging ref.
- Workflow-policy detects production secrets by the substring `PRODUCTION`; the real control is the Environment secret.
- The `plan` approval hands the DB secret to the code at that feature/v2 SHA: the PO's approval is effectively a code approval of the
  branch head. The runbook should say so.

## Unconfirmed suspicions

- S-1: `/api/ready` keys its limiter on the first `x-forwarded-for` value (pre-existing `lib/rate-limit/limit.ts:126`); if the
  platform does not overwrite client XFF, rotation evades the per-IP limit; with no XFF all callers share `ready:unknown`, so an
  attacker could make the uptime monitor see 429s.
- S-2: whether CodeBuild masks `PARAMETER_STORE` values in logs if a script ever echoed them (nothing echoes them).

## Checked and found sound (reviewer)

`lib/env.ts` production tier; `production-migrate.yml` (dispatch-only, read-only token, ref check per job, both jobs in Environment
`production`, step-scoped secrets, SHA-pinned actions, `persist-credentials: false`, `npm ci --ignore-scripts`, no inputs, password
masked and passed as PGPASSWORD, redacted output, no artifacts); the workflow-policy rules (mutations rejected); 000205 and 000206
(definer/invoker hygiene, grants, actor/aal2, audit, closed key list, URL/e-mail/phone checks, no XSS path on `/help`); bootstrap and
campaign SQL quoting, transactionality and refusals; the backup stack (public access blocked, BucketOwnerEnforced, TLS-only, Object
Lock COMPLIANCE, PutObject-only prefix-scoped writers, MFA restore reader, no access key in the template, SHA-verified buildspec);
`run-backup.sh` (static keys refused, umask 077 credentials, validated ids, atomic conditional UPDATE claim, concurrency 1); the
restore default-privilege reset (narrows only); the restore drill (loopback only); `paste-guard` / `verify-*` / `check-readiness`
(secret-shaped input refused and never echoed, no hosted connection); `/api/ready` (mode only, limiter-fault path); `alert-drill.mjs`
(docker-exec only, cron restored in `finally`, production checks in BEGIN/ROLLBACK); committed fixtures synthetic.

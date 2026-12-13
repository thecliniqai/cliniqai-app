# Runbook: approval-gated production migrations

V2-15 plan 15-01 step 3, decision D-2 (P1-35b); roadmap §17.1 "Approval-gated migrations; migrations reproducible from
scratch in CI". The PO dispatches and approves; **agents never dispatch this workflow** and never hold the production
database URL. Workflow: `.github/workflows/production-migrate.yml`; step script: `scripts/prod/migrate.mjs`.

## 1. What the workflow does

```
workflow_dispatch (PO, from feature/v2)
  └─ job plan    [Environment production: approval 1]  guard → dry run (`supabase db push --dry-run`) → pending list in the run summary
       └─ job apply [Environment production: approval 2]  guard → FT-02 dump (ops/backup/backup.sh) → `supabase db push --yes` → verify (nothing pending)
```

- **Dispatch only.** No push, pull-request, schedule or workflow-run trigger: no job can run on a pull request or a push.
  `scripts/ci/workflow-policy.mjs` (CI `static`) fails any production workflow that gains another trigger
  (`production-dispatch-only`), a job outside the `production` Environment (`production-environment-gate`) or a
  production secret outside a single step's `env` (`production-secret-step-scope`).
- **Two approvals.** Each job waits in the `production` Environment (you are its required reviewer). Approve `plan` to let
  it read the pending list; read that list in the run summary; then approve `apply`. The approval that changes production
  is never blind.
- **Target guard.** `migrate.mjs` refuses unless it runs in GitHub Actions on `refs/heads/feature/v2`, and the URL is the
  project named by `SUPABASE_PROJECT_REF_PRODUCTION` (Supabase host or session pooler only, TLS required, no query
  parameter but `sslmode`, no IP or loopback). The CLI gets the URL without its password (`PGPASSWORD` instead); the
  password is masked in the log.
- **Dump before apply.** `apply` takes an on-demand FT-02 dump (database + Storage, age-encrypted to the two backup
  recipients) under `pre-migrate/` in the production backup bucket before anything changes. A failed dump stops the job
  and nothing is applied. The first run on an empty project skips the dump (no history yet: nothing to lose). Exit 3 of
  `backup.sh` (dump uploaded, job runner stale) lets the migration proceed with a warning; check `docs/runbooks/alerts.md`.
- **Verify.** After apply the dry run must show nothing pending, and `/api/ready` on the deployment must report
  `checks.schema: "current"` once the matching release is live.

## 2. One-time setup

GitHub Environment `production` with you as required reviewer, `feature/v2` as the only deployment branch, the database
URL and backup secrets, and the variables: `docs/runbooks/production-setup.md` §4.

## 3. Running a migration

1. Merge the release into `feature/v2` (CI green: the migration files are proved from scratch by CI's database jobs and the
   nightly drift check).
2. Actions > **Production migrate** > Run workflow > branch `feature/v2`.
3. Approve **plan**. When it finishes, open the run summary: "Pending migrations (dry run)" lists the files. Check they
   are exactly the release's new migrations (expand-only changes; no edit of an applied migration; CI's
   `migration-immutability` gate enforces that).
4. Approve **apply**. Watch for "Backup archive" in the summary (object key and SHA-256: keep them with the release
   notes), then "After apply (verify): Nothing pending".
5. Deploy (or promote) the matching release in Vercel; `/api/ready` shows `checks.schema: "current"`.

Order for app vs schema: migrations are expand-only (expand → migrate → contract), so the new schema works with the
running release; apply first, then deploy. A contract migration ships in a later release after the code stopped using
what it removes.

## 4. Local rehearsal (agents and the PO)

The same script and step order against a throwaway local stack (never a hosted database):

```bash
npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor
CLINICOS_LANE_PORT_OFFSET=<your lane offset, not 0> node tests/prod/migrate-rehearsal.mjs
```

It resets the local stack to the second-newest migration, then runs guard → dry run → dump (backup.sh `BACKUP_ENV=local`,
throwaway age keys and bucket) → apply → verify, and prints a JSON report. The dry-run and apply steps use
`supabase migration list/up --local` (the local equivalents of `db push`, which agent sessions may not run); the guard,
the dump and the step order are the workflow's own code. Last recorded run:
`.planning/phases/15-production-readiness-uat-launch/lanes/15-C1-migrate-rehearsal.json`.

## 5. If something goes wrong

- **plan fails** (guard refused, cannot connect): nothing changed. Read the refusal line (it names the rule, never the
  password); fix the Environment secret or variable; dispatch again.
- **dump fails**: nothing was applied. Fix the backup configuration (`docs/ops/backup-restore.md`) and dispatch again.
  Do not skip the dump on a database with data.
- **apply fails part-way**: each migration file runs in its own transaction, so the database stops at the last good file;
  `supabase_migrations.schema_migrations` shows where. Do not edit the failed file if it was applied anywhere else; write
  a forward fix (a new migration) and run the workflow again. If data was damaged, restore from the `pre-migrate/` dump of
  this run (`docs/runbooks/backup-restore.md`, `--expect-sha256 <the summary's SHA-256>`), then forward-fix.
- **verify fails** (still pending): run the workflow again; if it persists, stop and tell Claude (it reads the redacted
  run log only).
- **Rollback of the app**: Vercel instant rollback to the previous deployment; the schema stays (expand-only), so the
  previous release keeps working.

## Verify block (paste back after each run)

```
run id:                      <GitHub Actions run id>
pending (from the summary):  <file names>
pre-migrate archive:         <object key>  sha256 <64 hex>   (or "skipped: first apply")
after apply:                 Nothing pending
/api/ready checks.schema:    current
```

# Runbook: production migrations and releases

Environments plan C5; PO decisions of 2026-12-21 and 2026-12-25. The PO does every step here. Agents never dispatch `production.yml`,
never approve it, and never touch the production project.

## 1. The release model

One long-lived branch, `main` (`docs/runbooks/staging.md` §14 has the move from `feature/v2`):

| Environment | Changes |
|---|---|
| staging | on every merge into `main` (Vercel `clinicos-staging`; `staging.yml` migrates, after your approval while the repository is public) |
| production and demo | only when you start `production.yml` / `demo.yml` from `main` by hand and promote that commit's build |

`main` changes only through a PR (never a direct push, never a force-push; the v1 baseline stays at tag
`v1.0-mvp-baseline`). The Vercel project `clinicos-production` has production branch `main` and
**auto-assign of the custom domain off**: a merge builds the new version, but `app.thecliniqai.com` keeps serving the
old build until you promote the new one, after the migration (§3). Migrations first, then the app.

## 2. Before a release

1. Staging has run the release: `/api/health` on staging reports the commit you release and `staging.yml` migrated it. The
   workflow always takes the newest commit of `main`, so merge nothing more until the release is done.
2. Every migration in the release follows expand → migrate → contract (`docs/runbooks/staging.md` §6). A contract
   migration (drop or rename) ships only in a release after the one that stopped using the object.
3. That commit has a **green full run**: a normal PR runs only the smoke lane, and there is no release PR any more. Either
   last night's scheduled **Nightly** ran on this commit and is green, or start one: Actions → **CI** → Run workflow →
   `main`, and wait until it is green (about half an hour). `migrate` and `reference-data` refuse without it.

## 3. Run the migration

1. **Plan.** GitHub → Actions → **Production** → Run workflow → branch **main**, task `plan` (the default). It changes
   nothing. Open the run's **Summary** page: it shows the commit, the pending migration files with their count, and the
   value to type in step 3. The fresh-backup check (§5) warns if a backup is needed first.
2. **Read it.** The files must be the ones you expect. A red plan means history drift (an applied version without a file,
   two files with one number, or a file older than the newest applied one): stop and ask Claude.
3. **Migrate.** Run workflow again → branch **main**, task `migrate`, and paste the value into **confirm** (the full commit
   SHA). While the repository is public, GitHub also asks you to approve Environment `production`. The run plans again and
   refuses if:
   - `confirm` is not the commit it runs on (somebody merged since your plan: start again at step 1);
   - that commit has no green full run (§2 step 3).
4. `migrate` checks the target (`scripts/staging/target-guard.mjs --env production`: the production ref, not staging's
   or demo's, from `main` only), runs the **fresh-backup gate** (§5: stops unless the newest production backup is ok
   and less than 2 hours old), runs `supabase db push --dry-run`, then applies the migrations.
5. It then waits up to one hour for the release: in Vercel → `clinicos-production` → Deployments, open the build of the
   same commit and **Promote** it (or "Assign domain"). The job passes when `/api/health` reports that commit (or a
   descendant) and `/api/ready` answers `status: ready` with `checks.schema: current`.
6. If the wait times out, the migration is still applied; promote the build and confirm `/api/ready` by hand.
   On the first run (`first_run` ticked) the job skips the wait: the domain may still point at the old v1 project
   until `production-setup.md` §4 step 7.

**Never re-run a write job; start a new run.** "Re-run jobs" repeats the old run: its old commit, its old workflow file and
the plan it read then. Do not use it for `migrate` or `reference-data`, not even after a
failure half-way: the workflow refuses a re-run. Start again with task `plan`.

**Before the repository goes private: delete the existing Production and Demo workflow runs** (Actions → Production, then Demo →
the run's `…` menu → Delete workflow run). Re-running an old run uses the old file without the new checks, and nobody has to
approve it any more. The Environments stay as they are.

## 4. The first run (empty project)

The read-only role does not exist on a new project, so the first run is different:

1. Run workflow with task `plan` and **`first_run` ticked**: it lists every file without connecting and shows the value
   to type.
2. Run workflow with task `migrate`, `first_run` ticked and the value in `confirm`. `migrate` first checks the database is a new, empty project (no table in `public`, no
   applied migration) and refuses otherwise; then it applies every migration.
3. In the production SQL editor, run block 4 of `docs/runbooks/production-bootstrap.sql` (read-only role, its
   migration-history grant; the backup-freshness grant only once migration 000214 is applied), set the role's
   password, and store `PRODUCTION_DB_URL_RO` (Session pooler, user `clinicos_drift_ro.<ref>`) in Environment
   `production-readonly`.
4. Every later run leaves `first_run` unticked.
5. If the first run fails midway (some migrations applied), `first_run` is refused from then on (the database is no
   longer empty). Do step 3 (read-only role, `PRODUCTION_DB_URL_RO`), then start a new run without `first_run`: `plan`
   lists the remaining files and `migrate` applies them. Without `first_run` the fresh-backup gate (§5) applies: on a
   rebuilt production project run the backup job first, or recreate the still-empty project and start at step 1.

## 5. Fresh-backup gate (FT-02, C9)

FT-02 asks for a fresh dump before every production migration. Production backups run in Google Cloud (D6,
2026-12-21: Cloud Run job `clinicos-backup` in the separate backup project, archives in Cloud Storage `asia-south1`;
`docs/runbooks/backup-restore.md` §12), twice a day at 02:00 and 14:00 IST. The `migrate` job cannot reach Google Cloud,
so it checks the record the backup job writes into production: `scripts/prod/backup-gate.mjs` reads the newest
production row of `ops.backup_runs` in a read-only transaction with the owner URL the approved job already holds
(`PRODUCTION_DB_URL`; the URL is never printed) and **stops the migration** unless that backup is `ok` and started less
than **2 hours** ago. It reads the table itself, so it works before migration 000214 is applied. There is no bypass.
The `plan` job shows the same verdict as a warning before you approve, read with the read-only role through
`ops.backup_freshness` (000214); until 000214 is applied (and its grant run, bootstrap block 4) that warning says the
function is missing, which is expected. Skipped on the first run (empty database).

**How to get a fresh backup before a migration.** If the last scheduled run (02:00 or 14:00 IST) is less than 2 hours
old, nothing to do. Otherwise, before you start the workflow (or after `plan` warns), open Cloud Shell in the backup
project and run one line; it waits until the backup is done (a few minutes):

```
gcloud run jobs execute clinicos-backup --region asia-south1 --wait
```

Then start the workflow (§3) within 2 hours.

The gate trusts the `ops.backup_runs` row; only the backup job and the owner URL (reviewed `migrate` job) can write it. If the gate fails anyway, its message says why: no
backup recorded, the newest one failed (see the alert e-mail and §12.3 of the backup runbook), or too old.

## 6. Reference data

The medicine catalogue (CDCI) and the OPD diagnosis list are not migrations. After the first migration, run workflow
task `reference-data` with the commit in `confirm` (§3 steps 1 to 3). It refuses unless the plan lists **0 pending**
migrations, because it loads with the newest code. `scripts/reference-data.ts` builds the API URL from
`SUPABASE_PROJECT_REF_PRODUCTION`, refuses another environment's ref or a non-secret key, never reads `.env`, and is
idempotent (safe to re-run after a catalogue update).

## 7. Rollback

There are no down migrations. Roll the **app** back by promoting the previous production build in Vercel (allowed only
while the schema is compatible with it: never across a contract migration). Fix a bad migration forward with a new
migration through the normal path. Data restore: `docs/runbooks/backup-restore.md` §12.7 (from the archive the gate
proved fresh before the migration).

## 8. What protects the production database

- Every write task needs the typed commit SHA and a green full run of that commit (`scripts/release/green-run.mjs`: a
  dispatched CI run or a scheduled Nightly; an error of the GitHub API is a refusal). The policy check refuses a workflow
  without these steps, or a production migration without the backup gate. This replaces the reviewer: on a private
  repository, GitHub Team has no required reviewers.
- Environment `production`: deployment branch `main` only (and required reviewer you, while the repository is public).
  `production-readonly`: branch `main` only, read-only credential only (`_RO`).
- Runs wait in a queue (`queue: max`, group `production`): a later run never drops a waiting migration.
- The policy check accepts only the exact plan, first-run, backup and migration steps, and refuses `--include-all`.
- Every job starts with a case-sensitive `main` check and requires a manual dispatch; the policy check
  (`scripts/ci/workflow-policy.mjs`) refuses a production job from feature/v2, a staging or demo secret in a production
  job, a production secret anywhere else, a checkout of another ref, a PR trigger, a `write` token, a cache, or install
  scripts.
- The target guard refuses a URL of another project (by host or pooler user), a production ref equal to the staging or
  demo ref, loopback and IP targets, re-targeting query parameters, and any branch but `main` on a runner.
- The app refuses to build with `APP_ENV=production` from any branch but `main` (`lib/env.ts`, C2).
- While this repository is public, its Actions logs are public: no step prints a value; the guard masks the database
  password; the CLI gets it only as `PGPASSWORD`.

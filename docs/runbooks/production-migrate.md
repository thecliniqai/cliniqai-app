# Runbook: production migrations and releases

Environments plan C5; PO decisions of 2026-12-21. The PO does every step here. Agents never dispatch `production.yml`,
never approve it, and never touch the production project.

## 1. The release model

| Branch | Deploys | How |
|---|---|---|
| `feature/v2` | staging | automatically on every merge (Vercel `clinicos-staging`; `staging.yml` migrates after your approval) |
| `main` | production and demo | a PR `feature/v2` → `main` that you merge; then you start `production.yml` / `demo.yml` by hand |

`main` changes only through a PR from `feature/v2` that you merge (never a direct push, never a force-push; the v1
baseline stays at tag `v1.0-mvp-baseline`). The Vercel project `clinicos-production` has production branch `main` and
**auto-assign of the custom domain off**: a merge builds the new version, but `app.thecliniqai.com` keeps serving the
old build until you promote the new one, after the migration (§3). Migrations first, then the app.

## 2. Before a release

1. Staging has run the release: the merge commit on `feature/v2` is green in CI and `staging.yml` migrated it.
2. Every migration in the release follows expand → migrate → contract (`docs/runbooks/staging.md` §6). A contract
   migration (drop or rename) ships only in a release after the one that stopped using the object.
3. Open the PR `feature/v2` → `main`, check its file list, merge it.

## 3. Run the migration

1. GitHub → Actions → **Production** → Run workflow → branch **main**, task `migrate` (`first_run` only once, §4).
2. Job `plan` (Environment `production-readonly`, no reviewer) lists the pending migration files in its log and job
   summary. Read them. Exit 1 means history drift (an applied version without a file, or a file older than the newest
   applied one): stop and ask Claude.
3. Job `migrate` waits for your approval of Environment `production`. Approve only if the list is what you expect.
4. `migrate` checks the target (`scripts/staging/target-guard.mjs --env production`: the production ref, not staging's
   or demo's, from `main` only), prints the **fresh-backup hook warning** (§5), runs `supabase db push --dry-run`, then
   applies the migrations.
5. It then waits up to one hour for the release: in Vercel → `clinicos-production` → Deployments, open the build of the
   same commit and **Promote** it (or "Assign domain"). The job passes when `/api/health` reports that commit (or a
   descendant) and `/api/ready` answers `status: ready` with `checks.schema: current`.
6. If the wait times out, the migration is still applied; promote the build and confirm `/api/ready` by hand.
   On the first run (`first_run` ticked) the job skips the wait: the domain may still point at the old v1 project
   until `production-setup.md` §4 step 7.

## 4. The first run (empty project)

The read-only role does not exist on a new project, so the first run is different:

1. Run workflow with task `migrate` and **`first_run` ticked**. `plan` lists every file without connecting.
2. Approve `production`. `migrate` first checks the database is a new, empty project (no table in `public`, no
   applied migration) and refuses otherwise; then it applies every migration.
3. In the production SQL editor, run block 4 of `docs/runbooks/production-bootstrap.sql` (read-only role and its
   migration-history grant), set the role's password, and store `PRODUCTION_DB_URL_RO` (Session pooler, user
   `clinicos_drift_ro.<ref>`) in Environment `production-readonly`.
4. Every later run leaves `first_run` unticked.
5. If the first run fails midway (some migrations applied), a re-run with `first_run` is refused (the database is no
   longer empty). Do step 3 (read-only role, `PRODUCTION_DB_URL_RO`), then run `migrate` without `first_run`: `plan`
   lists the remaining files and `migrate` applies them.

## 5. Fresh-backup gate (not built yet)

FT-02 asks for a fresh dump before every production migration. The storage is decided (D6, 2026-12-21: Google Cloud
Storage asia-south1 in a separate GCP project; no AWS) but the backup job (C9) is not built yet, so `production.yml` runs a **warning hook** (`scripts/prod/backup-gate.mjs`, marker
`BACKUP-GATE-TODO`) instead of a gate: every non-first run shows "No fresh-backup gate" on the run page.
`scripts/prod/check-readiness.mjs` fails while the hook is in place, so production is not ready for real patients
until the backup job (plan item C9) replaces it with the real check (newest `ops.backup_runs` row `ok`, younger than
two hours).

## 6. Reference data

The medicine catalogue (CDCI) and the OPD diagnosis list are not migrations. After the first migration, run workflow
task `reference-data` (Environment `production`, approval). `scripts/reference-data.ts` builds the API URL from
`SUPABASE_PROJECT_REF_PRODUCTION`, refuses another environment's ref or a non-secret key, never reads `.env`, and is
idempotent (safe to re-run after a catalogue update).

## 7. Rollback

There are no down migrations. Roll the **app** back by promoting the previous production build in Vercel (allowed only
while the schema is compatible with it: never across a contract migration). Fix a bad migration forward with a new
migration through the normal path. Data restore follows the backup runbook once C9 exists.

## 8. What protects the production database

- Environment `production`: required reviewer (you), deployment branch `main` only. `production-readonly`: no reviewer,
  branch `main` only, read-only credential only (`_RO`).
- Every job starts with a case-sensitive `main` check and requires a manual dispatch; the policy check
  (`scripts/ci/workflow-policy.mjs`) refuses a production job from feature/v2, a staging or demo secret in a production
  job, a production secret anywhere else, a checkout of another ref, a PR trigger, a `write` token, a cache, or install
  scripts.
- The target guard refuses a URL of another project (by host or pooler user), a production ref equal to the staging or
  demo ref, loopback and IP targets, re-targeting query parameters, and any branch but `main` on a runner.
- The app refuses to build with `APP_ENV=production` from any branch but `main` (`lib/env.ts`, C2).
- This repository is public, so its Actions logs are public: no step prints a value; the guard masks the database
  password; the CLI gets it only as `PGPASSWORD`.

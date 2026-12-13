# Runbook: approval-gated production migrations

V2-15 plan 15-01 step 3, decision D-2 (P1-35b); roadmap §17.1 "Approval-gated migrations; migrations reproducible from
scratch in CI". The PO dispatches and approves; **agents never dispatch this workflow** and never hold the production
database URL. Workflow: `.github/workflows/production-migrate.yml`; step script: `scripts/prod/migrate.mjs`.

## 1. What the workflow does

```
workflow_dispatch (PO, from feature/v2)
  └─ job plan    [Environment production: approval 1]  guard → pending list (migration history + `db push --dry-run` agreeing)
  │                                                     → run summary + job output `pending`
       └─ job apply [Environment production: approval 2]  guard → recompute pending = approved list? → FT-02 dump (never skipped;
                                                          key + SHA-256 in the run summary) → `supabase db push --yes` → verify
```

- **Dispatch only.** No push, pull-request, schedule or workflow-run trigger: no job can run on a pull request or a push.
  `scripts/ci/workflow-policy.mjs` (CI `static`) fails any production workflow that gains another trigger
  (`production-dispatch-only`), a job outside the `production` Environment (`production-environment-gate`) or a
  production secret outside a single step's `env` (`production-secret-step-scope`).
- **Two approvals.** Each job waits in the `production` Environment (you are its required reviewer). Approve `plan` to let
  it read the pending list; read that list in the run summary; then approve `apply`. The approval that changes production
  is never blind.
- **Approving `plan` approves code.** The `plan` approval hands the production database secret to the code at the
  `feature/v2` commit the run was dispatched on (the run summary and the Actions page show its SHA). Approve only a commit
  whose CI is green and whose changes you have accepted; treat the approval as a code approval of that branch head.
- **What you approved is what is applied.** `plan` publishes the pending list as a job output; `apply` recomputes it from
  the migration history and refuses (nothing dumped, nothing applied) if it differs, for example because another release
  reached `feature/v2` or someone changed the database between the two approvals. Dispatch again in that case.
- **Pending is decided from database state.** The list comes from `supabase_migrations.schema_migrations` read through the
  restricted psql and compared with `supabase/migrations`; an applied version without a file, or a pending file older than
  the newest applied one, is refused as history drift. The CLI's dry run must agree, with its own listing header or its
  "Remote database is up to date." line; any other CLI output is an error, never "nothing pending".
- **Target guard.** `migrate.mjs` refuses unless it runs in GitHub Actions on `refs/heads/feature/v2`, and the URL is the
  project named by `SUPABASE_PROJECT_REF_PRODUCTION` (Supabase host or session pooler only, TLS required, no query
  parameter but `sslmode`, no IP or loopback), and that ref differs from `SUPABASE_PROJECT_REF_STAGING` (which must be set). The CLI gets the URL without its password (`PGPASSWORD` instead); the
  password is masked in the log.
- **Dump before apply, never skipped.** `apply` prints the database state (applied migrations, public tables, auth users,
  storage objects) and takes an on-demand FT-02 dump (database + Storage, age-encrypted to the two backup recipients) under
  `pre-migrate/` in the production backup bucket before anything changes, on every run, the first one on an empty project
  included (an empty dump). A failed dump stops the job and nothing is applied. On an empty project the dump cannot write
  its `ops.backup_runs` row (no ops schema yet); that one failure is accepted, and only then. A stale job runner after a
  recorded dump (`backup.deadman runner_stale`) lets the migration proceed with a warning; check `docs/runbooks/alerts.md`.
- **Digest authority.** The dump step writes the archive's object key and SHA-256 into the run summary ("Pre-migrate
  archive (digest authority)"). That run summary is the only authority for a pre-migrate archive's digest (the pre-migrate
  writer key could plant an object, but cannot write a workflow run summary).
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
4. Approve **apply**. Watch for "Pre-migrate archive (digest authority)" in the summary (object key and SHA-256: keep
   them with the release notes), then "After apply (verify): Nothing pending". A "refused: the pending migrations changed
   since plan was approved" line means nothing was dumped or applied: dispatch again and re-read the list.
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

It resets the local stack to the second-newest migration (or `REHEARSAL_RESET_TO=000001`: a nearly empty project with no
ops schema), then runs guard → dry run (its `pending` output becomes the approved list) → a dump with a tampered approved
list (must be refused) → dump (backup.sh `BACKUP_ENV=local`, throwaway age keys and bucket; digest in the summary) →
apply → verify, and prints a JSON report. The dry-run and apply steps use
`supabase migration list/up --local` (the local equivalents of `db push`, which agent sessions may not run); the guard,
the dump and the step order are the workflow's own code. Last recorded run:
`.planning/phases/15-production-readiness-uat-launch/lanes/15-C1-migrate-rehearsal.json`.

## 5. If something goes wrong

- **plan fails** (guard refused, cannot connect): nothing changed. Read the refusal line (it names the rule, never the
  password); fix the Environment secret or variable; dispatch again.
- **dump fails**: nothing was applied. Fix the backup configuration (`docs/ops/backup-restore.md`) and dispatch again.
  There is no switch to skip the dump.
- **apply fails part-way**: each migration file runs in its own transaction, so the database stops at the last good file;
  `supabase_migrations.schema_migrations` shows where. Do not edit the failed file if it was applied anywhere else; write
  a forward fix (a new migration) and run the workflow again. If data was damaged, restore from the `pre-migrate/` dump of
  this run (below), then forward-fix.
- **Restoring a pre-migrate archive.** Take the object key and SHA-256 from that run's summary ("Pre-migrate archive
  (digest authority)"), download the object (`docs/ops/backup-restore.md` §7 steps 1 and 2, key `pre-migrate/<name>.tar.age`)
  and restore ONLY with `ops/restore-drill/run.sh --dump <file> --identity <key file> --expect-sha256 <that SHA-256>` (it
  refuses before decrypting on a mismatch). **Never restore a pre-migrate archive whose digest is not in a
  production-migrate run summary**, and never take the digest from the bucket, `ops.backup_runs` or a file next to the
  archive. A newest object that does not match: list the versions, download the matching `--version-id`, and open a Sev 1
  incident (`docs/ops/backup-restore.md` §6).
- **verify fails** (still pending): run the workflow again; if it persists, stop and tell Claude (it reads the redacted
  run log only).
- **Rollback of the app**: Vercel instant rollback to the previous deployment; the schema stays (expand-only), so the
  previous release keeps working.

## Verify block (paste back after each run)

```
run id:                      <GitHub Actions run id>
pending (from the summary):  <file names>
pre-migrate archive:         <object key>  sha256 <64 hex>   (from "Pre-migrate archive (digest authority)")
after apply:                 Nothing pending
/api/ready checks.schema:    current
```

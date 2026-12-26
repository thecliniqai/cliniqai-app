# Runbook: backup and restore (FT-02)

V2-04 plan 04-05a (review fixes 04-07c); rulings R-3, R-4, R-10, R-11, R-29, R-31, R-41, R-48. PO decision
2026-11-13: staging backups go to **Cloudflare R2** through GitHub Actions (synthetic staging data only, §1-§11).
**Production** (environments plan C9; PO decision D6 2026-12-21): **Google Cloud Storage `asia-south1`** in a separate
GCP project, written by a Cloud Run job inside Google Cloud, never by a GitHub runner; no AWS (§12). The old AWS design
([`docs/ops/backup-aws-golive.md`](../ops/backup-aws-golive.md)) is superseded.

## 1. What runs

| Piece | Where | What it does |
|---|---|---|
| `.github/workflows/backup.yml` ("Staging backup") | GitHub Actions, Environment `staging-backup` (no reviewer, R-48), `main` or `feature/v2` only | 02:00 and 14:00 IST: `ops/backup/backup.sh` with `BACKUP_ENV=staging`, then a names-and-sizes listing of `staging/` as the `backup-evidence` artifact |
| `ops/backup/backup.sh` | the workflow; locally with `BACKUP_ENV=local` | validates config (exit 2 on anything unsafe, naming the variable only) → `supabase db dump` (roles, schema, data with `cron.job`, `cron.job_run_details`, `net.*` queues and vector tables excluded, migration history) + `storage_policies.sql` (the CLI's schema dump skips the `storage` schema) → `aws s3 sync` of every Storage bucket → `manifest.json` (row counts from the dump, per-object size and SHA-256) → `tar` → `age` to every recipient → header check → upload `staging/<UTC yyyy-mm-ddTHHMMSSZ>.tar.age` → the archive's **SHA-256** in the job summary and the `backup-evidence` artifact (`archive-digest.json`, 04-07c) → `ops.backup_runs` row (counts and the digest) → dead-man check |
| `.github/workflows/backup-alert.yml` | GitHub Actions on `workflow_run` of "Staging backup" | any non-success run of this repository's `.github/workflows/backup.yml` on `main` or `feature/v2` from a schedule or a dispatch (04-07c: matched by path, repository and event, not by the copyable name; re-checked case-sensitively in the step) → opens or comments on the bot's **"Staging backup failing"** issue (GitHub emails watchers) |
| `ops.backup_runs` (migrations 000032, 000042) | staging and local DB | one row per run: `ok` with key/size/duration/counts and `archive_sha256` (000042), or `failed` with a machine code (`dump_failed`, `storage_failed`, `encrypt_failed`, `upload_failed`, …); read by 04-04's `backup_stale` alert and 04-06's report |
| `ops/restore-drill/run.sh` | the PO's machine (staging archive), nightly CI and locally (`--self-test`, synthetic) | archive SHA-256 = the digest the green GitHub `backup.yml` run recorded (`--expect-sha256`, else refused before decrypting) → decrypt → `sql-guard.ts` (no psql meta-command in any SQL file; writes the restore copies) → second local stack `clinicos-drill` (ports 553xx) → restore with psql in restricted mode (`ops/bin/psql-restricted.sh`: every meta-command refused, 04-07d) → verify → evidence JSON (counts, verdicts, RPO, RTO) → stack stopped with `--no-backup`, plaintext deleted |
| `nightly.yml` job `backup-roundtrip` | GitHub runner, local synthetic data | `run.sh --self-test`: backup → encrypt → local Storage S3 stand-in → restore into the drill stack → checks |

Pinned tools (`ops/bin/pins.env`, PO confirms in 04-P15): age v1.3.2 (SHA-256 per platform, `ops/bin/install-age.sh`),
`postgres:17.11` image (psql 17; host psql is 14), `amazon/aws-cli:2.39.3` image (every S3 call), Supabase CLI = the
repo pin. Encryption: age to two recipients (primary in the PO's password manager, break-glass sealed offline, R-3);
R2 additionally encrypts at rest. Names carry no tenant or patient data.

## 2. PO setup (once; values never in git, never in chat)

1. **age keys (04-P3).** Install age v1.3.2; `age-keygen -o clinicos-staging-primary.agekey` and
   `age-keygen -o clinicos-staging-breakglass.agekey`; store the primary in the password manager, the break-glass file
   sealed offline; delete the local files. Only the two public `age1…` lines go anywhere else.
2. **R2 bucket.** Cloudflare → R2 → Create bucket `clinicos-staging-backups` (location hint Asia-Pacific). Bucket →
   Settings → Object lifecycle rules → add: delete objects **30 days** after upload (whole bucket). Leave public access
   off (no r2.dev URL, no custom domain).
3. **R2 token.** R2 → Manage API tokens → Create: name `clinicos-staging-backup`, permission **Object Read & Write**,
   **only** bucket `clinicos-staging-backups`, no IP filter needed. Copy the access key id, the secret and the S3
   endpoint `https://<account-id>.r2.cloudflarestorage.com`.
4. **Supabase Storage S3 access (staging).** Supabase staging → Storage → S3 Connection: enable, create an access key;
   note the region shown.
5. **GitHub Environment `staging-backup`** (ruling R-48; repo → Settings → Environments → New environment): **no**
   required reviewer, deployment branches **`main`** (and `feature/v2` until `staging.md` §14 is done). Secrets: `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`
   (= `clinicos-staging-backups`), `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_AGE_RECIPIENTS`
   (the two `age1…` lines, space separated), `STAGING_STORAGE_S3_KEY_ID`, `STAGING_STORAGE_S3_SECRET`,
   `STAGING_BACKUP_DB_URL` (same value as `STAGING_DB_URL`: the session pooler URL for `postgres.<ref>`; a read-only
   role cannot run `supabase db dump`, which issues `SET ROLE postgres`, nor write the `ops.backup_runs` row).
   Variables: `STAGING_STORAGE_S3_REGION`, `SUPABASE_PROJECT_REF_STAGING` (Environment variables are per Environment).
   See `environment.txt.example` §E. `workflow-policy.mjs` refuses `staging-backup` in any workflow but `backup.yml`,
   in any spelling (Environment names are case-insensitive), and refuses a computed Environment name, a computed
   `secrets[…]` index and a `workflow_run`/PR trigger next to any Environment (04-07c, M-POLICY). Every staging job
   starts with a case-sensitive ref check (`main` or `feature/v2`) (GitHub's `==` ignores case).
6. **Why no reviewer (R-48).** Scheduled backups must not wait for a human. The job reads synthetic staging data and
   writes age-encrypted objects; migrations and seeds stay behind the reviewed `staging` Environment.
7. **Ops inbox (04-P7).** Watch the repository (or at least Issues) with the ops inbox account so the
   "Staging backup failing" issue reaches email.

Verify (Claude, read-only, after the merge): `gh run list --workflow backup.yml --limit 4 --json conclusion,createdAt,url`;
`gh run download <id> -n backup-evidence`; `npx tsx ops/backup/evidence.ts --check backup-evidence.json --require
keys_ok,retention_ok,twice_daily_ok` (two full IST days after the first scheduled runs).

## 3. Schedule and on-demand backups

Cron `30 20 * * *` and `30 8 * * *` UTC = 02:00 and 14:00 IST. Schedules run only from the default branch and
follow it from `feature/v2` to `main` (RL-3). **On demand** (before a staging migration with data risk or a
purge batch): Actions → Staging backup → Run workflow (the default branch, `force_fail` off).

## 4. Failed-run drill (04-P11)

After two days of scheduled runs: Actions → Staging backup → Run workflow with **`force_fail` = true**. The run is named
"Staging backup (forced failure drill)", exits 64 before any connection, and backup-alert.yml opens/comments on the
"Staging backup failing" issue. Then Claude verifies with
`gh run list --workflow backup.yml --json databaseId,conclusion,createdAt,displayTitle > runs.json`,
`gh run list --workflow backup-alert.yml --json databaseId,conclusion,createdAt,displayTitle > alerts.json`,
the latest listing artifact, and `npx tsx ops/backup/evidence.ts --listing <listing> --runs runs.json --alert-runs
alerts.json --out e.json && npx tsx ops/backup/evidence.ts --check e.json` (all four verdicts true). Close the issue
after the drill.

## 5. Alerts

| Signal | Path |
|---|---|
| a run fails (any step, exit 64 drill, exit 3 stale job runner), times out or is cancelled | backup-alert.yml → "Staging backup failing" issue (email to watchers); GitHub also emails the workflow's last editor about failed scheduled runs |
| no successful backup for 13 h (schedule not firing, every run failing) | 04-04 `backup_stale` rule on `ops.backup_runs` → `alert.notify` email to `OPS_ALERT_EMAIL` |
| the job runner is configured but has no ok pass in 15 min | `ops.backup_runner_stale()` → backup exits 3 after uploading → failed run → issue (R-41: independent of the app) |

## 6. When the alert fires

1. Open the run from the issue; read the `backup.*` lines (`backup.failed error_code=<step>_failed`). Logs never hold
   a URL, key or password.
2. `config` refusals (exit 2): fix the named secret or variable. `connect`/`dump_failed`: check the session pooler URL
   (`STAGING_DB_URL`) and that staging is not paused. `storage_failed`: Storage S3 key revoked or region wrong.
   `upload_failed`: R2 token expired or scoped to another bucket. `privileges_failed`: the dump worked, but the listing of the
   database's privileges (`ops/restore-drill/privileges.sql`) did not: a psql error or a file missing from the image. Exit 3: the job runner is down (see
   `docs/runbooks/jobs.md`), the backup itself was uploaded.
3. Re-run (Run workflow). Close the issue when a run is green. Two consecutive failed runs or a failed drill is an
   early-upgrade trigger (roadmap §9.1 item 3, R-4): tell the PO.

## 7. Monthly restore drill (04-P13 first, then monthly)

On the PO's machine (Docker running, repo at `main`, or `feature/v2` until `staging.md` §14 is done, never inside an agent session, R-29):

1. Download the newest `staging/*.tar.age` from R2 (dashboard → bucket → object → Download) to a folder **outside**
   the repository; export the primary key from the password manager to a file outside the repository.
2. Take its digest **only** from GitHub (04-07c M-BACKUPAUTH, 04-07d N-2): open the green "Staging backup" run whose
   job summary names that object key (Actions → Staging backup → the run → Summary, table "Backup archive"), or
   `gh run download <id> -n backup-evidence` and read `archive-digest.json`. Check the run is
   `.github/workflows/backup.yml` on `main` or `feature/v2` and green. Never take it from the bucket (age gives confidentiality
   only, and the R2 token can replace an object) and never from `ops.backup_runs.archive_sha256` (the `staging-backup`
   Environment's `postgres` URL can write that table, so whoever can plant an archive could plant its digest there; the
   row is a record, not an authority).
3. `ops/restore-drill/run.sh --dump <archive> --identity <primary key> --expect-sha256 <digest> --evidence
   .planning/phases/04-jobs-reliability/evidence/restore-drill-staging.json` (refused before decrypting if the archive
   is not the recorded one; refused before restoring if `manifest.json` fails `manifest-guard.ts` (counts must be
   integers, table keys `schema.table` identifiers, digests hex: the drill uses only the validated copy) or any SQL
   file holds a psql meta-command; every psql session of the drill (restore, counts, checks) runs in restricted mode
   with `standard_conforming_strings` forced on, so a meta-command the guards missed is refused by psql; 04-07e, N-2b)
4. `ops/restore-drill/run.sh --dump <archive> --identity <break-glass key> --expect-sha256 <digest> --decrypt-only`
5. Delete the archive and key files. Claude verifies with `npx tsx ops/restore-drill/check-evidence.ts <evidence>`
   (all checks green, RPO ≤ 12 h, RTO ≤ 4 h, counts only) and records it in VERIFICATION_LOG.

The drill also compares every privilege, owner, RLS flag, policy and default privilege of the restored database with the
source's at the dump (`privileges.txt` in the archive, written by `ops/restore-drill/privileges.sql`) and fails on, and
prints, any difference. An archive without that file (staging before 2026-12-25, production until the image is rebuilt,
§12.10) is still restored and checked, but the drill ends as failed with `privileges_equal: false`.

What the drill checks (`supabase/tests/restore_drill_checks.sql`, pgTAP in `BEGIN … ROLLBACK`; V2-05 swaps in its
generated matrix, R-11): RLS on every public table; policy (public + storage), function (public, private, ops) and
`auth.users` counts equal the manifest; `cron.job` and `net.http_request_queue` empty; `ops.ensure_schedules()` then
re-creates exactly the migrations' schedules with both runner kicks inactive (§8 step 4; rolled back, so the drill stack never
schedules anything; 04-07c, M-RESTORE); a tenant-isolation probe (a restored member sees no row of a synthetic second
clinic in any table with `tenant_id`). Before any of that, the archive digest and the SQL guard (evidence checks
`archive_digest`, `sql_guard`; the self-test also proves a tampered copy is refused, `tampered_archive_refused`). Plus `compare-manifest.ts`
(every table's row count; every object's size and SHA-256 against the archive; every restored `storage.objects` row
has its file) and a refusal by an unrelated age key.

The drill stack runs db, auth, storage and realtime only (realtime creates `supabase_realtime_admin`, which role dumps
grant to). Parameter grants to Supabase-managed roles in `roles.sql` are skipped on restore (platform state; only a
superuser may grant them). **Version skew (K-6):** if a COPY into `auth`/`storage` fails on a hosted dump, align the
drill stack's service versions with staging's by writing them to `ops/restore-drill/supabase/.temp/*-version`
(git-ignored) and re-run.

## 8. Real restore into a new Supabase project

1. Create the project (same region); note its session pooler URL and enable Storage S3 access.
2. Authenticate the archive before anything reads it (04-07c M-BACKUPAUTH, 04-07d N-2): `shasum -a 256 <archive>` must
   equal the digest of the green GitHub `backup.yml` run, taken exactly as in §7 step 2 (its job summary or
   `archive-digest.json`; **never** from the bucket or from `ops.backup_runs`); stop on any difference. Decrypt outside
   the repository. The commands below use two absolute paths: `REPO` (this repository) and `ARCHIVE` (the directory with
   the decrypted files). Guard the files first; it must print PASS (no psql meta-command such as `\!` or `\copy`, no change
   of `standard_conforming_strings` / `client_encoding`) and writes the restore copies to `$ARCHIVE/restore/` (pg_dump's
   own `\restrict` lines as comments):

   ```bash
   cd "$REPO" && npx tsx ops/restore-drill/manifest-guard.ts --in "$ARCHIVE/manifest.json" --out "$ARCHIVE/manifest.validated.json"
   npx tsx ops/restore-drill/sql-guard.ts --emit-dir "$ARCHIVE/restore" "$ARCHIVE"/{roles,schema,storage_policies,data,history_schema,history_data}.sql
   cp ops/restore-drill/before_schema.sql ops/restore-drill/privileges.sql supabase/tests/database/authz_matrix.test.sql "$ARCHIVE/restore/"
   ```

   Restore **those copies**, from inside `restore/` (psql sees only that directory), with `PSQL_DB_URL` exported and psql
   in restricted mode (`psql-restricted.sh` first runs `\restrict` with a fresh random key, so psql refuses every
   meta-command), in Supabase's documented order in one transaction, without `psqlrc` (`-X`). Remove the managed-role
   parameter grants from `roles.sql` first, as `run.sh` does (`GRANT SET ON PARAMETER … TO "postgres"` and the like):

   ```bash
   cd "$ARCHIVE/restore"
   "$REPO/ops/bin/psql-restricted.sh" -X --single-transaction -v ON_ERROR_STOP=1 -f roles.sql -f before_schema.sql -f schema.sql \
     -f storage_policies.sql -c 'SET session_replication_role = replica' -f data.sql
   "$REPO/ops/bin/psql-restricted.sh" -X --single-transaction -v ON_ERROR_STOP=1 -f history_schema.sql -f history_data.sql
   ```

   **Never leave out `before_schema.sql`**: a new project gives `anon`, `authenticated` and `service_role` every privilege
   on each table, sequence and function the restore creates, the dump does not take that back, and only RLS would be left.
   It refuses to run on a database whose `public` schema already holds a table: restore into a new, empty project only.
   Never feed the archive's SQL to a plain `psql`, and run any later check against the restored database through
   `psql-restricted.sh` too (it forces `standard_conforming_strings` on and client encoding UTF8 whatever a restored
   role or database setting says; 04-07e, N-2b). Values from the archive's `manifest.json` go in only as `-v` variables
   used quoted (`:'name'`), from the validated copy.

   Then prove the privileges, before the app is pointed at the project (still in `$ARCHIVE/restore`):

   ```bash
   "$REPO/ops/bin/psql-restricted.sh" -X -v ON_ERROR_STOP=1 -At -f privileges.sql -o restored_privileges.txt
   node "$REPO/ops/restore-drill/compare-privileges.mjs" --source ../privileges.txt --restored restored_privileges.txt
   "$REPO/ops/bin/psql-restricted.sh" -X -v ON_ERROR_STOP=1 -At -c begin -c "create extension if not exists pgtap with schema extensions" \
     -c "set local search_path = extensions, public" -f authz_matrix.test.sql > authz.tap; echo "exit $?"; grep -c '^not ok' authz.tap
   ```

   The comparison must print PASS; it lists every difference (`-` lost, `+` gained) in grants, owners, default privileges,
   RLS, policies and roles (what it does not cover is in the header of `privileges.sql`). Stop on any. A WARNING about
   `platform-default` lines is Supabase's own and does not stop the restore. **PASS means "the same as the source", not
   "correct"**: a wrong grant on the source is restored faithfully. The authorisation matrix (the second check; use the file
   of the release that made the backup) tests the rules themselves, inside a transaction it rolls back: it must end with
   `exit 0` and `0` lines of `not ok`.

   **An archive without `privileges.txt`** (staging before 2026-12-25; production until the backup image is rebuilt, §12.10):
   make the source listing from a local stack at the release that took the backup, and compare with that. `npm ci` runs
   package install scripts, so start the stack in a **new terminal** that has neither `PSQL_DB_URL` nor `ARCHIVE` set, in
   a folder outside the decrypted archive:

   ```bash
   # New terminal: no PSQL_DB_URL, no ARCHIVE.
   REPO=<path of the repository>; RELEASE="$(mktemp -d)/release"
   git -C "$REPO" worktree add "$RELEASE" <commit of the release>
   cd "$RELEASE" && npm ci && npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor && npx supabase db reset --local
   ```

   ```bash
   # Back in the restore terminal.
   cd "$ARCHIVE/restore"
   PSQL_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres "$REPO/ops/bin/psql-restricted.sh" -X -v ON_ERROR_STOP=1 -At -f privileges.sql -o release_privileges.txt
   node "$REPO/ops/restore-drill/compare-privileges.mjs" --source release_privileges.txt --restored restored_privileges.txt
   ```

   (`db reset` empties the machine's local stack.) It cannot print PASS. Expect exactly these differences, and stop on any
   other: `+ role clinicos_drift_ro …` and `+ grant … to clinicos_drift_ro` (the read-only role is made by hand on a hosted
   project, `staging.md` §3, and is not in the migrations), and `- policy realtime.messages.today_signals_select …`, which
   those archives lack: re-create that policy from the newest migration that defines it (without it there are no live
   updates) and compare again. The drill does the same check for such an archive by itself: it restores and checks
   everything else, records `privileges_equal: false` with `archive has no privileges.txt`, and ends as failed.

   A new project whose `public` schema already holds a function or type (for example from a dashboard option) passes the
   guard but shows it as `+` in the comparison: remove it before restoring, or accept that named line after a review.
3. Objects: `aws s3 sync storage/<bucket> s3://<bucket> --endpoint-url https://<new-ref>.storage.supabase.co/storage/v1/s3`
   per bucket (buckets already exist from `storage.buckets` in `data.sql`).
4. Re-create the schedules (04-07c, M-RESTORE): `cron.job` is not in the dump and the restored migration history
   means no migration re-runs its `cron.schedule` call, so the project would otherwise send nothing and alert on
   nothing. SQL editor: `select ops.ensure_schedules();` re-creates the schedules (`jobs-kick`, `jobs-reap`,
   `cron-history-cleanup`, `delivery-reap`, `ops-evaluate-alerts`, `ops-heartbeat`, `ops-quota-snapshot`,
   `ops-quota-weekly-summary`, `ops-cleanup`, `reminder-scan` (000162), and the later ones: the audit, retention, storage,
   billing and tenant-lifecycle schedules and `jobs-kick-long` (000211)) with **both runner kicks (`jobs-kick`,
   `jobs-kick-long`) inactive**; it is idempotent and reports what it created. Check:
   `select jobname, active from cron.job order by 1;` (one row per name in its `expected` list).
5. Re-create Vault secrets (Vault is not in dumps): `jobs_runner_url`, `jobs_runner_secret` (the environment's own
   value, never another environment's: `docs/runbooks/jobs.md` §2), `ops_error_ingest_key_sha256`
   (`environment.txt.example` §C). Review pending `ops.jobs` older than the dump (no duplicate patient messages;
   `select ops.supersede_periodic_backlog();` cancels the stale periodic billing/lifecycle slots, keeping the newest per
   kind, 000211), then `select ops.ensure_schedules(true);` activates both runner kicks.
6. Point the app at the new project (Vercel env), run `staging.yml` migrate if newer migrations exist, check
   `/api/ready`.

## 9. Key rotation

New pair → add its `age1…` line to `BACKUP_AGE_RECIPIENTS` next to the old ones → after 30 days (every retained
archive is readable by the new key) remove the old line and destroy the old key. Losing one key never loses backups:
every archive is encrypted to both (R-3). Rotate the R2 token yearly or on suspicion (update the two secrets).

## 10. Targets and limits

RPO ≤ 12 h (twice-daily), RTO ≤ 4 h (drill measures it), retention 30 days (R2 lifecycle; `retention_ok` in the
evidence).

**Accepted risks (R-48; owner V2-15 / go-live; staging holds synthetic data only):** R2 has no object versioning; the
R2 token (Object Read & Write) can delete or overwrite backups (no bucket lock yet: evaluated with the production
backup target, 04-07 triage); R2 has no India region. An overwritten or planted archive is **detected**, not prevented:
a restore refuses any archive whose SHA-256 differs from the digest the green GitHub backup run recorded (04-07c,
M-BACKUPAUTH; `ops.backup_runs` holds a copy for the record, never the authority: 04-07d, N-2), and runs the archive's
SQL only through the guard and psql in restricted mode. The reviewer-free `staging-backup` Environment holds a `postgres` database URL
for staging, limited to `main` or `feature/v2` and to `backup.yml` by the workflow policy, which since 04-07c also refuses the
review's bypasses (computed or differently spelled Environment names, computed secret names, `workflow_run` next to an
Environment) and requires a case-sensitive ref check in every staging job. Production backups do not share these risks: they use the Google Cloud design of §12 (create-only
writer, 30-day retention policy, India region, no GitHub runner).

## 11. Local commands (agents may run)

- `ops/bin/install-age.sh` · `ops/restore-drill/run.sh --self-test [--evidence <file>]` (primary stack running; seeds
  synthetic data; uses the drill stack on 553xx and stops it) · `npx vitest run tests/ops`.
- `npx tsx ops/restore-drill/sql-guard.ts [--emit-dir <dir>] <file.sql> …` (reads files; with `--emit-dir`, writes the
  restore copies there).
- Never: `ops/backup/backup.sh` with `BACKUP_ENV` other than `local`; dispatching `backup.yml`; any R2/AWS/Google
  Cloud call with real credentials; `ops/backup/production/setup.sh` (the PO runs it in Cloud Shell).
- Safe: `npx vitest run tests/ops/backup-gcs.spec.ts tests/ci/backup-gate.spec.ts` (fake gcloud, loopback only) and
  `ops/backup/production/local-proof.sh` (builds the production image and runs its native path against the local stack
  only; checks the archive and that roles.sql and schema.sql equal the Docker path's byte for byte; cleans up).

## 12. Production on Google Cloud (C9; PO decision D6, 2026-12-21)

Production holds real patient data, and this repository and its Actions logs are public, so production backups never
run on a GitHub-hosted runner. They run inside a separate Google Cloud project used only for backups, in Mumbai.

### 12.1 What runs

| Piece | Where | What it does |
|---|---|---|
| Cloud Run job `clinicos-backup` | backup project, `asia-south1` | image from `ops/backup/production/Dockerfile` (pg_dump/psql 17, AWS CLI for the Storage source, age, Supabase CLI, node; every tool pinned as in `ops/bin/pins.env`); entrypoint `ops/backup/production/entrypoint.sh`: target guard (`--env production`; password only as `PGPASSWORD`) → `ops/backup/backup.sh` with `BACKUP_ENV=production`, `BACKUP_TARGET=gcs`, `OPS_NATIVE_TOOLS=1`. Same archive as staging (roles, schema, data, migration history, storage policies, every Storage bucket, manifest), byte-for-byte the same dump the Docker path writes (the CLI's own pg_dump script, run by the image's pg_dump 17) |
| Cloud Scheduler `clinicos-backup-twice-daily` | backup project | 02:00 and 14:00 Asia/Kolkata → the job's `:run` endpoint, as `clinicos-backup-scheduler` (`roles/run.jobsExecutor` on this job only: no overrides; whoever may run the job **with overrides** can read its secrets, so that stays with the project owner) |
| Bucket `<project>-prod-backups` | `asia-south1`, uniform access, public access prevention | `production/<UTC yyyy-mm-ddTHHMMSSZ>.tar.age`; **30-day retention policy** (no archive can be deleted or replaced for 30 days, by anyone), lifecycle delete at 31 days; Google encrypts at rest, the archive is age-encrypted before it leaves the job |
| Service account `clinicos-backup-job` | backup project | `roles/storage.objectCreator` on the bucket (create only: no read, list, delete or overwrite) and `secretAccessor` on its three secrets; no project-wide role; no key file (the job takes its token from the metadata server) |
| Secret Manager (stored in `asia-south1` only) | backup project | `clinicos-prod-backup-db-url` (owner **Session pooler** URL, port 5432, IPv4), `clinicos-prod-storage-s3-key-id`, `clinicos-prod-storage-s3-secret` (production Storage S3 key). The two `age1…` **public** keys are a plain job variable; the private keys never reach Google Cloud |
| `ops/backup/gcs-upload.mjs` | in the job | create-only upload (`ifGenerationMatch=0`), then GCS's MD5 and size must equal the local file |
| `ops.backup_runs` | production database | one counts-only row per run (status, key, size, duration, digest, counts; no row data, no object names) |
| `ops.backup_freshness(text)` (migration 000214) | production database | newest run's status and age, executable by `clinicos_drift_ro` only (bootstrap SQL block 4); read by the advisory check of `production.yml`'s `plan` job (the enforcing gate in `migrate` reads `ops.backup_runs` with the owner URL) |

Setup is code: `ops/backup/production/setup.sh <step>` (the PO runs it in Cloud Shell; the steps and their order are
in the script header). Claude never holds Google Cloud credentials and never runs it.

### 12.2 Before a production migration (FT-02)

`production.yml` refuses to migrate unless the newest production backup is `ok` and started less than **2 hours** ago
(`scripts/prod/backup-gate.mjs`; the `plan` job shows the same verdict as a warning before you approve). A scheduled
run within 2 hours passes. Otherwise, in Cloud Shell of the backup project, run one line and wait for "completed":

```
gcloud run jobs execute clinicos-backup --region asia-south1 --wait
```

(or `PROJECT_ID=<backup project> ops/backup/production/setup.sh run`), then start or re-run the workflow.

### 12.3 Alerts (all to the ops inbox)

| Signal | Path |
|---|---|
| a run fails (any step; exit 3 stale job runner; the FORCE_FAIL drill), times out | Cloud Monitoring policy "clinicOS production backup: a run failed" (`ops/backup/production/monitoring/execution-failed.json`) → e-mail |
| no successful run for 14 h (scheduler paused or failing, every run failing) | Cloud Monitoring policy "… no successful run in 14 hours" (`no-success.json`, metric absence) → e-mail |
| no `ok` row for 13 h, or the newest row failed | the app's own `backup_stale` rule on `ops.backup_runs` → `alert.notify` → `OPS_ALERT_EMAIL` (independent of Google Cloud) |

Failed-run drill: `ops/backup/production/setup.sh drill-fail` (one execution with `FORCE_FAIL=1`: exits 64 before
any connection) → the "a run failed" e-mail must arrive. When an alert fires: Cloud Run → Jobs → `clinicos-backup` →
the execution → Logs; read the `backup.*` lines (no URL, key or password is ever logged). `dump_failed`/`connect`:
the Session pooler URL secret or a paused project; `storage_failed`: the Storage S3 key; `upload_failed`: the job's
bucket grant; exit 2: a missing variable or secret, named in the log. Fix, then `setup.sh run`.

### 12.4 Where the digest comes from (the authority)

Restore only an archive whose SHA-256 equals the digest the backup job itself logged, in the **same execution** as its
`backup.uploaded` line. Cloud Run writes the log from the job's output; the job's account holds no logging role, and it
cannot replace or delete an archive (create-only role, `ifGenerationMatch=0`, 30-day retention policy), so a planted
archive cannot appear in the bucket at all. Lines that do not start with `<ISO time> backup.` are tool output (psql
notices, pg_dump warnings) and are never a digest. Never take the digest from `ops.backup_runs` (the database's owner
URL can write that table). The default log bucket keeps 30 days; for the oldest archive (day 31) the digest may be gone:
use a newer archive. Read it with:

```
gcloud logging read 'resource.type="cloud_run_job" AND resource.labels.job_name="clinicos-backup" AND (textPayload:"backup.encrypted" OR textPayload:"backup.uploaded")' \
  --freshness 31d --format 'value(timestamp,labels."run.googleapis.com/execution_name",textPayload)'
```

Pick the execution whose `backup.uploaded key=production/<name>` line names the archive; its `backup.encrypted …
sha256=<64 hex>` line is the digest.

### 12.5 G6 restore drill (practice restore into a throwaway local Postgres)

Run before any UAT clinic signs up, on the archive taken right after the production bootstrap (platform admin, plans,
reference data, one synthetic smoke clinic: no real person). Details and the record: `docs/runbooks/restore-drill.md`.

1. Your machine: Docker running, full-disk encryption on, the repository at `main`, `npm run stack:recycle` (the drill
   starts a second local Supabase stack, `clinicos-drill` on ports 553xx, and removes it afterwards).
2. Download the archive to a folder **outside** the repository (your Google account; the job's account cannot read):
   `gcloud storage cp gs://<bucket>/production/<name>.tar.age ~/clinicos-drill/`
3. Take its digest from the job's log (§12.4). Export the **primary** age key from the password manager to a file
   outside the repository (mode 600).
4. `ops/restore-drill/run.sh --dump ~/clinicos-drill/<name>.tar.age --identity <primary key file> --expect-sha256
   <digest> --evidence .planning/phases/15-production-readiness-uat-launch/evidence/restore-drill-production.json`
   (refused before decrypting if the digest differs; SQL guard and restricted psql as in §7; restores into the drill
   stack, verifies counts, RLS, policies and schedules, writes counts/verdicts/RPO/RTO only, stops the drill stack).
5. Prove the break-glass key: the same command with `--identity <break-glass key file> --decrypt-only`.
6. Delete the archive and both key files. Claude checks the evidence with
   `npx tsx ops/restore-drill/check-evidence.ts <evidence>` (RPO ≤ 12 h, RTO ≤ 4 h).

### 12.6 Monthly drills once real patient data exists

No production archive with real patient data goes to a laptop (R-42). Run the §12.5 steps on a throwaway Compute
Engine VM in the **backup project**, `asia-south1`, no external IP (connect with `gcloud compute ssh --tunnel-through-iap`),
Google-encrypted boot disk deleted with the VM, an e2-standard-4 with Docker and the repository at the release tag.
Put the age key only in `/dev/shm`. Copy out only the evidence JSON, then delete the VM
(`gcloud compute instances delete <name> --zone asia-south1-a`) and check it is gone. This replaces
`docs/runbooks/restore-drill-aws.md`.

### 12.7 Real restore

As §8 (new Supabase project in Mumbai, digest check per §12.4, SQL guard, restricted psql, objects, schedules, Vault
secrets), with the archive downloaded from the production bucket.

### 12.8 Keys, rotation, retention

Two **new** production key pairs (never staging's, R-3): primary in the password manager, break-glass sealed offline;
only their `age1…` public lines go into the job (`BACKUP_AGE_RECIPIENTS`, `setup.sh deploy`). Rotation: add the new
public key next to the old ones, redeploy, wait 31 days, then remove the old key. Rotate the database password and the
Storage S3 key on suspicion: `setup.sh secrets` (hidden prompts; Enter keeps a value), no redeploy needed (`:latest`).
Retention: 30 days (policy) + delete at 31 (lifecycle). `setup.sh lock-retention` makes the 30-day policy permanent
(irreversible; after the first drill passed). Targets: RPO ≤ 12 h, RTO ≤ 4 h.

### 12.9 Limits and accepted risks

- pg_dump in the image is 17.11: when Supabase moves production to a newer major version, the dump fails (alert) until
  the image's `POSTGRES_IMAGE` pin is raised (`ops/bin/pins.env` and the Dockerfile together; `tests/ops/backup-gcs.spec.ts`).
- The Cloud Run file system is memory: the job has 4 GiB. Raise `--memory` in `setup.sh deploy` when the database plus
  Storage approaches 1.5 GB (the free plan's limits are 0.5 GB + 1 GB).
- The job's database URL is the owner role (pg_dump needs `SET ROLE postgres`, and the run writes `ops.backup_runs`);
  it lives only in Secret Manager in the backup project, readable by the job's account and the project owner.

### 12.10 A new version of the backup image

The image holds its own copy of `backup.sh` and `privileges.sql`, so a change to either reaches production backups only
with a new image, and `setup.sh build` accepts only a clean checkout of a commit on `origin/main`. The order is:

1. release to `main` (the change is merged there);
2. in Cloud Shell, at that commit: `ops/backup/production/setup.sh build`;
3. `ops/backup/production/setup.sh deploy`;
4. `ops/backup/production/setup.sh run`, and wait for `backup.done`;
5. then the restore drill (§12.5) on that archive. A drill on an older one ends as failed for lack of `privileges.txt`.

# 15-C3 lane notes: production backups + restore drill (15-04, 13C-P3, CTO-1)

Branch `v2/phase-15-c3-backups` (worktree `/home/sid/clinicOS-wt-pr3-c3`, lane offset 800, project `clinicospr3c3`).
Phase 1: no local stack. **Phase 2 (2026-12-13): source = lane stack offset 800, target = offset 500 (`clinicospr3c3t`,
then `clinicos-restore` for the spec); both stopped at the end (target with `--no-backup`).** Results in "Phase 2
results". Nothing touched a hosted system, AWS or a secret.

## What was done (phase 1)

| File | What |
|---|---|
| `ops/backup/production/stack.mjs` | CloudFormation template as code: `MumbaiOnly` rule (ap-south-1 only); bucket with versioning, Object Lock (default COMPLIANCE, `RetentionDays` 30), SSE-S3, Block Public Access, BucketOwnerEnforced, lifecycle (30 d current, +1 d noncurrent, delete markers, aborted uploads), TLS-only policy and a Deny of every S3 action but PutObject for the writer; write-only CodeBuild role (`s3:PutObject` on `production/*`, SSM path, own log group, `cloudwatch:PutMetricData` in `clinicOS/Backup` only); one CodeBuild project (concurrency 1); Scheduler `cron(0 2,14 * * ? *)` Asia/Kolkata + request poll `rate(1 hour)` (trigger override), both universal `codebuild:startBuild` targets; failure EventBridge rule + "no archive in 18 h" alarm on `clinicOS/Backup ArchivesUploaded` to SNS email; MFA-only restore reader role. Scripts embedded gzip+base64 with SHA-256 checked by `sha256sum -c` in the build. No account id/ARN/bucket/key anywhere (pseudo parameters only) |
| `ops/backup/production/render.mjs` | `--out <file>` / `--check` (refuses > 51,200 bytes) / `--check-recipients` (stdin only) |
| `ops/backup/production/run-backup.sh` | CodeBuild entry around `ops/backup/backup.sh`: refuses non-production, bad trigger, static S3 keys; lists pending `ops.backup_requests` before the dump; request poll with nothing pending exits 0 (no dump); task-role credentials via `aws configure export-credentials` (never printed); after an uploaded archive (exit 0/3 and a well-formed key) publishes the metric and reports each request ok via `public.backup_request_report_system`; a failed backup reports nothing (requests stay pending) |
| `ops/backup/production/requests-pending.sql`, `requests-report.sql` | fixed SQL, run through `ops/bin/psql-restricted.sh`; report values as quoted psql variables |
| `ops/backup/production/parameters.example.json` | parameter file with `REPLACE-WITH-…` placeholders only |
| `scripts/ops/restore-drill.mjs` | `--local` drill: refusals (non-loopback source/target, same workdir/project/port, target on 54322, non-empty target, migrations folder in target, hosted flags, connection strings, `--init-target` inside the repo); dump (same files/exclusions as backup.sh) → `sql-guard.ts` → restricted-psql restore (run.sh order) → per-table row counts (`ops/restore-drill/counts.sql`) → `supabase test db --local --workdir <target>` on the whole `supabase/tests/database` → evidence JSON with RPO (restore start − dump start) and RTO (restore start → checks green); `--init-target` derives the target config from `ops/restore-drill/supabase/config.toml` (project id, ports 543xx + offset); `--start-target` starts and always stops it with `--no-backup` |
| `tests/ops/restore-drill-unit.spec.ts` | DB-free: arg parsing, loopback rule, distinct stacks, config derivation, COPY counting, managed-grant skip, count compare, TAP summary, RPO/RTO arithmetic, and `main()` with a recording fake runner proving each refusal happens before any dump/restore |
| `tests/ops/backup-production-stack.spec.ts` | DB-free: rendered template properties (above), determinism and size, embedded files byte-identical + checksum enforced by a real shell, render CLI |
| `tests/ops/backup-production-run.spec.ts` | DB-free: the real wrapper in a temp tree with stubs (backup.sh, psql-restricted.sh, aws): refusals, call order, reports only after upload, exit 3, bad key, bad id, report/metric/credential failures, no secret printed |
| `tests/ops/restore-drill.spec.ts` | DB: always "a target stack that is not running is refused before any dump"; the full two-stack drill is registered only when `RESTORE_DRILL_TARGET_OFFSET` is set (nightly `restore-drill` job / phase 2), so the default DB lane reports 0 skipped |
| `docs/ops/backup-restore.md` | **the one runbook** (merged with `backup-aws-golive.md`): index of staging/production/drills, production §1 what runs, §2 PO setup, §3 verify (two dumps, failure-alert test, write-only check), §4 `ops.backup_requests`, §5 alert response, §6 digest authority (build log), §7 restore, §8 keys/risks, §9 local commands |
| `docs/ops/backup-aws-golive.md` | short pointer to `backup-restore.md` (kept so existing links in files other lanes own stay valid) |
| `docs/runbooks/backup-restore.md` | header: staging part; production in `docs/ops/backup-restore.md`; accepted-risk paragraph no longer points at the AWS design page. Section numbers unchanged (referenced from backup.sh, backup-alert.yml, jobs.md) |
| `docs/runbooks/restore-drill.md` | production dump from CodeBuild (digest from the build log), download with the restore reader role, correct `run.sh` flags (`--dump --identity --expect-sha256 --evidence`, break-glass `--decrypt-only`), what "pgTAP RLS suite" means for run.sh, RPO/RTO definitions as the tool computes them, §6 exact local command |
| `docs/runbooks/restore-drill-aws.md` | the stack does not create the drill host (V2-16); instance profile = restore reader actions; correct `run.sh` flags; digest from the build log |

## Decisions (lane-level; none changes an approved decision)

- **Which doc survives:** `docs/ops/backup-restore.md` (every newer reference, incl. `g6-checklist.mjs`, `alerts.md`,
  `incident.md`, `secret-rotation.md`, already says "docs/ops/backup-restore.md (production section)").
  `backup-aws-golive.md` becomes a pointer, so no link in a file I do not own breaks. `docs/runbooks/backup-restore.md`
  stays the staging part (code references its § numbers).
- **One CodeBuild project, not two:** two projects embedding the scripts rendered 72,311 bytes (over the 51,200 inline
  limit). One project + trigger override = 44,094 bytes. The missing-backup alarm therefore watches a custom metric
  published per uploaded archive (a poll that finds nothing also "succeeds" as a build).
- **SSE-S3, not KMS** (old design had a CMK): age is the confidentiality boundary; avoids `kms:Decrypt` for multipart.
- **GitHub OIDC evidence role dropped:** it needed an `id-token: write` exception to `workflow-policy.mjs` (known issue
  in the old design). Evidence = the PO's CloudShell output (runbook §3), recorded by Claude.
- **Atomic claim without a new SQL function:** the claim is `backup_request_report_system`'s single
  `UPDATE … WHERE status = 'pending'` (first report wins; repeats are no-ops), the list is taken before the dump
  (`requested_at <= now()`), the build concurrency is 1, and a failed backup reports nothing. A duplicate dump from an
  overlapping run is harmless. No migration needed. (A lease column/claim RPC would only avoid a duplicate dump; not
  proposed.)
- **Never report `failed`:** a failed archive report blocks a new archive request for 2 days (000191 `prepare`);
  leaving it pending lets the hourly poll retry.
- **Digest authority in production = the CodeBuild build log** (written only by that build, 365-day retention);
  `ops.backup_runs.archive_sha256` stays a copy (same rule as staging's N-2). Object Lock keeps the real version if a
  planted version is added.
- **Drill "pgTAP RLS suite":** `restore-drill.mjs` runs the whole `supabase/tests/database` suite (strongest reading);
  the spec requires `pgtap_ok >= FLOOR` of `assert-pgtap-report.mjs`. If phase 2 shows tests that cannot pass on any
  restored database (e.g. pg_cron rows, which the dump excludes by design), I will narrow with `--pgtap` and record why.

## Test commands and results (phase 1, copied from tool output)

DB-free run (a scratch Vitest config with no env loader / global setup, because the repo config needs a running stack):
`npx vitest run --config <scratch>/vitest.unit.config.mts` (includes the three DB-free specs)

```
 ✓ tests/ops/backup-production-run.spec.ts (18 tests) 1778ms
 ✓ tests/ops/backup-production-stack.spec.ts (21 tests) 121ms
 ✓ tests/ops/restore-drill-unit.spec.ts (59 tests) 35ms
 Test Files  3 passed (3)
      Tests  98 passed (98)
```

- `npm run typecheck`: exit 0. `npx eslint scripts/ops/restore-drill.mjs ops/backup/production/*.mjs tests/ops/restore-drill*.ts tests/ops/backup-production-*.ts`: exit 0, no output. `bash -n ops/backup/production/run-backup.sh`: ok.
- `node ops/backup/production/render.mjs --check`: `render: 44094 bytes` (+ nine embedded SHA-256 lines).
- `cfn-lint 1.59.0 --regions ap-south-1 -- stack.json` in a throwaway `python:3.12-slim` container (no AWS call; image
  removed afterwards): `cfn-lint 1.59.0`, `cfn-lint exit=0` (no error, no warning).
- `tests/ops/restore-drill.spec.ts` not run in phase 1 (needs the lane stack; phase 2).

## Fails-without records (guard removed with sed, spec run filtered, file restored with `git checkout`)

```
== FW-1 loopback rule (scripts/ops/restore-drill.mjs: isLoopbackHost returns true)
   × main(): refusals happen before any dump or restore > refuses a source database that is not on loopback (exit 2, nothing dumped)
   × main(): refusals happen before any dump or restore > refuses a target database that is not on loopback (exit 2, nothing dumped)
      Tests  2 failed | 57 skipped (59)
== FW-2 connection-string refusal (parseArgs)
   × parseArgs > refuses ["--local","--target-workdir","postgresql://u:p@db.example.invalid:5432/postgres"]
== FW-3 non-empty target refusal
   × main(): refusals happen before any dump or restore > refuses a non-empty target
      Tests  1 failed | 58 skipped (59)
== FW-4 target on the source's port
   × main(): refusals happen before any dump or restore > refuses a target on the source's port or on 54322
== FW-5 wrapper static-key refusal (ops/backup/production/run-backup.sh)
   × configuration refusals (exit 2, nothing called) > {"BACKUP_S3_ACCESS_KEY_ID":"AKIASYNTHETICSTATIC0"}
   × configuration refusals (exit 2, nothing called) > {"BACKUP_S3_SECRET_ACCESS_KEY":"static"}
      Tests  2 failed | 16 skipped (18)
== FW-6 wrapper reports only after upload
   × on-demand requests > a failed backup reports nothing and publishes no metric (requests stay pending; the build fails)
      Tests  1 failed | 17 skipped (18)
== FW-7 wrapper request poll nothing to do
   × on-demand requests > the request poll with nothing pending exits 0 without credentials, a dump or a metric
== FW-8 wrapper uuid check
   × on-demand requests > refuses a pending id that is not a uuid before any dump
== FW-9 template writer gets s3:GetObject (ops/backup/production/stack.mjs)
   × write-only task role > has exactly one S3 action, s3:PutObject, on production/* only
      Tests  1 failed | 20 skipped (21)
== FW-10 template object lock off
   × bucket > is versioned, object-locked (default COMPLIANCE, RetentionDays) and retained
== FW-11 build checksum line removed
   × embedded scripts > a changed embedded byte fails the build's checksum
```

(FW-11's first version of the test still passed with the checksum removed, because the tampered run failed for another
reason; the test now requires `ops/backup/backup.sh: FAILED` from `sha256sum -c`, and the re-run above fails as it should.)

## Nightly `restore-drill` job (for the lead to paste into `.github/workflows/nightly.yml`; C4 owns the file)

Same conventions as `backup-roundtrip`. Also add `restore-drill` to `report-failure.needs`.

```yaml
  restore-drill:
    name: restore-drill
    if: ${{ (inputs.lane || 'nightly') == 'nightly' }}
    runs-on: ubuntu-24.04
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: .nvmrc
          cache: npm
      - run: npm ci
      - name: Start the local Supabase stack (drill source)
        run: >-
          node scripts/ci/retry.mjs --attempts 3 --delay 30 --cleanup "npx supabase stop --no-backup"
          -- npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor
      - name: Restore drill (dump, second stack, restore, row counts, pgTAP suite on the restored DB, RPO/RTO)
        env:
          RESTORE_DRILL_TARGET_OFFSET: "1100"
          RESTORE_DRILL_EVIDENCE: ${{ runner.temp }}/restore-drill-local.json
        run: npx vitest run tests/ops/restore-drill.spec.ts
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: ${{ !cancelled() }}
        with:
          name: restore-drill-local
          path: ${{ runner.temp }}/restore-drill-local.json
          if-no-files-found: warn
          retention-days: 90
      - name: Stop the local stacks
        if: ${{ always() }}
        run: |
          npx supabase stop --project-id clinicos-restore --no-backup || true
          npx supabase stop --no-backup
```

Offset 1100 puts the target on 55421-55429 (the drill stack of `backup-roundtrip` uses 553xx, on another runner anyway).
Phase 2 confirms the timeout (the full pgTAP suite runs on the restored DB) and whether a `seed:local` step is wanted.

## Phase 2 plan (needs two stack slots: source = this lane's stack, target = a second offset the lead assigns)

Source: this worktree's stack (offset 800, project `clinicospr3c3`, DB 127.0.0.1:55122). Target: offset `<T>` from the
lead, generated workdir **outside the repo** at `<scratch>/c3/restore-target` (`--init-target` writes its
`supabase/config.toml` from `ops/restore-drill/supabase/config.toml` with project id `clinicospr3c3t` and every port at
543xx + T; no migrations folder, seeds off). `<scratch>` =
`/tmp/claude-1002/-home-sid-clinicOS/52826837-bb3c-4e09-a2b9-34b05a2913c2/scratchpad`.

```
cd /home/sid/clinicOS-wt-pr3-c3
npm run stack:recycle            # only if the lead says so (memory cap)
npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor
npx supabase status              # must show API on 127.0.0.1:55121
npx supabase db reset --local    # fresh, migrations + seed

# 1. The drill via the CLI (target started and stopped by the tool):
node scripts/ops/restore-drill.mjs --local --target-workdir <scratch>/c3/restore-target --init-target \
  --target-offset <T> --target-project-id clinicospr3c3t --start-target --evidence <scratch>/c3/restore-drill-local.json

# 2. Real-stack refusal evidence: start the target by hand, run once (pass), run again (refused: target not empty), stop.
npx supabase start --workdir <scratch>/c3/restore-target -x studio,edge-runtime,logflare,vector,imgproxy,supavisor,kong,postgrest,mailpit,postgres-meta
node scripts/ops/restore-drill.mjs --local --target-workdir <scratch>/c3/restore-target --evidence <scratch>/c3/run2.json
node scripts/ops/restore-drill.mjs --local --target-workdir <scratch>/c3/restore-target    # expect exit 2 "not empty"
npx supabase stop --workdir <scratch>/c3/restore-target --no-backup

# 3. The spec (as the nightly job runs it; it uses project id clinicos-restore at offset <T>):
CLINICOS_LANE_PORT_OFFSET=800 RESTORE_DRILL_TARGET_OFFSET=<T> RESTORE_DRILL_EVIDENCE=<scratch>/c3/spec-evidence.json \
  npx vitest run tests/ops/restore-drill.spec.ts
# and the repo-config run of the DB-free specs:
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/restore-drill-unit.spec.ts tests/ops/backup-production-stack.spec.ts tests/ops/backup-production-run.spec.ts

# 4. Record RPO/RTO (rpo_seconds, rto_seconds, pgtap counts) from the evidence JSON here, by copy.
npx supabase stop                 # this lane's stack only
rm -rf <scratch>/c3/restore-target
```

Phase 2 risks to resolve: (a) `supabase test db --local --workdir <target>` path resolution (the tool copies the suite
into the target workdir and passes the relative path; if the CLI resolves against cwd instead, both trees hold the same
files); (b) restored-DB pgTAP failures caused by what dumps exclude by design (cron rows, Vault) → narrow `--pgtap` with a
recorded reason, or fix the restore order; (c) wall time for the nightly timeout.

## Phase 2 results (copied from tool output)

### Drill runs (`node scripts/ops/restore-drill.mjs --local …`, target offset 500)

| Run | What | Result line |
|---|---|---|
| 1 | first run, tool as committed in phase 1 | `restore-drill.pgtap ok=15644 not_ok=6326 skipped=0 plans=134 exit=1` → `result=fail rpo_s=13 rto_s=95`; `exit=1 wall_s=151` |
| 2 | default-privilege reset added; target started by hand (no `--start-target`) | `restore-drill.pgtap ok=22511 not_ok=6 …` (1 pg_cron schedule test, 5 `realtime.messages` policy tests); `exit=1 wall_s=125` |
| refusal | rerun on the populated target of run 2 | `restore-drill: refused: the target database is not empty (tables in public or a migration history)`; `exit=2` |
| 3 | + realtime policies in the policy dump, + `ops.ensure_schedules()` | `restore-drill.pgtap ok=22520 not_ok=0 skipped=0 plans=134 exit=0` but `result=fail` (summary counted pg_prove's bare per-file `ok` lines) |
| 4 | TAP kept next to the evidence; summary checked against pg_prove's `Files=134, Tests=22386` / `Result: PASS` | same counting defect seen (`ok=22520 … reported=22386 result=PASS`); fixed: only numbered `ok N` lines count. Re-scoring run 4's TAP with the fix: `ok: 22386, not_ok: 0, planned: 22386, reported: 22386, result: 'PASS', passed: true` |

### Spec (nightly path)

`CLINICOS_LANE_PORT_OFFSET=800 RESTORE_DRILL_TARGET_OFFSET=500 RESTORE_DRILL_EVIDENCE=… npx vitest run tests/ops/restore-drill.spec.ts`

```
 ✓ tests/ops/restore-drill.spec.ts (2 tests) 166633ms
   ✓ restore drill (local, two stacks) > refuses a target stack that is not running, before any dump  2241ms
   ✓ restore drill (local, two stacks) > dumps the primary stack, restores into a second stack, the pgTAP suite is green there and RPO/RTO are recorded  164387ms
 Test Files  1 passed (1)
      Tests  2 passed (2)
exit=0 wall_s=171
```

Evidence (spec run, copied): `"result":"pass","dump_started_at":"2026-12-13T08:33:18Z","restore_started_at":"2026-12-13T08:33:31Z","checks_green_at":"2026-12-13T08:35:20Z","dump_seconds":12,"restore_seconds":5,"verify_seconds":104,"rpo_seconds":13,"rto_seconds":109`, every check `true`, `"tables":158,"rows":179,"mismatched_tables":0,"migrations":182,"schedules":18,"pgtap_ok":22386,"pgtap_not_ok":0,"pgtap_skipped":0,"pgtap_files":134`.
**RPO 13 s, RTO 109 s (local, freshly reset synthetic stack); wall time 171 s for the spec including the target start/stop.**
Note: a freshly reset source has little data (179 rows across 158 tables). The nightly job could add `seed:local` before
the drill; not added (the pgTAP suite is data-independent on a fresh stack, and seeding is not needed to prove the path).

### Other runs (repo vitest config, lane stack)

```
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/backup-script-guards.spec.ts tests/ops/restore-drill-unit.spec.ts tests/ops/backup-production-stack.spec.ts tests/ops/backup-production-run.spec.ts
 ✓ tests/ops/backup-production-run.spec.ts (18 tests) 1468ms
 ✓ tests/ops/backup-script-guards.spec.ts (13 tests) 568ms
 ✓ tests/ops/backup-production-stack.spec.ts (22 tests) 108ms
 ✓ tests/ops/restore-drill-unit.spec.ts (60 tests) 41ms
 Test Files  4 passed (4)
      Tests  113 passed (113)
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/backup-roundtrip-db.spec.ts tests/ops/backup-runs-db.spec.ts   (backup.sh changed)
 ✓ tests/ops/backup-roundtrip-db.spec.ts (2 tests) 59028ms
 ✓ tests/ops/backup-runs-db.spec.ts (16 tests) 3038ms
 Test Files  2 passed (2)
      Tests  18 passed (18)
```

`npm run typecheck` exit 0; eslint on all touched files exit 0; `bash -n` backup.sh and run-backup.sh ok;
`render.mjs --check`: `render: 45907 bytes`; `cfn-lint 1.59.0 --regions ap-south-1`: `cfn-lint exit=0` (throwaway
container, image removed).

### Findings fixed in phase 2 (real restore defects, not only drill defects)

1. **Default privileges (security-relevant).** A fresh Supabase project grants every new `public` table, sequence and
   function to `anon`/`authenticated`/`service_role` (default privileges of role postgres). clinicOS migrations removed
   anon/authenticated from those defaults; pg_dump re-creates default privileges only as GRANTs at the end and never
   revokes, so a restore left ALL on every restored public object for `anon` and `authenticated` (run 1: 6,326 failing
   privilege assertions, e.g. "anon has no privilege on ai_calls", "INSERT is revoked"). RLS still filters rows on
   RLS tables, but every revoke-based protection (append-only tables, RPC-only writes, column grants) was lost.
   Fix: `RESET_DEFAULT_PRIVILEGES` runs first in the restore transaction (restore-drill.mjs); staging runbook §8 step 2
   now carries the same three statements. **`ops/restore-drill/run.sh` (the G6 drill tool) still lacks it** → handoff 7;
   its own checks (`restore_drill_checks.sql`, the authz matrix) did not catch it.
2. **`realtime.messages` policy missing from every archive.** The CLI schema dump skips the `realtime` schema as it
   skips `storage`; the policy of migration 000106 (`today_signals_select`) was lost (run 2: 5 failures). Fix:
   `backup.sh`'s policy file (`storage_policies.sql`, same name so run.sh/sql-guard/manifest are unchanged) now covers
   `storage` and `realtime`; the drill tool's query too. Archives taken before this change lack it (runbook §8 note).
   Fail-closed meanwhile (RLS on, no policy = no rows), so availability, not confidentiality.
3. **Schedules.** `cron.job` is excluded from dumps by design; the drill now runs `ops.ensure_schedules()` as a real
   restore does (§8 step 4), so the suite's schedule assertion tests the procedure. No `--pgtap` narrowing was needed:
   the whole suite (134 files, 22,386 tests = the CI floor) passes on the restored database.

### Risks from phase 1, resolved

- (a) `supabase test db --local --workdir <target> <path>` resolves the path against its cwd (the TAP names
  `/home/sid/clinicOS-wt-pr3-c3/supabase/tests/database/…`) and runs against the `--workdir` stack's database; the copy
  into the target workdir was removed.
- (b) No restore-incompatible pgTAP files once findings 1-3 were fixed; no narrowing.
- (c) Timing: dump 12 s, restore 5 s, verify (counts + pgTAP) 104 s, plus ~40 s target start and ~4 s stop; the spec
  took 171 s. The nightly job's `timeout-minutes: 60` (snippet below) leaves ample room; a GitHub runner is slower than
  this VM, so keep 60 (no change).

### Fails-without (phase 2 guards)

```
== FW-12 default-privilege reset removed from the restore call (unit, pass-path test)
   × main(): refusals happen before any dump or restore > pass path: resets public default privileges first in the restore transaction, re-creates schedules, writes counts-only evidence
      Tests  1 failed | 59 skipped (60)
== FW-12 real stack: run 1 above (without the reset): restore-drill.pgtap ok=15644 not_ok=6326
== FW-13 realtime policies and schedules, real stack: run 2 above (without them): not_ok=6
== FW-14 BACKUP_S3_CHECKSUM validation: covered by the new guard-spec case (bad modes → exit 2 naming the variable)
```

### C1 compatibility (`production-migrate.yml` pre-migrate dump), read-only check of the C1 worktree

`scripts/prod/migrate.mjs` runs `bash ops/backup/backup.sh` with `BACKUP_ENV=production` and the workflow's step env:
static `PRODUCTION_BACKUP_S3_ACCESS_KEY_ID`/`_SECRET_ACCESS_KEY` secrets, `BACKUP_S3_PREFIX: pre-migrate/`, endpoint,
bucket, region and recipients from vars. Compatible: the new variables are optional (no session token → none is sent;
checksum defaults to `when_required`); `pre-migrate/` passes the prefix rule. Two things:
- Credentials: the stack's task role is CodeBuild-only, so the template now creates **`PreMigrateWriterUser`**
  (`clinicos-production-backup-pre-migrate-writer`): PutObject on `pre-migrate/*` only, covered by the bucket policy's
  Deny-everything-else, **no access key in the template** (the PO creates it in the IAM console and stores it only in
  the GitHub `production` Environment). Restore reader can read `pre-migrate/*`. Runbook §1 row + §2 step 8. Spec case
  added. Rendered 45,907 bytes.
- Handoff 8: C1's dump step should set `BACKUP_S3_CHECKSUM: when_supported` (Object Lock bucket), as the CodeBuild
  project does.
- Concern for the lead/PO (not changed): the pre-migrate dump runs on a GitHub-hosted runner, where the plaintext dump
  exists briefly before age encryption; FT-02 / R-30 says production backups never run on a shared CI runner. Recorded
  as accepted in runbook §2 step 8 pending PO confirmation; the alternative is to trigger the CodeBuild project
  (`aws codebuild start-build` with `BACKUP_S3_PREFIX` override) from the workflow via OIDC.

## Follow-up: handoff 7 done (run.sh + restore_drill_checks.sql), lane stack offset 800 only

- `ops/restore-drill/run.sh` `run_drill()`: the three `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE
  ALL ON TABLES|SEQUENCES|FUNCTIONS FROM anon, authenticated, service_role` statements are the first `-c` arguments of the
  `--single-transaction` restore (identical to `RESET_DEFAULT_PRIVILEGES` in restore-drill.mjs).
- `supabase/tests/restore_drill_checks.sql`: plan 13 → 16. Three checks, with the expected state taken from the
  migrations' own rule (the same invariants `supabase/tests/database/grants.test.sql` items 1-3 assert on the migrated
  database), so legitimate authenticated SELECT/INSERT/UPDATE/DELETE grants never false-fail:
  1. no anon/authenticated TRUNCATE, REFERENCES, TRIGGER or MAINTAIN on any public table/view;
  2. anon holds no table, view or sequence privilege in public;
  3. role postgres's default privileges in public grant nothing to anon or authenticated.
- Specs: `tests/ops/restore-drill-checks-db.spec.ts` (count 16; new case: the state a restore without the reset leaves,
  simulated in the session's transaction and rolled back, fails all three checks and leaves the stack unchanged);
  `tests/ops/drill-lib-db.spec.ts` (count 16, through `drill_checks`'s restricted session, the run.sh path).

Results (copied):

```
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/restore-guards.spec.ts tests/ops/drill-lib-db.spec.ts tests/ops/restore-psql-restricted-db.spec.ts tests/ops/drill-evidence-and-workflows.spec.ts tests/ops/restore-drill-checks-db.spec.ts tests/ops/backup-roundtrip-db.spec.ts tests/ops/restore-drill-unit.spec.ts
 ✓ tests/ops/restore-guards.spec.ts (55 tests) 7343ms
   × drill-lib.sh: … > the checks file (no meta-command) passes all 13 checks through the restricted session with the live counts   (count was 13)
 ✓ tests/ops/restore-drill-checks-db.spec.ts (6 tests) 7263ms
 ✓ tests/ops/backup-roundtrip-db.spec.ts (2 tests) 69842ms
 ✓ tests/ops/restore-drill-unit.spec.ts (60 tests) 41ms
 ✓ tests/ops/drill-evidence-and-workflows.spec.ts (9 tests) 24ms
 ✓ tests/ops/restore-psql-restricted-db.spec.ts (3 tests) 4717ms
 Tests  1 failed | 142 passed (143)
after updating the count:
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/drill-lib-db.spec.ts
 ✓ tests/ops/drill-lib-db.spec.ts (8 tests) 27910ms
      Tests  8 passed (8)
```

`npm run typecheck` exit 0; eslint on the two specs exit 0; `bash -n ops/restore-drill/run.sh` ok.

Fails-without:

```
== FW-15 the three grant checks removed (restore_drill_checks.sql reverted to HEAD)
   × restore_drill_checks.sql on the primary local stack > fails when the restore kept the target's default grants (anon/authenticated ALL on public objects)
      Tests  1 failed | 5 skipped (6)
```

**Not run: the run.sh restore itself with and without the reset.** `run.sh` starts the drill stack `clinicos-drill` on its
fixed 553xx ports (offset 1000), which is not one of my slots (800 only in this follow-up). The reset statements are
byte-identical to restore-drill.mjs's, whose real-stack fails-without exists (phase 2 run 1: `not_ok=6326` without them;
spec run: `pgtap_not_ok: 0` with them). To close it: with a 553xx slot, `ops/restore-drill/run.sh --self-test --evidence
<f>` must pass (16 restore checks), and must fail on the three `restored:` checks with the three `-c` lines removed. The
nightly `backup-roundtrip` job runs exactly that self-test, so it proves the run.sh path on the next nightly.

## Review fix round (adversarial review `reviews/v215-review-adversarial.md`: R-1, R-2 C3 half, R-9)

Branch fast-forwarded to the integration head `e5d8e0fb` first. DB-free work first; the lane stack (offset 800) was started
only after a Bash until-loop saw at most 2 running `clinicospr3*` projects, then stopped.

### R-1 (Medium): pinned destination and source; StartBuild restricted
- `ops/backup/production/stack.mjs` / `render.mjs`: `render.mjs --out <f> --params <params.json> --project-ref <ref>
  --account-id <id>` bakes `pinned.env` (PINNED_PROJECT_REF, PINNED_BUCKET = `clinicos-production-backup-<account>`,
  PINNED_ENDPOINT = `https://s3.ap-south-1.amazonaws.com`, PINNED_RECIPIENTS_SHA256 of the `AgeRecipients` value) into the
  SHA-pinned buildspec. New `PinnedAtRender` rule: `AWS::AccountId` and `AgeRecipients` must equal the rendered values.
  `--check` and the repository use placeholders (undeployable: the account rule cannot hold); `--out` refuses a bad ref
  (20 lower-case letters), a bad account id (12 digits), the repo's placeholder parameters file, and missing flags.
- `ops/backup/production/run-backup.sh`: before any connection, refuses a missing or placeholder `pinned.env`, and any
  `BACKUP_S3_BUCKET` / `BACKUP_S3_ENDPOINT` / recipients digest differing from the pins, prefix ≠ `production/`, region ≠
  `ap-south-1`, checksum ≠ `when_supported`; `DB_URL` must be `db.<ref>.supabase.co` as `postgres` or
  `<x>.pooler.supabase.com` as `postgres.<ref>` (suffix tricks such as `db.<ref>.supabase.co.attacker.invalid` refused);
  `STORAGE_S3_ENDPOINT` must be `https://<ref>.storage.supabase.co`. Exports `PGREQUIREAUTH=scram-sha-256`.
- `ops/bin/psql-docker.sh`: forwards `PGREQUIREAUTH` by name (otherwise it never reached psql in the container).
- StartBuild: the writer role, the restore reader and the pre-migrate user get an explicit Deny of StartBuild,
  StartBuildBatch, RetryBuild, RetryBuildBatch and UpdateProject on the project (ARN built from the fixed name: a GetAtt
  made a circular dependency, caught by cfn-lint E3004); the spec asserts no template principal but the scheduler role
  is allowed any CodeBuild action. Every other identity: SCP / permissions-boundary JSON in `docs/ops/backup-restore.md`
  §2 step 7a, verified by `aws iam simulate-principal-policy` (explicitDeny) and by an override StartBuild that must
  fail with "BACKUP_S3_BUCKET differs from the pinned bucket" (§3 step 4). A CloudFormation resource policy on CodeBuild
  projects is for cross-account sharing, not a same-account control, so the template does not rely on it.
- Rendered template switched to compact JSON: with the pins and denies the indented form was 50,328 bytes (872 under
  the inline limit); compact: `render: 42858 bytes` pinned, `render: 42809 bytes` placeholders.
- Residuals (runbook §8): `PGREQUIREAUTH` binds libpq (psql) only; the Supabase CLI dump is covered by the host pin. A
  `buildspecOverride` bypasses everything, hence the StartBuild restriction.

### R-2 (Medium, C3 half): restore needs the producer's digest
- `run.sh` already refuses without `--expect-sha256` (and refuses a mismatching archive before `age -d`); fails-without
  recorded (FW-22). Runbook §6 now has the authority table: `production/` = the CodeBuild build log; `pre-migrate/` = the
  green production-migrate run's job summary ("Backup archive" table that `backup.sh` writes to `GITHUB_STEP_SUMMARY`;
  C1 adds its own summary line). "The newest object" is never trusted; `restore-drill-aws.md` step 4 picks the archive
  by its producer record. §2 step 8: the pre-migrate user's key is rotated every 90 days (verify with
  `aws iam list-access-keys`); `aws:SourceIp` is not practical for GitHub-hosted runners (recorded why).

### R-9 (Low): anon EXECUTE on restored functions
- `supabase/tests/restore_drill_checks.sql` plan 16 → 18: (17) anon executes only the allowlisted public functions;
  (18) every allowlisted function exists and anon can execute it. `has_function_privilege` (covers PUBLIC grants too),
  extension members excluded. The allowlist (16 signatures) is what a freshly reset lane DB grants anon (queried with the
  same predicate): the six `api_v1_*` key-hash RPCs, the reschedule-token trio, `peek_invitation`, `resolve_share_token`,
  `readiness_probe`, `rate_limit_hit`, `ops_ingest_error`, `is_valid_weekly_schedule`, `normalize_indian_phone_e164`.
  Check 18 makes the list equal to the migrated state, so the primary-stack spec fails in CI when a migration changes the
  anon set without updating the list.
- Specs: `restore-drill-checks-db.spec.ts` (18; the no-reset case now also grants EXECUTE and must fail check 17; new
  "partial reset" case: tables correct, functions open → check 17 fails, table checks pass; new "allowlisted function
  lost its grant" → check 18 fails); `drill-lib-db.spec.ts` (18).

### Results (copied)

```
DB-free (scratch config): Test Files 3 passed (3)  Tests 119 passed (119)
  backup-production-run 32, backup-production-stack 27, restore-drill-unit 60
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/restore-drill-checks-db.spec.ts tests/ops/drill-lib-db.spec.ts
 ✓ tests/ops/drill-lib-db.spec.ts (8 tests) 50720ms
 ✓ tests/ops/restore-drill-checks-db.spec.ts (8 tests) 18234ms
 Test Files  2 passed (2)   Tests  16 passed (16)
CLINICOS_LANE_PORT_OFFSET=800 npx vitest run tests/ops/backup-production-run.spec.ts tests/ops/backup-production-stack.spec.ts tests/ops/restore-drill-unit.spec.ts tests/ops/restore-guards.spec.ts tests/ops/backup-script-guards.spec.ts tests/ops/restore-psql-restricted-db.spec.ts tests/ops/backup-roundtrip-db.spec.ts tests/ops/drill-evidence-and-workflows.spec.ts
 ✓ tests/ops/restore-guards.spec.ts (55 tests)
 ✓ tests/ops/backup-roundtrip-db.spec.ts (2 tests)
 ✓ tests/ops/restore-psql-restricted-db.spec.ts (3 tests)
 ✓ tests/ops/backup-production-run.spec.ts (32 tests)
 ✓ tests/ops/backup-script-guards.spec.ts (13 tests)
 ✓ tests/ops/backup-production-stack.spec.ts (27 tests)
 ✓ tests/ops/restore-drill-unit.spec.ts (60 tests)
 ✓ tests/ops/drill-evidence-and-workflows.spec.ts (9 tests)
 Test Files  8 passed (8)   Tests  201 passed (201)
render --check: render: 42809 bytes      render --out (synthetic pins): render: 42858 bytes
cfn-lint 1.59.0 --regions ap-south-1 (pinned render): cfn-lint exit=0   (first attempt: E3004 circular dependency, fixed)
npm run typecheck: exit 0; eslint (touched .mjs/.ts): exit 0; bash -n run-backup.sh psql-docker.sh: ok
```

(The stack spec was re-run after the compact-JSON change: `Tests 119 passed (119)` in the DB-free run.)

### Fails-without (fix round)

```
== FW-16 bucket pin removed (run-backup.sh)
   × pinned destination and source (V2-15 review R-1): an environment override is refused before any call > {"BACKUP_S3_BUCKET":"attacker-bucket"}
      Tests  1 failed | 31 skipped (32)
== FW-17 recipients pin removed
   × pinned destination and source … > {"BACKUP_AGE_RECIPIENTS":"age1…,age1…"}
== FW-18 DB host/user check removed
   × … > {"DB_URL":"postgresql://postgres@db.example.invalid:5432/postgres"}
   × … > {"DB_URL":"postgresql://postgres.zyxwvutsrqponmlkjihg@aws-0-ap-south-1.pooler.supabase.com:…"}
   × … > {"DB_URL":"postgresql://postgres@db.abcdefghijklmnopqrst.supabase.co.attacker.invalid:…"}
   × … > {"DB_URL":"postgresql://postgres.abcdefghijklmnopqrst@pooler.supabase.com.attacker.invalid:…"}
== FW-19 PGREQUIREAUTH export removed
   × on-demand requests > lists pending requests before the dump, then reports each ok with the archive key after the upload
== FW-20 StartBuild denies removed (stack.mjs)
   × StartBuild restricted (V2-15 review R-1) > the writer role, the restore reader and the pre-migrate user are explicitly denied starting, retrying or changing the build
      Tests  1 failed | 26 skipped (27)
== FW-21 PinnedAtRender account assertion neutralised
   × render-time pins (V2-15 review R-1) > refuses to deploy in another account or with other AgeRecipients; the repository render is undeployable
== FW-22 run.sh --expect-sha256 requirement removed (an empty digest accepted)
   × run.sh refuses an unauthenticated archive and meta-command SQL before the drill stack starts > refuses to run without --expect-sha256, or with a value that is not a SHA-256 (exit 2)
      Tests  1 failed | 54 skipped (55)
== FW-23 R-9 checks removed (restore_drill_checks.sql at HEAD), lane stack
   × restore_drill_checks.sql on the primary local stack > fails a partial reset: tables restored correctly but every public function executable by anon
   × restore_drill_checks.sql on the primary local stack > fails when an allowlisted anon function lost its grant
      Tests  2 failed | 6 skipped (8)
```

### Files touched in the fix round
`ops/backup/production/{stack.mjs,render.mjs,run-backup.sh}`, `ops/bin/psql-docker.sh` (one name added to the forwarded
list), `supabase/tests/restore_drill_checks.sql`, `tests/ops/{backup-production-run,backup-production-stack,restore-drill-checks-db,drill-lib-db}.spec.ts`,
`docs/ops/backup-restore.md`, `docs/runbooks/restore-drill-aws.md`, this file. C1's files untouched.

### Lead / PO follow-ups from the fix round
- Vitest floor: backup-production-run 18 → 32, backup-production-stack 22 → 27, restore-drill-checks-db 6 → 8.
- PO deploy (§2): render now needs `--params params.json --project-ref <ref> --account-id <id>`; new step 7a (SCP or
  permissions boundary for StartBuild) and the §3 step 4 StartBuild/pin checks; 90-day rotation of the pre-migrate key.
- The run.sh restore path itself is still proven by the nightly `backup-roundtrip` self-test (553xx slot), now with 18
  restore checks.

## Handoffs to lead

1. **DONE in phase 2 (lead assigned backup.sh to C3)** — kept for the record. **`ops/backup/backup.sh`:** Two
   optional variables so the production upload can use the task role:
   - header: document `BACKUP_S3_SESSION_TOKEN` (temporary token, upload only) and `BACKUP_S3_CHECKSUM`
     (`when_required` default | `when_supported` for the Object Lock bucket);
   - validation: refuse `BACKUP_S3_CHECKSUM` other than `when_required|when_supported`;
   - `aws_target()`: add `AWS_SESSION_TOKEN="${BACKUP_S3_SESSION_TOKEN:-}"` and use
     `AWS_REQUEST_CHECKSUM_CALCULATION="${BACKUP_S3_CHECKSUM:-when_required}"` for the target only;
   - `aws_storage()`: pass `AWS_SESSION_TOKEN=` (empty: `aws-docker.sh` forwards only non-empty values) so the Supabase
     Storage sync never sees the AWS token;
   - spec: `tests/ops/backup-script-guards.spec.ts` + a case refusing a bad `BACKUP_S3_CHECKSUM`.
   Re-run `node ops/backup/production/render.mjs --check` afterwards (the embedded digest of backup.sh changes; the stack
   spec re-reads the file, so it stays green).
2. **nightly.yml**: paste the `restore-drill` job above and add it to `report-failure.needs` (C4 owns the file).
3. **Vitest floor / REQUIRED_FILES** (`scripts/ci/assert-vitest-report.mjs`, lead): new specs
   `tests/ops/restore-drill-unit.spec.ts` (59), `tests/ops/backup-production-stack.spec.ts` (21),
   `tests/ops/backup-production-run.spec.ts` (18), `tests/ops/restore-drill.spec.ts` (1 in the default lane; 2 nightly).
   Phase 2 counts: restore-drill-unit 60, backup-production-stack 22, backup-script-guards 13 (+1).
4. **`docs/runbooks/alerts.md` (C2)** line 15: production backup failures arrive as the SNS email ("clinicOS production
   backup FAILED…") and the "no archive in 18 h" CloudWatch alarm, not a GitHub "Production backup failing" issue;
   runbook `docs/ops/backup-restore.md` §5.
5. **`.planning/PO-ACTIONS.md` (lead)**: update 6.7 and 13C-P3 (below).
7. **DONE in the follow-up (lead assigned run.sh and restore_drill_checks.sql to C3)** — kept for the record.
   **`ops/restore-drill/run.sh`:** add the three
   default-privilege resets as the first `-c` arguments of the `restore_psql --single-transaction …` call in
   `run_drill()` (exactly `RESET_DEFAULT_PRIVILEGES` from `scripts/ops/restore-drill.mjs`), and a grant check in
   `supabase/tests/restore_drill_checks.sql` (e.g. `anon` holds no INSERT on any public table). Without it a G6 drill
   restores with extra grants and its checks still pass.
8. **C1 `production-migrate.yml`:** add `BACKUP_S3_CHECKSUM: when_supported` to the dump step env; the PO creates the
   pre-migrate writer user's access key per `docs/ops/backup-restore.md` §2 step 8 (secret names unchanged). Decide the
   GitHub-runner concern above.
6. Optional link tidy (files I do not own; the pointer keeps them valid): `docs/operations/backups.md:9` and the comment in
   `.github/workflows/backup.yml:2` could point at `docs/ops/backup-restore.md` instead of `backup-aws-golive.md`.

## Open items

- **Staging `ops.backup_requests`:** staging backups (R2, `backup.yml`) do not honour requests, so archive/purge stay
  blocked on staging (13C-P3 text says "staging/production"). Options: accept (synthetic data), or add a request step to
  `backup.yml` reusing `requests-pending.sql`/`requests-report.sql`. PO/lead decision.
- First-deploy verifications that cannot be tested locally: path-style upload to AWS S3 through the pinned CLI image,
  checksum mode against Object Lock, `aws configure export-credentials` on the CodeBuild image (runbook §3/§8).

## PO actions created or changed

| Action | Runbook | Verify |
|---|---|---|
| 6.7 / 4.3 Deploy the AWS `ap-south-1` backup stack: production age key pair, Storage S3 key, six SSM parameters, `render.mjs --check-recipients`, `render.mjs --out`, `aws cloudformation deploy`, confirm the SNS subscription (backup.sh change done in phase 2) | `docs/ops/backup-restore.md` §2 | §3: on-demand build `SUCCEEDED`; two consecutive scheduled builds + `list-object-versions` + `get-object-retention` COMPLIANCE + `ops.backup_runs` rows; FORCE_FAIL build → failure email; `simulate-principal-policy` implicitDeny |
| Pre-migrate writer access key (for C1's production-migrate dump): IAM console → user `clinicos-production-backup-pre-migrate-writer` → create access key → GitHub `production` Environment secrets `PRODUCTION_BACKUP_S3_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | `docs/ops/backup-restore.md` §2 step 8 | first production-migrate run: the dump step's `backup.uploaded key=pre-migrate/…` line; `list-object-versions --prefix pre-migrate/` |
| 13C-P3 Archive/purge backups in production: nothing extra to deploy (the request poll is part of the stack) | `docs/ops/backup-restore.md` §4 | `select … from ops.backup_requests order by requested_at desc limit 10` shows `ok` with note `dump production/<name>.tar.age` within ~1 h of a request |
| G6 restore drill on the post-bootstrap dump (CTO-1), PO machine | `docs/runbooks/restore-drill.md` §2-4 | `npx tsx ops/restore-drill/check-evidence.ts <evidence>` green; record block §4 |

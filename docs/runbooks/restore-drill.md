# Runbook: restore drill (G6, FT-02, P0-16b)

V2-15 plan 15-04, decision CTO-1. Roadmap section 17.1 "Restore drill passed within the last 30 days ... with the pgTAP
RLS suite green, RPO (12 h or less) and RTO recorded". This file is the G6 drill. The monthly drills after the first
real clinic enters patient data use `docs/runbooks/restore-drill-aws.md`, never a laptop.

Related: `docs/ops/backup-restore.md` (the backup runbook; production sections 1 to 8), `docs/runbooks/backup-restore.md`
(staging, the pieces and pins), `ops/restore-drill/run.sh`.

## 1. Why the G6 drill runs on the bootstrap dump

Once UAT clinics enter real patient data, a production dump on a workstation puts PHI on a laptop (04-PLAN R-42). So the
G6 drill runs on **the production dump taken right after the production bootstrap**: it contains only the platform
admin, plans, reference data and synthetic smoke data (one smoke clinic made by the PO, no real person). It proves the
whole path (dump, encrypt, upload, download, decrypt, restore, RLS suite) without PHI. Take it **before any UAT clinic
signs up**, and within 30 days of G6.

Rule for the drill machine: the PO's own workstation, full-disk encryption on, the plaintext deleted at the end, never
a shared or cloud-synced folder.

## 2. Take the dump (production)

1. Start the production backup build on demand (`aws codebuild start-build --region ap-south-1 --project-name
   clinicos-production-backup`; `docs/ops/backup-restore.md` §3). Wait for `SUCCEEDED`; note the build id, the object key
   and the archive's **SHA-256** from the build log (`backup.encrypted … sha256=`, `backup.uploaded key=`; §6 of that
   runbook: the build log is the digest authority, never the bucket or `ops.backup_runs`).
2. Confirm the `ops.backup_runs` row is `ok` (counts only). Two consecutive scheduled dumps must also exist before G6.

## 3. Restore locally (PO machine)

1. Download the archive with the restore reader role (MFA; `docs/ops/backup-restore.md` §7 steps 1-2), never with the
   write-only task role (it cannot read), to a folder outside the repository.
2. Local stack rules: `npm run stack:recycle` first. Then
   `ops/restore-drill/run.sh --dump <archive> --identity <primary identity file> --expect-sha256 <digest from the build log>
   --evidence <outside-repo>/restore-drill-g6.json`. It refuses the archive before decrypting if the digest differs, then
   decrypts, SQL-guards the files, restores into the second stack `clinicos-drill` (ports 553xx), verifies every table's
   row count and every Storage object against `manifest.json`, and runs the pgTAP restore checks
   (`supabase/tests/restore_drill_checks.sql`: RLS on every public table, policy/function/user counts, schedules, a
   tenant-isolation probe, and since 15-04 the restored grants: no TRUNCATE/REFERENCES/TRIGGER/MAINTAIN for anon or
   authenticated, no privilege for anon, no anon/authenticated default privileges in `public`, and anon EXECUTE only on
   the allowlisted public functions, review R-9) and the generated role x
   table authorisation matrix
   (`supabase/tests/database/authz_matrix.test.sql`). Those two are the G6 "pgTAP RLS suite"; any `not ok` fails the
   drill. It writes the evidence JSON and stops the stack with `--no-backup`.
3. `ops/restore-drill/run.sh --dump <archive> --identity <break-glass identity file> --expect-sha256 <digest> --decrypt-only`
   proves the break-glass key opens the archive.
4. Delete the archive, the plaintext and the identity file copies. Keep only the evidence JSON
   (`npx tsx ops/restore-drill/check-evidence.ts <evidence>` checks it: every check green, RPO and RTO within target,
   counts only).

## 4. Record

The evidence JSON has the RPO (`rpo_seconds`: drill start minus dump start, so the age of the dump; 12 h or less) and
the RTO (`rto_seconds`: drill start, i.e. decrypt, to checks green; 4 h or less). Note the download time from step 1
separately; the gate values are the tool's. Paste into
`.planning/phases/15-production-readiness-uat-launch/15-VERIFICATION.md` (by the tool's output, not retyped).

```
dump run id / archive sha256: <id> / <digest>
checksum matched: yes/no
row counts match manifest: yes/no
pgTAP RLS suite: pass/fail, <n> tests
RPO (h) / RTO (min): <n> / <n>
plaintext deleted: yes/no
```

## 5. Failure handling

A failure is a defect, not a retry: keep the evidence JSON, open an incident (Sev 2), fix, take a new dump, repeat. If
the checksum mismatches, do not decrypt; treat as possible tampering (Sev 1 per `incident.md`).

## 6. Local rehearsal (Claude)

`node scripts/ops/restore-drill.mjs --local --target-workdir <dir outside the repo> --init-target --target-offset <n>
--start-target --evidence <file>` dumps the primary local stack (synthetic data), restores into a second local stack, checks
every table's row count, runs the whole pgTAP suite (`supabase/tests/database`) on the restored database and records RPO
and RTO from its own timestamps (`docs/ops/backup-restore.md` §9). The nightly `restore-drill` job runs it through
`tests/ops/restore-drill.spec.ts`. It proves the dump/restore path and the RLS suite on a restored database; it is not a
substitute for section 3 (no production archive, no age, no download).

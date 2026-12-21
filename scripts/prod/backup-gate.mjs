#!/usr/bin/env node
/**
 * Production fresh-backup precondition: HOOK ONLY, NOT A GATE YET (environments plan C5; marker BACKUP-GATE-TODO).
 *
 * FT-02 requires a fresh dump before every production migration. The backup storage is not decided yet (PO decision
 * D6, 2026-12-21: no AWS; Google Cloud Storage asia-south1 in a separate GCP project), so the backup job
 * (plan item C9) and the `ops.backup_runs` read this gate needs do not exist. Until C9 lands, `production.yml` calls
 * this hook before `db push`: it prints a warning on the run and in the job summary and exits 0, so the PO sees on
 * every approved migration that no backup was proven.
 *
 * C9 replaces the body with the real check: the newest `ops.backup_runs` row for production is `ok` and younger than
 * {@link MAX_BACKUP_AGE_HOURS} (read with the read-only role and a select grant on that table), skipped only on the
 * first run of an empty database. `scripts/prod/check-readiness.mjs` fails while {@link BACKUP_GATE_IMPLEMENTED} is
 * false, so production cannot be declared ready for real patients with this hook in place.
 *
 * Usage: node scripts/prod/backup-gate.mjs        Exit 0 (hook; warns), 2 = usage.
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** Flipped to true by C9 together with the real check; check-readiness.mjs reads it. */
export const BACKUP_GATE_IMPLEMENTED = false;
export const MAX_BACKUP_AGE_HOURS = 2;
export const MARKER = "BACKUP-GATE-TODO";

export function backupGateLines(firstRun) {
  if (firstRun) return [`backup-gate: first run on an empty database: nothing to back up (${MARKER})`];
  return [
    `::warning title=No fresh-backup gate (${MARKER})::production backups are not built yet (C9 not built; D6 storage: Google Cloud Storage asia-south1). This migration runs WITHOUT a proven fresh dump. Production must hold no real patient data until C9 replaces this hook.`,
  ];
}

function main() {
  if (process.argv.length > 2) {
    console.error("usage: node scripts/prod/backup-gate.mjs");
    return 2;
  }
  const firstRun = process.env.FIRST_RUN === "true";
  for (const line of backupGateLines(firstRun)) console.log(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary && !firstRun) {
    fs.appendFileSync(summary, `### Fresh-backup gate\n\n**Not built yet (${MARKER}).** No dump was proven before this migration (C9, decision D6).\n\n`);
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}

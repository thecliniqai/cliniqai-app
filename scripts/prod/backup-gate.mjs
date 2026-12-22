#!/usr/bin/env node
/**
 * Production fresh-backup gate (environments plan C5 + C9; FT-02; PO decision D6 2026-12-21: backups in Google Cloud
 * Storage asia-south1, made by the Cloud Run job of ops/backup/production/, never on a GitHub runner).
 *
 * FT-02 requires a fresh dump before every production migration. The `migrate` job of `production.yml` cannot reach
 * Google Cloud, so it checks the record the backup job writes into the production database: the newest
 * `ops.backup_runs` row for `production` must be `ok` and must have started less than {@link MAX_BACKUP_AGE_HOURS} hours
 * ago. Read with the read-only role (`PRODUCTION_DB_URL_RO`, `clinicos_drift_ro`) through `ops.backup_freshness(text)`
 * (migration 000214: status and times only; EXECUTE granted by docs/runbooks/production-bootstrap.sql block 4), in one
 * read-only transaction, after scripts/staging/target-guard.mjs accepted the URL as the production project.
 *
 * Not fresh -> exit 1 and the migration does not run. The fix is a backup now: the PO runs
 * `PROJECT_ID=<backup project> ops/backup/production/setup.sh run` in Cloud Shell (or the one-line
 * `gcloud run jobs execute clinicos-backup --region asia-south1 --wait`), then re-runs the workflow
 * (docs/runbooks/production-migrate.md §5). A scheduled run (02:00 / 14:00 IST) younger than 2 hours also passes.
 *
 * `FIRST_RUN=true` (the first migration of the new, empty project): skipped, nothing to back up yet and the read-only
 * role does not exist. `--advisory` (the `plan` job, before the PO approves `production`): the same check, reported as
 * a notice or warning, always exit 0, so the PO knows before approving whether a backup is needed.
 *
 * Usage: node scripts/prod/backup-gate.mjs [--advisory]
 * Exit 0 = fresh (or first run, or advisory), 1 = not fresh, 2 = refused / usage / could not read.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { pgEnv } from "../staging/schema-drift.mjs";
import { canonicalDbUrl, redactUrl, targetProblems } from "../staging/target-guard.mjs";

/** check-readiness.mjs reads it: the gate is built (C9), not the BACKUP-GATE-TODO hook. */
export const BACKUP_GATE_IMPLEMENTED = true;
export const MAX_BACKUP_AGE_HOURS = 2;
export const URL_VAR = "PRODUCTION_DB_URL_RO";
export const FRESHNESS_SQL = "select status || '|' || age_seconds::text from ops.backup_freshness('production')";
export const RUN_BACKUP_HINT =
  "run a production backup now: Cloud Shell `gcloud run jobs execute clinicos-backup --region asia-south1 --wait` in the backup project (or `ops/backup/production/setup.sh run`), then re-run this workflow";

/** psql arguments: one read-only transaction, unaligned tuples only, no connection data. */
export function gatePsqlArgs() {
  return ["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", FRESHNESS_SQL, "-c", "rollback"];
}

/**
 * The verdict for the psql output of {@link FRESHNESS_SQL}: zero or one `<status>|<age seconds>` line.
 * @param {string} stdout
 * @param {number} [maxAgeHours]
 * @returns {{ fresh: boolean, reason: string }}
 */
export function judgeFreshness(stdout, maxAgeHours = MAX_BACKUP_AGE_HOURS) {
  const lines = String(stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { fresh: false, reason: "no production backup is recorded in ops.backup_runs" };
  if (lines.length > 1) return { fresh: false, reason: "ops.backup_freshness returned more than one row" };
  const m = /^(ok|failed)\|(-?[0-9]+)$/.exec(lines[0]);
  if (!m) return { fresh: false, reason: "ops.backup_freshness returned an unexpected row" };
  const [, status, ageText] = m;
  const age = Number(ageText);
  const ageText2 = formatAge(age);
  if (status !== "ok") return { fresh: false, reason: `the newest production backup FAILED (started ${ageText2} ago)` };
  if (age < -300) return { fresh: false, reason: "the newest production backup starts in the future (clock skew?)" };
  if (age >= maxAgeHours * 3600) {
    return { fresh: false, reason: `the newest production backup is ${ageText2} old (limit ${maxAgeHours} h)` };
  }
  return { fresh: true, reason: `the newest production backup is ok and ${ageText2} old (limit ${maxAgeHours} h)` };
}

function formatAge(seconds) {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const min = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${min} min` : `${min} min`;
}

/**
 * @param {{ vars?: Record<string, string | undefined>, advisory?: boolean, spawnImpl?: typeof spawnSync,
 *   summaryFile?: string }} [options]
 * @returns {{ exitCode: number, lines: string[] }}
 */
export function runBackupGate({ vars = process.env, advisory = false, spawnImpl = spawnSync, summaryFile } = {}) {
  const summary = (md) => {
    if (summaryFile) fs.appendFileSync(summaryFile, `### Fresh-backup gate\n\n${md}\n\n`);
  };
  if (vars.FIRST_RUN === "true") {
    summary("First run on an empty database: skipped (nothing to back up yet).");
    return { exitCode: 0, lines: ["backup-gate: first run on an empty database: skipped (nothing to back up yet)"] };
  }
  // Advisory failures never fail the plan job; the migrate job enforces.
  const fail = (code, line, md) => {
    summary(md);
    if (advisory) return { exitCode: 0, lines: [`::warning title=Fresh-backup gate::${line}`] };
    return { exitCode: code, lines: [`::error title=Fresh-backup gate::${line}`] };
  };

  const problems = targetProblems({ environment: "production", urlVar: URL_VAR, vars, kind: "db" });
  if (problems.length) {
    return fail(2, `REFUSED ${URL_VAR}: ${problems.join("; ")}`, `**Refused:** ${URL_VAR} is not the production project's read-only URL.`);
  }
  const url = vars[URL_VAR];
  const target = canonicalDbUrl(url);
  const r = spawnImpl("psql", gatePsqlArgs(), {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    // Only PATH and the PG* variables reach psql (no other secret of the job's environment).
    env: { PATH: vars.PATH ?? process.env.PATH ?? "", ...pgEnv(target) },
  });
  if (r.error || r.status !== 0) {
    const stderr = redactUrl(redactUrl(String(r.stderr ?? ""), url), target).trim().split("\n")[0] ?? "";
    return fail(
      2,
      `reading ops.backup_freshness failed (exit ${r.status}); does clinicos_drift_ro hold the bootstrap grant (production-bootstrap.sql block 4)?${stderr ? ` ${stderr}` : ""}`,
      "**Could not read** the backup record with the read-only role (see the job log).",
    );
  }
  const verdict = judgeFreshness(String(r.stdout ?? ""));
  if (!verdict.fresh) {
    return fail(1, `${verdict.reason}: ${RUN_BACKUP_HINT}`, `**Not fresh:** ${verdict.reason}. ${RUN_BACKUP_HINT}.`);
  }
  summary(`**Fresh:** ${verdict.reason}.`);
  return { exitCode: 0, lines: [`backup-gate: ${verdict.reason}`] };
}

function main(argv) {
  const advisory = argv.includes("--advisory");
  if (argv.some((a) => a !== "--advisory")) {
    console.error("usage: node scripts/prod/backup-gate.mjs [--advisory]");
    return 2;
  }
  const { exitCode, lines } = runBackupGate({ advisory, summaryFile: process.env.GITHUB_STEP_SUMMARY || undefined });
  // stdout: the runner reads ::error / ::warning workflow commands there.
  for (const line of lines) console.log(line);
  return exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2)));
}

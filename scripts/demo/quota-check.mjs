#!/usr/bin/env node
/**
 * Demo database size check (environments plan C6/F; PO decision 2026-12-21). The demo project runs on the Supabase Free
 * plan in its own organisation, and demo has email off, so the in-app quota email (`docs/runbooks/jobs.md` §13) cannot
 * reach anyone. After each reset `demo.yml` runs this script: it reads the database size with the read-only role
 * (`pg_database_size(current_database())` needs only CONNECT, which `clinicos_drift_ro` has) and fails the run at the
 * critical level, so the failed-run issue (`demo-alert.yml`) tells the PO before the free plan restricts the project.
 *
 *   1. the target guard (`--env demo`): `DEMO_DB_URL_RO` must be the demo project (`SUPABASE_PROJECT_REF_DEMO`), never
 *      staging's or production's, and on a runner the job's branch is main (or feature/v2 for the scheduled reset);
 *   2. `psql` in one read-only transaction, connection from `PG*` variables only (no URL or password in argv);
 *   3. the size against the Free plan limit (500 MB, decimal, as `ops.quota_limits` seeds it): warning at 60 %, critical
 *      at 70 % (the levels of `ops.quota_level`). Bytes and the level only; no row of any table is read.
 *
 * Usage: node scripts/demo/quota-check.mjs
 * Exit 0 = below critical (a warning is printed at 60 %), 1 = critical, 2 = refused or the size could not be read.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { pgEnv } from "../staging/schema-drift.mjs";
import { canonicalDbUrl, redactUrl, targetProblems } from "../staging/target-guard.mjs";

export const DB_URL_VAR = "DEMO_DB_URL_RO";
/** Supabase Free plan database size, decimal bytes (`ops.quota_limits` 'free' 'db_bytes'). */
export const FREE_DB_BYTES = 500_000_000;
export const WARN_RATIO = 0.6;
export const CRITICAL_RATIO = 0.7;
export const SIZE_SQL = "select pg_catalog.pg_database_size(pg_catalog.current_database())";

/** The level of `bytes` against `limit`. */
export function sizeLevel(bytes, limit = FREE_DB_BYTES) {
  if (bytes >= limit * CRITICAL_RATIO) return "critical";
  if (bytes >= limit * WARN_RATIO) return "warning";
  return "ok";
}

/**
 * @param {{ vars?: Record<string, string | undefined>, summaryFile?: string, spawnImpl?: typeof spawnSync }} [options]
 * @returns {{ exitCode: number, lines: string[] }}
 */
export function runQuotaCheck({ vars = process.env, summaryFile, spawnImpl = spawnSync } = {}) {
  const problems = targetProblems({ environment: "demo", urlVar: DB_URL_VAR, vars, kind: "db" });
  if (problems.length) return { exitCode: 2, lines: problems.map((p) => `quota-check: REFUSED ${DB_URL_VAR}: ${p}`) };
  const url = vars[DB_URL_VAR];
  const target = canonicalDbUrl(url);
  const r = spawnImpl("psql", ["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", SIZE_SQL, "-c", "rollback"], {
    encoding: "utf8",
    env: { PATH: vars.PATH ?? process.env.PATH ?? "", ...pgEnv(target) },
  });
  if (r.error || r.status !== 0) {
    const stderr = redactUrl(redactUrl(String(r.stderr ?? ""), url), target).trim();
    return { exitCode: 2, lines: [`quota-check: reading the database size failed (exit ${r.status})`, ...(stderr ? [stderr] : [])] };
  }
  const out = String(r.stdout ?? "").trim();
  if (!/^[0-9]{1,15}$/.test(out)) return { exitCode: 2, lines: ["quota-check: the database size is not a number"] };
  const bytes = Number(out);
  const level = sizeLevel(bytes);
  const pct = ((bytes / FREE_DB_BYTES) * 100).toFixed(1);
  const line = `quota-check: demo database ${bytes} bytes = ${pct} % of the Free plan's ${FREE_DB_BYTES} (level ${level})`;
  const lines = [line];
  if (level === "warning") lines.push(`::warning::demo database at ${pct} % of the Free plan limit (critical at ${CRITICAL_RATIO * 100} %)`);
  if (level === "critical") lines.push(`quota-check: CRITICAL: at or above ${CRITICAL_RATIO * 100} %; shrink the demo data or move the demo organisation to a paid plan`);
  if (summaryFile) fs.appendFileSync(summaryFile, `### Demo database size\n\n${bytes} bytes, ${pct} % of the Free plan limit: **${level}**\n\n`);
  return { exitCode: level === "critical" ? 1 : 0, lines };
}

function main() {
  if (process.argv.length > 2) {
    console.error("usage: node scripts/demo/quota-check.mjs");
    return 2;
  }
  const { exitCode, lines } = runQuotaCheck({ summaryFile: process.env.GITHUB_STEP_SUMMARY || undefined });
  for (const l of lines) (exitCode === 0 ? console.log : console.error)(l);
  return exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}

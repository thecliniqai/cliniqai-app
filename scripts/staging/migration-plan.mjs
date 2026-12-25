#!/usr/bin/env node
/**
 * Staging migration plan (V2-04 04-00, review A L-5; ruling R-47; threat T-04-26). The `plan` job of `staging.yml`
 * runs it in Environment `staging-readonly` (no reviewer) before `migrate`, which `needs: plan` and waits for the PO's
 * approval of Environment `staging`: the reviewer sees what will be applied before approving, instead of a dry run
 * that only prints after the approval.
 *
 *   1. `target-guard`: `STAGING_DB_URL_RO` must be the staging project (`SUPABASE_PROJECT_REF_STAGING`); loopback, IP
 *      literals, other projects and re-targeting query parameters are refused before anything runs.
 *   2. `psql` (connection as `PG*` variables from the canonical URL, TLS required; no URL or password on its command
 *      line) reads `supabase_migrations.schema_migrations.version` in one read-only transaction. The read-only role
 *      `clinicos_drift_ro` needs `usage` on that schema and `select` on that table (docs/runbooks/staging.md §3, PO
 *      action 04-P16); it holds no other grant.
 *   3. The versions are compared with `supabase/migrations/<version>_<name>.sql` (the CLI's own file rule). Pending
 *      file names and the count go to stdout and, on a runner, to the job summary (`GITHUB_STEP_SUMMARY`). File names
 *      only: no SQL, no URL, no row of any table.
 *
 * Agents never run `supabase db push` (CLAUDE.md), so the plan is this testable script, not the CLI's dry run; the
 * `migrate` job keeps `db push --dry-run` as a second listing.
 *
 * Environments plan C3/C5/C6 (PO decision 2026-12-21): `--env production|demo` reads `<ENV>_DB_URL_RO` and checks it
 * with the generalised target guard (the env's ref, the other environments' refs, and on a runner the job's branch).
 * The first migration of a new, empty project cannot use the read-only role (it does not exist yet):
 *   - `--first-run` lists every file as pending without any connection (the `plan` job, no secret);
 *   - `--expect-empty --var <ENV>_DB_URL` (the approved `migrate` job, owner URL, before `db push`) refuses unless the
 *     database is a fresh project: no table in `public` and no applied migration in the history table (absent or
 *     empty). So a first-run migrate can never be pointed at a database that already holds an application.
 *
 * PO 2026-12-25 (review of PR #111): two files with one version number are drift (the history holds the number once, so the
 * CLI would silently never apply the second). On a runner the summary names the commit (`GITHUB_SHA`), the step output
 * `pending` holds the count (written only when the plan is good), and for production and demo the plan prints the exact
 * value to type into `confirm` to start a write task.
 *
 * Usage: node scripts/staging/migration-plan.mjs [--env staging|production|demo] [--first-run | --expect-empty --var <NAME>]
 * Exit 0 = plan listed (0 or more pending) / database empty, 1 = history drift (an applied version without a file, two
 * files with one version, or a pending file older than the newest applied one, which `db push` refuses) / database not empty, 2 = refused, usage,
 * or the history could not be read.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pgEnv } from "./schema-drift.mjs";
import { ENVIRONMENTS, canonicalDbUrl, redactUrl, targetProblems } from "./target-guard.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DB_URL_VAR = "STAGING_DB_URL_RO";
/** C3: the read-only URL variable of each environment's `plan` job. */
export const RO_URL_VARS = Object.freeze({ staging: "STAGING_DB_URL_RO", production: "PRODUCTION_DB_URL_RO", demo: "DEMO_DB_URL_RO" });
/** `--expect-empty`: tables in `public` and whether the history table exists, in one row (`<count>|<t|f>`). */
export const EMPTY_PROBE_SQL =
  "select (select count(*) from pg_catalog.pg_tables where schemaname = 'public')::text || '|' || (pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null)::text";
export const HISTORY_COUNT_SQL = "select count(*) from supabase_migrations.schema_migrations";
export const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase/migrations");
/** The Supabase CLI's migration file rule: `<digits>_<name>.sql`. */
const MIGRATION_FILE = /^([0-9]+)_.*\.sql$/;
const VERSION = /^[0-9]+$/;
export const HISTORY_SQL = "select version from supabase_migrations.schema_migrations order by version";

/** The `psql` arguments: one read-only transaction, unaligned tuples only, no connection data. */
export function planPsqlArgs(sql = HISTORY_SQL) {
  return ["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", sql, "-c", "rollback"];
}

/** `{ version, file }` for every migration file in `dir`, sorted by version. */
export function localMigrations(dir = MIGRATIONS_DIR) {
  return fs
    .readdirSync(dir)
    .map((file) => ({ file, m: MIGRATION_FILE.exec(file) }))
    .filter(({ m }) => m)
    .map(({ file, m }) => ({ version: m[1], file }))
    .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

/** The files that share a version number with another file: the history records a number once, so one never applies. */
export function duplicateVersions(files) {
  return files.filter((f) => files.some((o) => o !== f && BigInt(o.version) === BigInt(f.version)));
}

/** The commit this run is about, and for a hand-started environment the value its write tasks need in `confirm`. */
function commitLines(environment, vars) {
  const sha = vars.GITHUB_SHA ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) return [];
  if (environment === "staging") return [`Commit: \`${sha}\``];
  return [`Commit: \`${sha}\``, `To start a write task, run the workflow again from \`main\` and type this into **confirm**: \`${sha}\``];
}

/**
 * Compares the applied versions with the files.
 * @param {string[]} applied
 * @param {{ version: string, file: string }[]} files
 */
export function comparePlan(applied, files) {
  const appliedSet = new Set(applied);
  const fileVersions = new Set(files.map((f) => f.version));
  const pending = files.filter((f) => !appliedSet.has(f.version));
  const unknown = [...appliedSet].filter((v) => !fileVersions.has(v)).sort();
  const newestApplied = [...appliedSet].filter((v) => fileVersions.has(v)).sort().at(-1);
  const outOfOrder = newestApplied === undefined ? [] : pending.filter((f) => f.version < newestApplied);
  return { pending, unknown, outOfOrder, duplicates: duplicateVersions(files) };
}

/**
 * @param {{ vars?: Record<string, string | undefined>, migrationsDir?: string, summaryFile?: string, outputFile?: string,
 *   spawnImpl?: (cmd: string, args: string[], opts: object) => { status: number | null, stdout: string, stderr: string, error?: Error },
 *   environment?: string, mode?: "plan" | "first-run" | "expect-empty", urlVar?: string }} [options]
 * @returns {{ exitCode: number, lines: string[] }}
 */
export function runMigrationPlan({
  vars = process.env,
  migrationsDir = MIGRATIONS_DIR,
  summaryFile,
  outputFile,
  spawnImpl = spawnSync,
  environment = "staging",
  mode = "plan",
  urlVar,
} = {}) {
  const title = `${environment[0].toUpperCase()}${environment.slice(1)} migration plan`;
  if (mode === "first-run") {
    // No connection: the read-only role does not exist on a new project yet. `migrate --expect-empty` checks the target.
    const files = localMigrations(migrationsDir);
    const twice = duplicateVersions(files);
    if (twice.length) return { exitCode: 1, lines: [`migration-plan: DRIFT files with the same version number: ${twice.map((f) => f.file).join(", ")}`] };
    const lines = [
      `migration-plan: FIRST RUN on ${environment}: the history is not read; every file is pending (${files.length}); migrate refuses unless the database is empty`,
      ...files.map((f) => `migration-plan: pending ${f.file}`),
      ...commitLines(environment, vars).map((l) => `migration-plan: ${l.replace(/[`*]/g, "")}`),
    ];
    if (outputFile) fs.appendFileSync(outputFile, `pending=${files.length}\n`);
    if (summaryFile) {
      fs.appendFileSync(summaryFile, [`### ${title} (first run)`, "", `${files.length} pending: every file (the history is not read on a first run)`, "", ...commitLines(environment, vars).flatMap((l) => [l, ""]), ""].join("\n"));
    }
    return { exitCode: 0, lines };
  }
  const name = urlVar ?? RO_URL_VARS[environment];
  const problems = targetProblems({ environment, urlVar: name, vars, kind: "db" });
  if (problems.length) return { exitCode: 2, lines: problems.map((p) => `migration-plan: REFUSED ${name}: ${p}`) };

  const url = vars[name];
  const target = canonicalDbUrl(url);
  const redact = (text) => redactUrl(redactUrl(text, url), target);
  const psql = (sql) =>
    spawnImpl("psql", planPsqlArgs(sql), {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      // Only PATH and the PG* variables reach psql (no other secret of the job's environment).
      env: { PATH: vars.PATH ?? process.env.PATH ?? "", ...pgEnv(target) },
    });
  const failed = (r, what) => {
    const stderr = redact(String(r.stderr ?? "")).trim();
    return { exitCode: 2, lines: [`migration-plan: ${what} failed (exit ${r.status})`, ...(stderr ? [stderr] : [])] };
  };

  if (mode === "expect-empty") {
    const probe = psql(EMPTY_PROBE_SQL);
    if (probe.error || probe.status !== 0) return failed(probe, "reading the catalogue");
    const m = /^([0-9]+)\|(true|false)$/.exec(String(probe.stdout ?? "").trim());
    if (!m) return { exitCode: 2, lines: ["migration-plan: the catalogue probe returned an unexpected row"] };
    const tables = Number(m[1]);
    let applied = 0;
    if (m[2] === "true") {
      const count = psql(HISTORY_COUNT_SQL);
      if (count.error || count.status !== 0) return failed(count, "counting supabase_migrations.schema_migrations");
      applied = Number(String(count.stdout ?? "").trim());
      if (!Number.isInteger(applied)) return { exitCode: 2, lines: ["migration-plan: the history count is not a number"] };
    }
    if (tables > 0 || applied > 0) {
      return {
        exitCode: 1,
        lines: [`migration-plan: NOT EMPTY ${environment}: ${tables} table(s) in public, ${applied} applied migration(s); a first run needs a new, empty project (run again without first_run)`],
      };
    }
    return { exitCode: 0, lines: [`migration-plan: ${environment} is empty (no table in public, no applied migration): first run allowed`] };
  }

  const r = psql(HISTORY_SQL);
  if (r.error || r.status !== 0) {
    const stderr = redact(String(r.stderr ?? "")).trim();
    return {
      exitCode: 2,
      lines: [
        `migration-plan: reading supabase_migrations.schema_migrations failed (exit ${r.status}); does clinicos_drift_ro hold the 04-P16 grant?`,
        ...(stderr ? [stderr] : []),
      ],
    };
  }
  const rows = String(r.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const bad = rows.filter((v) => !VERSION.test(v));
  if (bad.length) return { exitCode: 2, lines: [`migration-plan: the history returned ${bad.length} row(s) that are not a version number`] };

  const files = localMigrations(migrationsDir);
  const { pending, unknown, outOfOrder, duplicates } = comparePlan(rows, files);
  const lines = [`migration-plan: ${rows.length} applied on ${environment}, ${files.length} file(s) in supabase/migrations, ${pending.length} pending`];
  for (const f of pending) lines.push(`migration-plan: pending ${f.file}`);
  let exitCode = 0;
  if (unknown.length) {
    exitCode = 1;
    lines.push(`migration-plan: DRIFT ${unknown.length} applied version(s) with no file: ${unknown.join(", ")} (applied outside supabase/migrations)`);
  }
  if (duplicates.length) {
    exitCode = 1;
    lines.push(`migration-plan: DRIFT files with the same version number (only one would ever be applied): ${duplicates.map((f) => f.file).join(", ")}`);
  }
  if (outOfOrder.length) {
    exitCode = 1;
    lines.push(
      `migration-plan: DRIFT ${outOfOrder.length} pending file(s) older than the newest applied version (db push refuses them): ${outOfOrder.map((f) => f.file).join(", ")}`,
    );
  }

  const commit = exitCode === 0 ? commitLines(environment, vars) : [];
  for (const l of commit) lines.push(`migration-plan: ${l.replace(/[`*]/g, "")}`);
  // Written only for a good plan: a job that needs `pending` = 0 refuses an empty value.
  if (outputFile && exitCode === 0) fs.appendFileSync(outputFile, `pending=${pending.length}\n`);
  if (summaryFile) {
    const md = [
      `### ${title}`,
      "",
      `${pending.length} pending (${rows.length} applied, ${files.length} files)${exitCode ? " - **history drift, see the job log**" : ""}`,
      "",
      ...pending.map((f) => `- \`${f.file}\``),
      "",
      ...commit.flatMap((l) => [l, ""]),
    ].join("\n");
    fs.appendFileSync(summaryFile, md);
  }
  return { exitCode, lines };
}

const USAGE = "usage: node scripts/staging/migration-plan.mjs [--env staging|production|demo] [--first-run | --expect-empty --var <NAME>]";

/** Parsed arguments, or null on a usage error. */
export function parsePlanArgs(argv) {
  const out = { environment: "staging", mode: "plan", urlVar: undefined };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seen.has(a)) return null;
    seen.add(a);
    if (a === "--env") out.environment = argv[++i];
    else if (a === "--var") out.urlVar = argv[++i];
    else if (a === "--first-run") out.mode = out.mode === "plan" ? "first-run" : "both";
    else if (a === "--expect-empty") out.mode = out.mode === "plan" ? "expect-empty" : "both";
    else return null;
  }
  if (!ENVIRONMENTS.includes(out.environment) || out.mode === "both") return null;
  if (out.urlVar !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(out.urlVar)) return null;
  // --expect-empty reads with the owner URL, named explicitly; the plan reads the env's read-only URL only.
  if ((out.mode === "expect-empty") !== (out.urlVar !== undefined)) return null;
  return out;
}

function main() {
  const args = parsePlanArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  const { exitCode, lines } = runMigrationPlan({ ...args, summaryFile: process.env.GITHUB_STEP_SUMMARY || undefined, outputFile: process.env.GITHUB_OUTPUT || undefined });
  for (const line of lines) (exitCode === 0 ? console.log : console.error)(line);
  return exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}

#!/usr/bin/env node
/**
 * Local restore drill (V2-15 plan 15-04 step 1; roadmap §17.1 G6 "restore drill ... pgTAP RLS suite green, RPO and RTO
 * recorded"; FT-02, P0-16b). Synthetic data only, loopback only.
 *
 *   1. dumps the SOURCE local stack (a Supabase workdir, default this repository) with the pinned Supabase CLI, the same
 *      files and exclusions as ops/backup/backup.sh (roles, schema, data without cron/net queues and vector tables,
 *      migration history, storage and realtime policies);
 *   2. restores them into the TARGET local stack (a second Supabase workdir with its own project id and ports, empty:
 *      no table in `public`, no migration history) through ops/restore-drill/sql-guard.ts and psql in restricted mode
 *      (ops/bin/psql-restricted.sh), in the order ops/restore-drill/run.sh uses;
 *   3. re-creates the pg_cron schedules with ops.ensure_schedules() (as a real restore does; cron.job is not dumped) and
 *      verifies every dumped table's row count in the target;
 *   4. runs the pgTAP suite (default supabase/tests/database: the authorisation matrix and every RLS test) on the
 *      restored database with `supabase test db --local --workdir <target>`;
 *   5. records RPO and RTO from the tool's own timestamps and writes a counts-only evidence JSON.
 *
 * It refuses (exit 2, before any dump) any target or source whose database is not on a loopback address, a target that
 * is the source (same workdir, same project id or same database port), a target on the primary stack's default port
 * 54322, a target that is not empty, and every flag it does not know (`--db-url`, `--linked`, `--project-ref` named).
 *
 * Usage:
 *   node scripts/ops/restore-drill.mjs --local --target-workdir <dir> [--source-workdir <dir>]
 *        [--init-target --target-offset <n> [--target-project-id <id>]] [--start-target]
 *        [--pgtap <repo-relative dir or .sql file>] [--evidence <file.json>]
 *
 *   --init-target      writes <target-workdir>/supabase/config.toml from ops/restore-drill/supabase/config.toml with the
 *                      given project id (default clinicos-restore) and every port at its 543xx base + <offset>
 *   --start-target     starts the target stack first (db, auth, storage, realtime only) and stops it with --no-backup at
 *                      the end, whatever happened (no restored data outlives the drill)
 *
 * Exit: 0 drill passed (evidence written); 1 a step or check failed; 2 usage or a refusal.
 * Output: step names, counts and timings only; never a URL, key or password (status values are captured, not printed).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DRILL_CONFIG = "ops/restore-drill/supabase/config.toml";
export const DEFAULT_PGTAP = "supabase/tests/database";
export const DEFAULT_TARGET_PROJECT_ID = "clinicos-restore";
export const PRIMARY_DEFAULT_DB_PORT = 54322;
export const TARGET_EXCLUDE = "studio,edge-runtime,logflare,vector,imgproxy,supavisor,kong,postgrest,mailpit,postgres-meta";
/** RPO 12 h (twice-daily dumps) and RTO 4 h, ruling R-4; the same targets as ops/restore-drill/check-evidence.ts. */
export const TARGETS = { rpo_seconds_max: 43200, rto_seconds_max: 14400 };
/** Base (offset 0) port of every port key in the drill config; a target gets base + offset. */
export const PORT_BASES = {
  "api.port": 54321,
  "db.port": 54322,
  "db.shadow_port": 54320,
  "db.pooler.port": 54329,
  "studio.port": 54323,
  "local_smtp.port": 54324,
  "inbucket.port": 54324,
  "analytics.port": 54327,
};

/**
 * Run first inside the restore transaction. A fresh Supabase project grants every new table, sequence and function in
 * `public` to anon, authenticated and service_role by default privileges (role postgres). clinicOS migrations removed
 * anon/authenticated from those defaults, and pg_dump re-creates default privileges only as GRANTs (after the tables) and
 * never revokes what the target already grants, so without this every restored public object would carry ALL for anon and
 * authenticated (found by the 15-04 drill: 6,326 pgTAP privilege assertions failed). The dump's own ALTER DEFAULT
 * PRIVILEGES lines, at its end, then re-create the source's defaults exactly.
 */
export const RESET_DEFAULT_PRIVILEGES = [
  "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role",
  "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role",
  "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role",
];

export class RefusalError extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (unit-tested in tests/ops/restore-drill-unit.spec.ts).
// ---------------------------------------------------------------------------------------------------------------------

const KNOWN_VALUE_FLAGS = ["--source-workdir", "--target-workdir", "--target-offset", "--target-project-id", "--pgtap", "--evidence"];
const KNOWN_BOOL_FLAGS = ["--local", "--init-target", "--start-target"];
const HOSTED_HINT = /^--?(db-url|linked|project-ref|remote|production|staging)\b/;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{2,39}$/;

/**
 * @param {string[]} argv
 * @returns {{ ok: true, opts: { local: boolean, sourceWorkdir: string, targetWorkdir: string, initTarget: boolean,
 *   targetOffset: number | null, targetProjectId: string, startTarget: boolean, pgtap: string, evidence: string | null } }
 *   | { ok: false, error: string }}
 */
export function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const seen = {};
  if (argv.some((a) => /postgres(ql)?:\/\//i.test(a))) {
    return { ok: false, error: "refusing a connection string: the drill reads both databases from local Supabase workdirs only" };
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (HOSTED_HINT.test(arg)) {
      return { ok: false, error: `refusing \`${arg}\`: the restore drill runs only between two local stacks (--local)` };
    }
    if (KNOWN_BOOL_FLAGS.includes(arg)) {
      seen[arg] = true;
      continue;
    }
    if (KNOWN_VALUE_FLAGS.includes(arg)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { ok: false, error: `${arg} needs a value` };
      seen[arg] = v;
      i++;
      continue;
    }
    return { ok: false, error: `unknown argument \`${arg}\`` };
  }
  if (seen["--local"] !== true) return { ok: false, error: "--local is required (the only mode: two local stacks, synthetic data)" };
  const targetWorkdir = seen["--target-workdir"];
  if (typeof targetWorkdir !== "string") return { ok: false, error: "--target-workdir is required" };
  const initTarget = seen["--init-target"] === true;
  let targetOffset = null;
  if (seen["--target-offset"] !== undefined) {
    const raw = String(seen["--target-offset"]);
    if (!/^[0-9]{1,5}$/.test(raw)) return { ok: false, error: "--target-offset must be a whole number" };
    targetOffset = Number(raw);
    const err = offsetError(targetOffset);
    if (err) return { ok: false, error: err };
  }
  if (initTarget && targetOffset === null) return { ok: false, error: "--init-target needs --target-offset" };
  if (!initTarget && targetOffset !== null) return { ok: false, error: "--target-offset is used only with --init-target" };
  const targetProjectId = typeof seen["--target-project-id"] === "string" ? seen["--target-project-id"] : DEFAULT_TARGET_PROJECT_ID;
  if (!PROJECT_ID.test(targetProjectId)) return { ok: false, error: "--target-project-id must be 3-40 of a-z, 0-9 and -" };
  const pgtap = typeof seen["--pgtap"] === "string" ? seen["--pgtap"] : DEFAULT_PGTAP;
  if (path.isAbsolute(pgtap) || pgtap.split(/[\\/]/).includes("..") || !/^supabase\/tests\//.test(pgtap)) {
    return { ok: false, error: "--pgtap must be a repository-relative path under supabase/tests/" };
  }
  return {
    ok: true,
    opts: {
      local: true,
      sourceWorkdir: typeof seen["--source-workdir"] === "string" ? seen["--source-workdir"] : ROOT,
      targetWorkdir,
      initTarget,
      targetOffset,
      targetProjectId,
      startTarget: seen["--start-target"] === true,
      pgtap,
      evidence: typeof seen["--evidence"] === "string" ? seen["--evidence"] : null,
    },
  };
}

/** @param {number} offset */
export function offsetError(offset) {
  if (!Number.isInteger(offset) || offset <= 0) return "--target-offset must be > 0 (offset 0 is the primary stack)";
  const max = Math.max(...Object.values(PORT_BASES)) + offset;
  if (max > 65535) return `--target-offset ${offset} puts a port above 65535`;
  return null;
}

/** Loopback or any-address forms, as ops/backup/backup.sh `is_local_host` (host.docker.internal is NOT accepted here). */
export function isLoopbackHost(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return h.split(".").every((o) => Number(o) <= 255);
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/**
 * Parses a Postgres URL and refuses anything that is not on a loopback host. Returns host and port only.
 * @param {string} url
 * @param {string} label "source" | "target"
 * @returns {{ host: string, port: number }}
 */
export function assertLoopbackDbUrl(url, label) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new RefusalError(`${label} database URL is not a URL`);
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") {
    throw new RefusalError(`${label} database URL must use the postgres or postgresql scheme`);
  }
  if (!isLoopbackHost(u.hostname)) {
    throw new RefusalError(`${label} database is not on a loopback host: the restore drill runs only between local stacks`);
  }
  const port = Number(u.port || "5432");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new RefusalError(`${label} database URL has no valid port`);
  return { host: u.hostname, port };
}

/**
 * Refuses a target that is (or could be) the source or the primary stack.
 * @param {{ workdir: string, projectId: string, port: number }} source
 * @param {{ workdir: string, projectId: string, port: number }} target
 */
export function assertDistinctStacks(source, target) {
  if (path.resolve(source.workdir) === path.resolve(target.workdir)) {
    throw new RefusalError("the target workdir is the source workdir: restore into a second stack");
  }
  if (source.projectId === target.projectId) throw new RefusalError("the target stack has the source's project id");
  if (source.port === target.port) throw new RefusalError("the target database port is the source's");
  if (target.port === PRIMARY_DEFAULT_DB_PORT) {
    throw new RefusalError(`refusing a target on port ${PRIMARY_DEFAULT_DB_PORT} (the primary stack's default)`);
  }
}

/**
 * The target's config.toml from the drill stack's config: project id replaced, every known port at base + offset,
 * auth.site_url pointed at the target API port. Comments are not kept (the file is generated, outside the repository).
 * @param {string} drillToml
 * @param {{ projectId: string, offset: number }} o
 */
export function deriveTargetConfig(drillToml, { projectId, offset }) {
  const err = offsetError(offset);
  if (err) throw new RefusalError(err);
  if (!PROJECT_ID.test(projectId)) throw new RefusalError("invalid target project id");
  /** @type {any} */
  const cfg = parseToml(drillToml);
  cfg.project_id = projectId;
  for (const [key, base] of Object.entries(PORT_BASES)) {
    const parts = key.split(".");
    let node = cfg;
    for (const p of parts.slice(0, -1)) node = node?.[p];
    const leaf = parts[parts.length - 1];
    if (node && typeof node === "object" && leaf in node) node[leaf] = base + offset;
  }
  if (cfg.auth && typeof cfg.auth === "object") cfg.auth.site_url = `http://127.0.0.1:${PORT_BASES["api.port"] + offset}`;
  if (cfg.db?.seed && typeof cfg.db.seed === "object") cfg.db.seed.enabled = false;
  return (
    "# Generated by scripts/ops/restore-drill.mjs --init-target (restore target stack; no migrations: the schema comes\n" +
    "# from the dump). Delete this workdir after the drill.\n" +
    stringifyToml(cfg) +
    "\n"
  );
}

/** project_id of a config.toml text. */
export function projectIdOf(tomlText) {
  /** @type {any} */
  const cfg = parseToml(tomlText);
  if (typeof cfg.project_id !== "string" || !cfg.project_id) throw new RefusalError("config.toml has no project_id");
  return cfg.project_id;
}

const TABLE_KEY = /^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$/;

/**
 * Row counts per table from a `pg_dump --data-only --use-copy` file: one data line per row between `COPY ... FROM
 * stdin;` and `\.` (the same rule as backup.sh's manifest). Tables whose name is not a plain lower-case identifier are
 * listed in `skipped` (the count query only takes validated names).
 * @param {string} sql
 * @returns {{ tables: Record<string, number>, skipped: string[] }}
 */
export function countCopyRows(sql) {
  /** @type {Record<string, number>} */
  const tables = {};
  const skipped = [];
  let current = null;
  let n = 0;
  for (const line of sql.split("\n")) {
    if (current === null) {
      const m = /^COPY ([^ ]+) /.exec(line);
      if (m) {
        current = m[1].replace(/"/g, "");
        n = 0;
      }
      continue;
    }
    if (line === "\\.") {
      if (TABLE_KEY.test(current)) tables[current] = (tables[current] ?? 0) + n;
      else skipped.push(current);
      current = null;
      continue;
    }
    n++;
  }
  if (current !== null) throw new Error(`unterminated COPY block for ${current}`);
  return { tables, skipped };
}

/** Comments out parameter grants to Supabase-managed roles (platform state; only a superuser may grant them), as run.sh. */
export function skipManagedParameterGrants(rolesSql) {
  const re =
    /^GRANT (SET|ALTER SYSTEM)( ?, ?(SET|ALTER SYSTEM))? ON PARAMETER .* TO "(anon|authenticated|authenticator|dashboard_user|pgbouncer|postgres|service_role|supabase_[a-z_]*|pgsodium_[a-z]*|pgtle_admin)"( WITH GRANT OPTION)?;$/;
  return rolesSql
    .split("\n")
    .map((l) => (re.test(l) ? `-- (managed by the platform) ${l}` : l))
    .join("\n");
}

/**
 * @param {Record<string, number>} expected counts from the dump
 * @param {Record<string, number>} restored counts read back from the target
 */
export function compareCounts(expected, restored) {
  const mismatches = [];
  let rows = 0;
  for (const [t, n] of Object.entries(expected).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    rows += n;
    if (!(t in restored)) mismatches.push({ table: t, expected: n, restored: null });
    else if (restored[t] !== n) mismatches.push({ table: t, expected: n, restored: restored[t] });
  }
  return { ok: mismatches.length === 0, tables: Object.keys(expected).length, rows, mismatches };
}

/** Parses `schema.table<TAB>count` lines (counts.sql output). */
export function parseCountsTsv(text) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [k, v] = line.split("\t");
    if (!TABLE_KEY.test(k) || !/^[0-9]+$/.test(v ?? "")) throw new Error("unexpected line in the restored counts");
    out[k] = Number(v);
  }
  return out;
}

/**
 * Summary of a pg_prove / `supabase test db --debug` TAP stream: `ok N` and `not ok N` lines (a `# TODO`/`# SKIP`
 * directive is counted apart and fails the gate like the CI lane), `1..N` plans, and the final `Result:` line.
 * @param {string} tap
 */
export function summarizeTap(tap) {
  let ok = 0;
  let notOk = 0;
  let skipped = 0;
  let plans = 0;
  let planned = 0;
  let result = null;
  let reported = null;
  for (const raw of tap.split("\n")) {
    const line = raw.replace(/^\s+/, "");
    // Numbered test lines only: pg_prove also prints a bare `ok` per file as its status line.
    if (/^not ok \d+/.test(line)) notOk++;
    else if (/^ok \d+/.test(line)) {
      if (/#\s*(skip|todo)\b/i.test(line)) skipped++;
      else ok++;
    } else if (/^1\.\.\d+/.test(line)) {
      plans++;
      planned += Number(/^1\.\.(\d+)/.exec(line)[1]);
    }
    const r = /^Result:\s*(PASS|FAIL)/.exec(line);
    if (r) result = r[1];
    const f = /^Files=\d+, Tests=(\d+)/.exec(line);
    if (f) reported = Number(f[1]);
  }
  // pg_prove's own summary (`Files=N, Tests=M`, `Result: PASS`) is the authority; when it is present the counted `ok`
  // lines must equal its total. Without a summary, every planned test must be ok.
  const passed =
    notOk === 0 &&
    skipped === 0 &&
    ok > 0 &&
    result !== "FAIL" &&
    (reported !== null ? result === "PASS" && ok === reported : ok === planned);
  return { ok, not_ok: notOk, skipped, plans, planned, reported, result, passed };
}

/**
 * RPO and RTO from the drill's own timestamps (ISO strings).
 *   RPO = restore start - dump start: the data a restore at that moment would lose (writes after the dump started).
 *   RTO = checks green - restore start: an empty target to a verified database (restore, counts, pgTAP).
 * @param {{ dumpStartedAt: string, dumpFinishedAt: string, restoreStartedAt: string, restoreFinishedAt: string,
 *   checksGreenAt: string }} t
 */
export function computeTimings(t) {
  const order = ["dumpStartedAt", "dumpFinishedAt", "restoreStartedAt", "restoreFinishedAt", "checksGreenAt"];
  const ms = order.map((k) => {
    const v = Date.parse(/** @type {any} */ (t)[k]);
    if (!Number.isFinite(v)) throw new Error(`timestamp ${k} is missing or invalid`);
    return v;
  });
  for (let i = 1; i < ms.length; i++) {
    if (ms[i] < ms[i - 1]) throw new Error(`timestamps out of order: ${order[i]} is before ${order[i - 1]}`);
  }
  const s = (a, b) => Math.round((ms[b] - ms[a]) / 1000);
  const rpo = s(0, 2);
  const rto = s(2, 4);
  return {
    dump_seconds: s(0, 1),
    restore_seconds: s(2, 3),
    verify_seconds: s(3, 4),
    rpo_seconds: rpo,
    rto_seconds: rto,
    within_targets: rpo <= TARGETS.rpo_seconds_max && rto <= TARGETS.rto_seconds_max,
  };
}

/**
 * Status values from `supabase status -o env` (KEY="value" lines).
 * @param {string} text
 */
export function parseStatusEnv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z0-9_]+)="(.*)"$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Removes anything URL-shaped from tool output before it is shown. */
export function redact(text) {
  return String(text).replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"']+/g, "<url redacted>");
}

// ---------------------------------------------------------------------------------------------------------------------
// The drill.
// ---------------------------------------------------------------------------------------------------------------------

const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * @param {string[]} argv
 * @param {{ root?: string, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown },
 *   run?: (cmd: string, args: string[], o?: { cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }) =>
 *   { status: number | null, stdout: string, stderr: string } }} [deps]
 * @returns {number}
 */
export function main(argv, deps = {}) {
  const { root = ROOT, stdout = process.stdout, stderr = process.stderr } = deps;
  const run =
    deps.run ??
    ((cmd, args, o = {}) => {
      const r = spawnSync(cmd, args, {
        cwd: o.cwd ?? root,
        env: o.env ?? process.env,
        encoding: "utf8",
        maxBuffer: 512 * 1024 * 1024,
        timeout: o.timeoutMs ?? 30 * 60 * 1000,
      });
      return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? String(r.error.message) : "") };
    });
  const log = (msg) => stdout.write(`${iso()} restore-drill.${msg}\n`);
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    stderr.write(`restore-drill: ${parsed.error}\n`);
    return 2;
  }
  const o = parsed.opts;
  const sourceWorkdir = path.resolve(o.sourceWorkdir);
  const targetWorkdir = path.resolve(o.targetWorkdir);
  const supabase = path.join(root, "node_modules/.bin/supabase");
  const bin = path.join(root, "ops/bin");
  let targetStarted = false;
  let work = null;

  const sb = (args, opts = {}) => run(supabase, args, { cwd: root, ...opts });
  const status = (workdir) => {
    const r = sb(["status", "--workdir", workdir, "-o", "env"], { timeoutMs: 120_000 });
    return r.status === 0 ? parseStatusEnv(r.stdout) : {};
  };
  const psql = (dbUrl, args, cwd) =>
    run(path.join(bin, "psql-restricted.sh"), ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse", ...args], {
      cwd: cwd ?? work,
      env: { ...process.env, PSQL_DB_URL: dbUrl, PSQL_MOUNT: work },
    });
  const failStep = (step, r) => {
    const detail = redact(`${r?.stderr ?? ""}`).split("\n").filter((l) => /ERROR|error|refus/i.test(l)).slice(0, 3).join("\n");
    stderr.write(`restore-drill: step ${step} failed${detail ? `\n${detail}` : ""}\n`);
    return 1;
  };

  try {
    // ---- refusals before anything runs -------------------------------------------------------------------------
    if (sourceWorkdir === targetWorkdir) throw new RefusalError("the target workdir is the source workdir: restore into a second stack");
    const sourceCfg = path.join(sourceWorkdir, "supabase/config.toml");
    if (!fs.existsSync(sourceCfg)) throw new RefusalError("the source workdir has no supabase/config.toml");
    const targetCfg = path.join(targetWorkdir, "supabase/config.toml");
    if (o.initTarget) {
      const rootReal = fs.realpathSync(root);
      const inside = (p) => p === rootReal || p.startsWith(rootReal + path.sep);
      if (inside(targetWorkdir)) throw new RefusalError("--init-target writes a workdir outside the repository only");
      fs.mkdirSync(path.join(targetWorkdir, "supabase"), { recursive: true });
      if (inside(fs.realpathSync(targetWorkdir))) {
        throw new RefusalError("--init-target writes a workdir outside the repository only");
      }
      const drill = fs.readFileSync(path.join(root, DRILL_CONFIG), "utf8");
      fs.writeFileSync(targetCfg, deriveTargetConfig(drill, { projectId: o.targetProjectId, offset: /** @type {number} */ (o.targetOffset) }));
      log(`init_target project=${o.targetProjectId} offset=${o.targetOffset}`);
    }
    if (!fs.existsSync(targetCfg)) throw new RefusalError("the target workdir has no supabase/config.toml (use --init-target)");
    if (fs.existsSync(path.join(targetWorkdir, "supabase/migrations"))) {
      throw new RefusalError("the target workdir has a migrations folder: the target's schema must come from the dump only");
    }
    const sourceProject = projectIdOf(fs.readFileSync(sourceCfg, "utf8"));
    const targetProject = projectIdOf(fs.readFileSync(targetCfg, "utf8"));
    if (sourceProject === targetProject) throw new RefusalError("the target stack has the source's project id");

    const src = status(sourceWorkdir);
    if (!src.DB_URL) throw new RefusalError("the source stack is not running (npx supabase start in the source workdir)");
    const srcDb = assertLoopbackDbUrl(src.DB_URL, "source");

    if (o.startTarget) {
      log(`target_start project=${targetProject}`);
      sb(["stop", "--workdir", targetWorkdir, "--no-backup"], { timeoutMs: 300_000 });
      targetStarted = true;
      const r = sb(["start", "--workdir", targetWorkdir, "-x", TARGET_EXCLUDE], { timeoutMs: 20 * 60 * 1000 });
      if (r.status !== 0) return failStep("target_start", r);
    }
    const tgt = status(targetWorkdir);
    if (!tgt.DB_URL) throw new RefusalError("the target stack is not running (pass --start-target, or start it)");
    const tgtDb = assertLoopbackDbUrl(tgt.DB_URL, "target");
    assertDistinctStacks(
      { workdir: sourceWorkdir, projectId: sourceProject, port: srcDb.port },
      { workdir: targetWorkdir, projectId: targetProject, port: tgtDb.port },
    );

    work = fs.mkdtempSync(path.join(os.tmpdir(), "restore-drill-"));
    fs.chmodSync(work, 0o700);
    const empty = psql(tgt.DB_URL, [
      "-At",
      "-c",
      "select (select count(*) from pg_catalog.pg_tables where schemaname = 'public')::text || ',' || (pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null)::text",
    ]);
    if (empty.status !== 0) return failStep("target_empty_check", empty);
    if (empty.stdout.trim() !== "0,false") throw new RefusalError("the target database is not empty (tables in public or a migration history)");

    // ---- 1. dump -------------------------------------------------------------------------------------------------
    const dumpStartedAt = iso();
    log(`dump source=${sourceProject}`);
    const dumpDir = path.join(work, "dump");
    fs.mkdirSync(dumpDir);
    const dumps = [
      ["roles.sql", ["--role-only"]],
      ["schema.sql", []],
      [
        "data.sql",
        ["--data-only", "--use-copy", "-x", "cron.job", "-x", "cron.job_run_details", "-x", "net.http_request_queue", "-x",
          "net._http_response", "-x", "storage.buckets_vectors", "-x", "storage.vector_indexes"],
      ],
      ["history_schema.sql", ["--schema", "supabase_migrations"]],
      ["history_data.sql", ["--data-only", "--use-copy", "--schema", "supabase_migrations"]],
    ];
    for (const [file, extra] of dumps) {
      const r = sb(["db", "dump", "--local", "--workdir", sourceWorkdir, "-f", path.join(dumpDir, file), ...extra]);
      if (r.status !== 0) return failStep(`dump_${file}`, r);
    }
    fs.writeFileSync(
      path.join(work, "storage_policies_query.sql"),
      `set search_path = '';
select format('create policy %I on %I.%I as %s for %s to %s%s%s;', policyname, schemaname, tablename, permissive, cmd,
  (select string_agg(case when r = 'public' then 'public' else quote_ident(r) end, ', ') from unnest(roles) r),
  coalesce(' using (' || qual || ')', ''), coalesce(' with check (' || with_check || ')', ''))
from pg_policies where schemaname in ('storage', 'realtime') order by schemaname, tablename, policyname;
`,
    );
    const pol = psql(src.DB_URL, ["-At", "-o", path.join(dumpDir, "storage_policies.sql"), "-f", path.join(work, "storage_policies_query.sql")]);
    if (pol.status !== 0) return failStep("dump_storage_policies", pol);
    const { tables: expected, skipped } = countCopyRows(fs.readFileSync(path.join(dumpDir, "data.sql"), "utf8"));
    const dumpFinishedAt = iso();
    log(`dumped tables=${Object.keys(expected).length} skipped_names=${skipped.length}`);

    // ---- 2. guard + restore --------------------------------------------------------------------------------------
    const restoreDir = path.join(work, "restore");
    const files = ["roles.sql", "schema.sql", "storage_policies.sql", "data.sql", "history_schema.sql", "history_data.sql"];
    const guard = run("npx", ["tsx", "ops/restore-drill/sql-guard.ts", "--emit-dir", restoreDir, ...files.map((f) => path.join(dumpDir, f))], { cwd: root });
    if (guard.status !== 0) return failStep("sql_guard", guard);
    fs.writeFileSync(
      path.join(restoreDir, "roles.restore.sql"),
      skipManagedParameterGrants(fs.readFileSync(path.join(restoreDir, "roles.sql"), "utf8")),
    );
    const restoreStartedAt = iso();
    log(`restore target=${targetProject}`);
    const restore = psql(
      tgt.DB_URL,
      ["--single-transaction", ...RESET_DEFAULT_PRIVILEGES.flatMap((q) => ["-c", q]), "-f", "roles.restore.sql", "-f", "schema.sql", "-f", "storage_policies.sql", "-c",
        "SET session_replication_role = replica", "-f", "data.sql"],
      restoreDir,
    );
    if (restore.status !== 0) return failStep("restore", restore);
    const history = psql(tgt.DB_URL, ["--single-transaction", "-f", "history_schema.sql", "-f", "history_data.sql"], restoreDir);
    if (history.status !== 0) return failStep("restore_history", history);
    const migrations = psql(tgt.DB_URL, ["-At", "-c", "select count(*) from supabase_migrations.schema_migrations"]);
    if (migrations.status !== 0) return failStep("migration_count", migrations);
    // The dump excludes cron.job by design; a real restore re-creates the schedules with ops.ensure_schedules()
    // (docs/runbooks/backup-restore.md §8 step 4, jobs-kick inactive). The drill does the same, so the suite's schedule
    // assertions test the restore procedure instead of being skipped.
    const schedules = psql(tgt.DB_URL, ["-At", "-c", "select ops.ensure_schedules()", "-c", "select count(*) from cron.job"]);
    if (schedules.status !== 0) return failStep("ensure_schedules", schedules);
    const scheduleCount = Number(schedules.stdout.trim().split("\n").pop());
    const restoreFinishedAt = iso();
    fs.rmSync(dumpDir, { recursive: true, force: true });

    // ---- 3. counts -------------------------------------------------------------------------------------------------
    fs.copyFileSync(path.join(root, "ops/restore-drill/counts.sql"), path.join(work, "counts.sql"));
    const counts = psql(tgt.DB_URL, ["-At", "-F", "\t", "-v", `tables=${JSON.stringify(Object.keys(expected).sort())}`, "-f", path.join(work, "counts.sql")]);
    if (counts.status !== 0) return failStep("counts", counts);
    const compare = compareCounts(expected, parseCountsTsv(counts.stdout));
    log(`counts tables=${compare.tables} rows=${compare.rows} mismatches=${compare.mismatches.length}`);

    // ---- 4. pgTAP suite on the restored database --------------------------------------------------------------------
    // `supabase test db` resolves the suite path against its cwd (this repository), and --workdir selects the target
    // stack's database (verified in the 15-04 phase 2 run: the TAP names the repository's files).
    log(`pgtap suite=${o.pgtap}`);
    const tap = sb(["test", "db", "--local", "--workdir", targetWorkdir, "--debug", o.pgtap], { timeoutMs: 60 * 60 * 1000 });
    const tapSummary = summarizeTap(tap.stdout);
    // The TAP stream (test names and results only, no data) is kept next to the evidence for the record.
    if (o.evidence) fs.writeFileSync(`${o.evidence}.tap`, tap.stdout);
    const checksGreenAt = iso();
    log(
      `pgtap ok=${tapSummary.ok} not_ok=${tapSummary.not_ok} skipped=${tapSummary.skipped} plans=${tapSummary.plans} planned=${tapSummary.planned} reported=${tapSummary.reported} result=${tapSummary.result} exit=${tap.status}`,
    );
    if (tapSummary.not_ok > 0) {
      const failing = tap.stdout.split("\n").filter((l) => /^\s*not ok\b/.test(l)).slice(0, 20).join("\n");
      stderr.write(`restore-drill: failing pgTAP tests on the restored database:\n${redact(failing)}\n`);
    }

    // ---- 5. evidence --------------------------------------------------------------------------------------------------
    const timings = computeTimings({ dumpStartedAt, dumpFinishedAt, restoreStartedAt, restoreFinishedAt, checksGreenAt });
    const checks = {
      loopback_only: true,
      target_was_empty: true,
      sql_guard: true,
      restore: true,
      migration_history: Number(migrations.stdout.trim()) > 0,
      schedules_recreated: scheduleCount > 0,
      row_counts_match: compare.ok,
      pgtap_suite_green: tapSummary.passed && tap.status === 0,
      within_targets: timings.within_targets,
    };
    const evidence = {
      format_version: 1,
      kind: "restore-drill-local",
      result: Object.values(checks).every((v) => v === true) ? "pass" : "fail",
      source_project: sourceProject,
      target_project: targetProject,
      dump_started_at: dumpStartedAt,
      dump_finished_at: dumpFinishedAt,
      restore_started_at: restoreStartedAt,
      restore_finished_at: restoreFinishedAt,
      checks_green_at: checksGreenAt,
      ...timings,
      targets: TARGETS,
      checks,
      counts: {
        tables: compare.tables,
        rows: compare.rows,
        mismatched_tables: compare.mismatches.length,
        skipped_table_names: skipped.length,
        migrations: Number(migrations.stdout.trim()),
        schedules: scheduleCount,
        pgtap_ok: tapSummary.ok,
        pgtap_not_ok: tapSummary.not_ok,
        pgtap_skipped: tapSummary.skipped,
        pgtap_files: tapSummary.plans,
      },
      pgtap_suite: o.pgtap,
      cli_version: (sb(["--version"]).stdout || "").trim(),
    };
    const json = JSON.stringify(evidence, null, 2) + "\n";
    if (o.evidence) fs.writeFileSync(o.evidence, json);
    stdout.write(json);
    log(`done result=${evidence.result} rpo_s=${timings.rpo_seconds} rto_s=${timings.rto_seconds}`);
    return evidence.result === "pass" ? 0 : 1;
  } catch (e) {
    if (e instanceof RefusalError) {
      stderr.write(`restore-drill: refused: ${e.message}\n`);
      return 2;
    }
    stderr.write(`restore-drill: ${redact(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  } finally {
    if (targetStarted) {
      sb(["stop", "--workdir", targetWorkdir, "--no-backup"], { timeoutMs: 300_000 });
      log("target_stopped (data volumes removed)");
    }
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}

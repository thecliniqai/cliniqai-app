#!/usr/bin/env node
/**
 * The steps of the approval-gated production migration (V2-15 15-01, decision D-2; .github/workflows/production-migrate.yml,
 * runbook docs/runbooks/production-migrate.md). One script, two targets, the same steps:
 *
 *   node scripts/prod/migrate.mjs <guard | dry-run | dump | apply | verify>                    production (GitHub Actions only)
 *   node scripts/prod/migrate.mjs <guard | dry-run | dump | apply | verify> --rehearse-local   the local rehearsal (loopback only)
 *
 * Production target. Refused unless GITHUB_ACTIONS=true and GITHUB_REF=refs/heads/feature/v2 (an agent or a laptop cannot
 * aim it at production even holding the URL). The database URL comes from PRODUCTION_DB_URL (a secret of the reviewed
 * `production` Environment) and must be the project named by SUPABASE_PROJECT_REF_PRODUCTION (an Environment variable): the
 * staging target guard's rules (scripts/staging/target-guard.mjs: Supabase host or pooler only, no IP, no loopback, no query
 * parameter but sslmode, TLS required) applied to the production ref. SUPABASE_PROJECT_REF_STAGING must be set too, and the
 * production ref must differ from it (review Info: a staging URL + staging ref pasted by mistake is refused). The CLI gets
 * the URL re-serialised without its password; the password travels as PGPASSWORD (never in argv, 04-00 L-7).
 *
 * The pending set is decided from DATABASE STATE, never from CLI text (review R-3, R-5): the migration history
 * (supabase_migrations.schema_migrations) is read through the restricted psql (ops/bin/psql-restricted.sh) and compared
 * with supabase/migrations; an applied version without a file, or a pending file older than the newest applied one, is
 * history drift and refused. The CLI's own dry run must then agree: its output must carry the recognised listing header
 * ("Would push these migrations:") naming exactly that set, or the up-to-date sentinel ("Remote database is up to date.")
 * when the set is empty; any other output is an error (fail closed).
 *
 *   guard    the checks above only; in GitHub Actions also masks the password (`::add-mask::`) for the rest of the job.
 *   dry-run  the pending set (DB state + the CLI's `db push --dry-run` agreeing) into the job summary and the job output
 *            `pending` (`none` or a comma list) that the `apply` job receives as APPROVED_PENDING (review R-4).
 *   dump     NEVER skipped (review R-3): the database state counts are printed, then the FT-02 on-demand backup
 *            (ops/backup/backup.sh, BACKUP_ENV=production) runs. On a database that has no ops schema yet (an empty project
 *            before its first apply) backup.sh uploads the archive but cannot write its ops.backup_runs row; that one failure
 *            is accepted only when the state read says ops.backup_runs is absent and the archive's digest file exists. The
 *            archive's object key and SHA-256 go into the run summary (the digest authority for pre-migrate archives,
 *            review R-2) and the step outputs.
 *   apply    recomputes the pending set and refuses unless it equals APPROVED_PENDING (what the PO saw before approving);
 *            then `supabase db push --db-url <url> --yes` (nothing to do when both are empty).
 *   verify   the pending set (DB state) is empty and the CLI's dry run says up to date.
 *
 * Local rehearsal (--rehearse-local). The target is REHEARSAL_DB_URL and must be a loopback postgres URL (the lane's own
 * stack); anything else is refused. The agent permission policy refuses `supabase db push` in agent sessions even against
 * loopback, so the rehearsal runs the local equivalents of the two push commands (`supabase migration list --local`,
 * `supabase migration up --local`); the state read, the pending comparison, the dump and the approval check are the same
 * code. Driven end to end by tests/prod/migrate-rehearsal.mjs.
 *
 * Output never carries the URL or the password (redacted). Exit 0 = step done, 1 = step failed, 2 = refused / usage.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalDbUrl, PROJECT_REF, stagingTargetProblems, urlPassword } from "../staging/target-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const STEPS = ["guard", "dry-run", "dump", "apply", "verify"];
export const PRODUCTION_URL_VAR = "PRODUCTION_DB_URL";
export const PRODUCTION_REF_VAR = "SUPABASE_PROJECT_REF_PRODUCTION";
export const STAGING_REF_VAR = "SUPABASE_PROJECT_REF_STAGING";
export const REHEARSAL_URL_VAR = "REHEARSAL_DB_URL";
export const APPROVED_VAR = "APPROVED_PENDING";
export const PRODUCTION_REF = "refs/heads/feature/v2";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const FILE = /^\d{6}_[a-z0-9_]+\.sql$/;

/** Problems with running the production target here (empty = allowed). Names only, never a value. */
export function productionTargetProblems(env) {
  const problems = [];
  if (env.GITHUB_ACTIONS !== "true") problems.push("the production target runs only in GitHub Actions (production-migrate.yml)");
  if (env.GITHUB_REF !== PRODUCTION_REF) problems.push(`the production target runs only from ${PRODUCTION_REF}`);
  const guard = stagingTargetProblems({ url: env[PRODUCTION_URL_VAR], ref: env[PRODUCTION_REF_VAR], kind: "db" });
  for (const p of guard) problems.push(p.replaceAll(STAGING_REF_VAR, PRODUCTION_REF_VAR).replaceAll("staging", "production"));
  const stagingRef = env[STAGING_REF_VAR];
  if (typeof stagingRef !== "string" || !PROJECT_REF.test(stagingRef)) {
    problems.push(`${STAGING_REF_VAR} must be set to the staging project ref (so the production guard can refuse it)`);
  } else if (stagingRef === env[PRODUCTION_REF_VAR]) {
    problems.push(`${PRODUCTION_REF_VAR} equals ${STAGING_REF_VAR}: that is the staging project, not production`);
  }
  return problems;
}

/** Problems with a rehearsal URL (empty = a loopback postgres URL). */
export function rehearsalTargetProblems(url) {
  if (typeof url !== "string" || url === "") return [`${REHEARSAL_URL_VAR} is not set`];
  let u;
  try {
    u = new URL(url);
  } catch {
    return [`${REHEARSAL_URL_VAR} is not a URL`];
  }
  if (!["postgres:", "postgresql:"].includes(u.protocol)) return [`${REHEARSAL_URL_VAR} must be a postgres URL`];
  if (!LOOPBACK_HOSTS.has(u.hostname)) return [`${REHEARSAL_URL_VAR} must point at a loopback host (the rehearsal never leaves this machine)`];
  return [];
}

/** The Supabase CLI arguments of a step (no URL password in them, ever). */
export function cliArgs(step, target, dbUrlNoPassword) {
  if (target === "production") {
    if (step === "dry-run" || step === "verify") return ["db", "push", "--db-url", dbUrlNoPassword, "--dry-run"];
    if (step === "apply") return ["db", "push", "--db-url", dbUrlNoPassword, "--yes"];
  } else {
    if (step === "dry-run" || step === "verify") return ["migration", "list", "--local", "--workdir", ROOT];
    if (step === "apply") return ["migration", "up", "--local", "--workdir", ROOT, "--yes"];
  }
  throw new Error(`no CLI step ${step}`);
}

/** Migration files of supabase/migrations, in order. */
export function migrationFiles(root = ROOT) {
  return fs
    .readdirSync(path.join(root, "supabase/migrations"))
    .filter((f) => FILE.test(f))
    .sort();
}

/**
 * The pending files the CLI's `db push --dry-run` reports, FAIL CLOSED (review R-5): the output must carry the listing header
 * "Would push these migrations:" (the files named after it are returned) or the sentinel "<Remote|Local> database is up to
 * date." (nothing pending). Anything else throws: an unrecognised format is never read as "nothing pending".
 */
export function pendingFromDryRun(output) {
  const text = String(output ?? "");
  const header = /^Would push these migrations:\s*$/m.exec(text);
  if (header) {
    const after = text.slice(header.index + header[0].length);
    const files = [...new Set([...after.matchAll(/\b(\d{6}_[a-z0-9_]+\.sql)\b/g)].map((m) => m[1]))].sort();
    if (files.length === 0) throw new Error("dry-run output has the listing header but names no migration file");
    return files;
  }
  if (/^(?:Remote|Local) database is up to date\.\s*$/m.test(text)) return [];
  throw new Error("unrecognised dry-run output: neither the listing header nor the up-to-date sentinel (fail closed)");
}

/**
 * The pending files from the applied history (DB state). Throws on history drift: an applied version with no file, or a
 * pending file older than the newest applied version (db push would need --include-all; never on production).
 */
export function pendingFromApplied(files, appliedVersions) {
  const fileVersions = new Set(files.map((f) => f.slice(0, 6)));
  const unknown = appliedVersions.filter((v) => !fileVersions.has(v));
  if (unknown.length) throw new Error(`history drift: applied version(s) without a file: ${unknown.join(", ")}`);
  const applied = new Set(appliedVersions);
  const pending = files.filter((f) => !applied.has(f.slice(0, 6)));
  const newest = [...appliedVersions].sort().at(-1);
  const early = newest ? pending.filter((f) => f.slice(0, 6) < newest) : [];
  if (early.length) throw new Error(`history drift: pending file(s) older than the newest applied version ${newest}: ${early.join(", ")}`);
  return pending;
}

/** The job-output form of a pending set: `none` or a comma list. */
export function formatPending(list) {
  return list.length ? list.join(",") : "none";
}

/** The pending set the PO approved (APPROVED_PENDING), or throws when it is missing or malformed. */
export function parseApproved(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${APPROVED_VAR} is not set: run the plan job first (the approved pending list)`);
  const v = value.trim();
  if (v === "none") return [];
  const list = v.split(",");
  if (!list.every((f) => FILE.test(f))) throw new Error(`${APPROVED_VAR} is malformed (expected "none" or a comma list of migration files)`);
  return [...list].sort();
}

/** Problems when the recomputed pending set differs from the approved one (empty = identical). */
export function approvalProblems(approved, current) {
  const a = formatPending([...approved].sort());
  const c = formatPending([...current].sort());
  return a === c ? [] : [`the pending migrations changed since plan was approved (approved: ${a}; now: ${c}); dispatch the workflow again`];
}

/** backup.sh's outcome from its exit code AND its log lines: "ok" | "stale" | "empty" | "failed" (see the dump step). */
export function classifyBackup(status, out, { opsBackupRuns, digestOk }) {
  if (!digestOk) return "failed";
  if (status === 0 && /backup\.done /.test(out)) return "ok";
  if (status === 3 && /backup\.deadman runner_stale/.test(out)) return "stale";
  if (status !== 0 && !opsBackupRuns && /backup\.uploaded key=/.test(out) && /error_code=record_failed/.test(out)) return "empty";
  return "failed";
}

/** key|value lines of the state query. */
export function parseState(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const m = /^([a-z_]+)\|(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Removes the URL and its password (raw and decoded) from text. */
export function redact(text, url) {
  let out = text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "<db-url>");
  const pw = typeof url === "string" ? urlPassword(url) : null;
  if (pw && pw.length >= 4) out = out.split(pw).join("***");
  return out;
}

function supabaseBin() {
  const local = path.join(ROOT, "node_modules/.bin/supabase");
  return fs.existsSync(local) ? local : "supabase";
}

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

const STATE_SQL =
  "select 'history|' || (to_regclass('supabase_migrations.schema_migrations') is not null)::text " +
  "union all select 'ops_backup_runs|' || (to_regclass('ops.backup_runs') is not null)::text " +
  "union all select 'public_tables|' || count(*)::text from pg_catalog.pg_tables where schemaname = 'public' " +
  "union all select 'auth_users|' || (select count(*) from auth.users)::text " +
  "union all select 'storage_objects|' || (select count(*) from storage.objects)::text";
const APPLIED_SQL = "select coalesce(string_agg(version, ',' order by version), '') from supabase_migrations.schema_migrations";

/** One query through the restricted psql (pinned image; URL and password by name only). */
function psqlRestricted(sql, dbUrl, childEnv, rawUrl) {
  const r = spawnSync(path.join(ROOT, "ops/bin/psql-restricted.sh"), ["-X", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql], {
    cwd: ROOT,
    env: { ...childEnv, PSQL_DB_URL: dbUrl },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`state read failed: ${redact(`${r.stderr ?? ""}`, rawUrl).split("\n").filter(Boolean).at(-1) ?? "psql error"}`);
  return r.stdout;
}

/** The database state: history table present, applied versions, ops schema present, counts. */
function readState(dbUrl, childEnv, rawUrl) {
  const st = parseState(psqlRestricted(STATE_SQL, dbUrl, childEnv, rawUrl));
  for (const k of ["history", "ops_backup_runs", "public_tables", "auth_users", "storage_objects"]) {
    if (st[k] === undefined) throw new Error(`state read returned no ${k}`);
  }
  const applied = st.history === "true" ? psqlRestricted(APPLIED_SQL, dbUrl, childEnv, rawUrl).trim().split(",").filter(Boolean) : [];
  return {
    history: st.history === "true",
    opsBackupRuns: st.ops_backup_runs === "true",
    counts: { applied_migrations: applied.length, public_tables: Number(st.public_tables), auth_users: Number(st.auth_users), storage_objects: Number(st.storage_objects) },
    applied,
  };
}

function run(args, env, url) {
  const r = spawnSync(supabaseBin(), args, { cwd: ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, output: redact(`${r.stdout ?? ""}${r.stderr ?? ""}`, url) };
}

/** The pending set from DB state, cross-checked against the CLI on production. Throws on drift or disagreement. */
function pendingNow(step, target, dbUrl, childEnv, rawUrl) {
  const state = readState(dbUrl, childEnv, rawUrl);
  const pending = pendingFromApplied(migrationFiles(), state.applied);
  const r = run(cliArgs(step === "verify" ? "verify" : "dry-run", target, dbUrl), childEnv, rawUrl);
  if (r.status !== 0) throw new Error(`the CLI ${target === "production" ? "dry run" : "migration list"} failed:\n${r.output.slice(-2000)}`);
  if (target === "production") {
    const cli = pendingFromDryRun(r.output);
    if (formatPending(cli) !== formatPending(pending)) {
      throw new Error(`the CLI dry run (${formatPending(cli)}) disagrees with the migration history (${formatPending(pending)})`);
    }
  }
  return { pending, state };
}

async function main(argv, env) {
  const rehearse = argv.includes("--rehearse-local");
  const rest = argv.filter((a) => a !== "--rehearse-local");
  if (rest.length !== 1 || !STEPS.includes(rest[0])) {
    console.error(`usage: node scripts/prod/migrate.mjs <${STEPS.join(" | ")}> [--rehearse-local]`);
    return 2;
  }
  const step = rest[0];
  const target = rehearse ? "local" : "production";
  const rawUrl = rehearse ? env[REHEARSAL_URL_VAR] : env[PRODUCTION_URL_VAR];
  const problems = rehearse ? rehearsalTargetProblems(rawUrl) : productionTargetProblems(env);
  if (problems.length) {
    for (const p of problems) console.error(`migrate: REFUSED: ${p}`);
    return 2;
  }
  // canonicalDbUrl requires TLS (sslmode=require); the loopback rehearsal stack has none.
  let dbUrl = canonicalDbUrl(rawUrl, { password: false });
  if (rehearse) dbUrl = dbUrl.replace(/\?sslmode=require$/, "?sslmode=disable");
  const childEnv = { ...env, PGPASSWORD: urlPassword(rawUrl) ?? "", ...(rehearse ? {} : { PGSSLMODE: "require" }) };
  delete childEnv[PRODUCTION_URL_VAR];
  delete childEnv[REHEARSAL_URL_VAR];
  delete childEnv[APPROVED_VAR];
  const label = rehearse ? "local rehearsal" : "production";

  if (step === "guard") {
    if (!rehearse && env.GITHUB_ACTIONS === "true") {
      const raw = new URL(rawUrl).password;
      const pw = urlPassword(rawUrl);
      if (pw) console.log(`::add-mask::${pw}`);
      if (raw && raw !== pw) console.log(`::add-mask::${raw}`);
    }
    console.log(`migrate: guard OK (${label}: ${new URL(rawUrl).hostname})`);
    return 0;
  }

  // The approved set is required on production for dump and apply (the rehearsal passes it too when it has one).
  let approved = null;
  if (step === "dump" || step === "apply") {
    if (!rehearse || env[APPROVED_VAR] !== undefined) {
      try {
        approved = parseApproved(env[APPROVED_VAR]);
      } catch (e) {
        console.error(`migrate: REFUSED: ${e.message}`);
        return 2;
      }
    }
  }

  let pending;
  let state;
  try {
    ({ pending, state } = pendingNow(step, target, dbUrl, childEnv, rawUrl));
  } catch (e) {
    console.error(`migrate: ${step} failed (${label}): ${e.message}`);
    return 1;
  }
  if (approved) {
    const diff = approvalProblems(approved, pending);
    if (diff.length) {
      console.error(`migrate: REFUSED: ${diff[0]}`);
      summary(`### ${step}: refused\n\n${diff[0]}\n`);
      return 2;
    }
  }

  if (step === "dry-run" || step === "verify") {
    const heading = step === "dry-run" ? "### Pending migrations (dry run)" : "### After apply (verify)";
    summary(`${heading}\n\n${pending.length ? pending.map((f) => `- \`${f}\``).join("\n") : "Nothing pending: the database is up to date."}\n`);
    if (step === "dry-run") output("pending", formatPending(pending));
    console.log(`migrate: ${step} (${label}): ${pending.length} pending${pending.length ? `: ${pending.join(", ")}` : ""}`);
    if (step === "verify" && pending.length) {
      console.error("migrate: verify failed: migrations are still pending after apply");
      return 1;
    }
    return 0;
  }

  if (step === "dump") {
    const c = state.counts;
    const countsLine = `applied migrations ${c.applied_migrations}, public tables ${c.public_tables}, auth users ${c.auth_users}, storage objects ${c.storage_objects}`;
    console.log(`migrate: database state before the dump (${label}): ${countsLine}`);
    summary(`### Pre-migrate dump\n\nDatabase state: ${countsLine}${state.opsBackupRuns ? "" : " (no ops schema yet: an empty-project dump)"}.\n`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-dump-"));
    const digestFile = path.join(tmp, "digest.json");
    const backupEnv = { ...childEnv, BACKUP_ENV: rehearse ? "local" : "production", DB_URL: dbUrl, BACKUP_DIGEST_OUT: digestFile };
    const r = spawnSync("bash", [path.join(ROOT, "ops/backup/backup.sh")], { cwd: ROOT, env: backupEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const out = redact(`${r.stdout ?? ""}${r.stderr ?? ""}`, rawUrl);
    process.stdout.write(out);
    let digest = null;
    try {
      digest = JSON.parse(fs.readFileSync(digestFile, "utf8"));
    } catch {
      digest = null;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    const digestOk = digest && /^[0-9a-f]{64}$/.test(digest.archive_sha256 ?? "") && typeof digest.object_key === "string";
    // Outcome from backup.sh's own log lines, not its exit code alone (psql's error exit is also 3):
    //   ok     exit 0 and `backup.done`;
    //   stale  exit 3 and `backup.deadman runner_stale` (uploaded and recorded; the job runner's dead-man is stale, R-41);
    //   empty  a failure at the record step on a database with no ops schema yet (an empty project), accepted only when the
    //          state read said ops.backup_runs is absent and the archive was uploaded with its digest in hand.
    const outcome = classifyBackup(r.status, out, { opsBackupRuns: state.opsBackupRuns, digestOk });
    if (outcome === "failed") {
      console.error(`migrate: dump failed (${label}, backup.sh exit ${r.status}); nothing was applied`);
      return 1;
    }
    summary(
      `### Pre-migrate archive (digest authority)\n\n| object key | SHA-256 | bytes |\n|---|---|---|\n| \`${digest.object_key}\` | \`${digest.archive_sha256}\` | ${digest.archive_bytes} |\n\n` +
        `Restore ONLY with \`ops/restore-drill/run.sh ... --expect-sha256 ${digest.archive_sha256}\`; never restore a pre-migrate archive whose digest is not in a workflow run summary (docs/runbooks/production-migrate.md §5).\n`,
    );
    output("archive_key", digest.object_key);
    output("archive_sha256", digest.archive_sha256);
    console.log(`migrate: dump done (${label}): ${digest.object_key} sha256 ${digest.archive_sha256}${outcome === "stale" ? " (job runner stale: see docs/runbooks/alerts.md)" : ""}${outcome === "empty" ? " (empty project: no ops.backup_runs row yet)" : ""}`);
    return 0;
  }

  // apply
  if (pending.length === 0) {
    console.log(`migrate: apply (${label}): nothing pending, nothing applied`);
    return 0;
  }
  const r = run(cliArgs("apply", target, dbUrl), childEnv, rawUrl);
  process.stdout.write(r.output);
  if (r.status !== 0) {
    console.error(`migrate: apply failed (${label}); restore path: docs/runbooks/production-migrate.md §5`);
    return 1;
  }
  console.log(`migrate: apply done (${label}): ${pending.join(", ")}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`migrate: ${redact(e instanceof Error ? e.message.split("\n")[0] : "error", process.env[PRODUCTION_URL_VAR])}`);
      process.exit(2);
    },
  );
}

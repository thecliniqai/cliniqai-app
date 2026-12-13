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
 * parameter but sslmode, TLS required) applied to the production ref. The CLI gets the URL re-serialised without its
 * password; the password travels as PGPASSWORD (never in argv, 04-00 L-7).
 *   guard    the checks above only; in GitHub Actions also masks the password (`::add-mask::`) for the rest of the job.
 *   dry-run  `supabase db push --db-url <url> --dry-run`: the pending migrations, into the job summary.
 *   dump     the FT-02 on-demand backup (ops/backup/backup.sh, BACKUP_ENV=production, the BACKUP_* / STORAGE_S3_* step env)
 *            before anything changes; skipped with a summary line when the database has no migration history yet (the
 *            first apply to an empty project: there is nothing to lose and backup.sh needs the ops schema).
 *   apply    `supabase db push --db-url <url> --yes`.
 *   verify   the dry run again: it must report nothing pending.
 *
 * Local rehearsal (--rehearse-local). The target is REHEARSAL_DB_URL and must be a loopback postgres URL (the lane's own
 * stack); anything else is refused. The agent permission policy refuses `supabase db push` in agent sessions even against
 * loopback, so the rehearsal runs the local equivalents of the two push steps (`supabase migration list --local` for the
 * dry run, `supabase migration up --local` for the apply); the dump step is the same backup.sh run (BACKUP_ENV=local).
 * Driven end to end by tests/prod/migrate-rehearsal.mjs.
 *
 * Output never carries the URL or the password (redacted). Exit 0 = step done, 1 = step failed, 2 = refused / usage.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalDbUrl, stagingTargetProblems, urlPassword } from "../staging/target-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const STEPS = ["guard", "dry-run", "dump", "apply", "verify"];
export const PRODUCTION_URL_VAR = "PRODUCTION_DB_URL";
export const PRODUCTION_REF_VAR = "SUPABASE_PROJECT_REF_PRODUCTION";
export const REHEARSAL_URL_VAR = "REHEARSAL_DB_URL";
export const PRODUCTION_REF = "refs/heads/feature/v2";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Problems with running the production target here (empty = allowed). Names only, never a value. */
export function productionTargetProblems(env) {
  const problems = [];
  if (env.GITHUB_ACTIONS !== "true") problems.push("the production target runs only in GitHub Actions (production-migrate.yml)");
  if (env.GITHUB_REF !== PRODUCTION_REF) problems.push(`the production target runs only from ${PRODUCTION_REF}`);
  const guard = stagingTargetProblems({ url: env[PRODUCTION_URL_VAR], ref: env[PRODUCTION_REF_VAR], kind: "db" });
  for (const p of guard) problems.push(p.replaceAll("SUPABASE_PROJECT_REF_STAGING", PRODUCTION_REF_VAR).replaceAll("staging", "production"));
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

/** Migration versions of supabase/migrations, in order. */
export function migrationFiles(root = ROOT) {
  return fs
    .readdirSync(path.join(root, "supabase/migrations"))
    .filter((f) => /^\d{6}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
}

/** Pending files from `supabase db push --dry-run` output (lines naming a migration file), or from applied versions. */
export function pendingFromDryRun(output) {
  return [...new Set([...output.matchAll(/\b(\d{6}_[a-z0-9_]+\.sql)\b/g)].map((m) => m[1]))].sort();
}
export function pendingFromApplied(files, appliedVersions) {
  const applied = new Set(appliedVersions);
  return files.filter((f) => !applied.has(f.slice(0, 6)));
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

function localAppliedVersions(dbUrl) {
  // The rehearsal target is loopback: read the history through the stack's own container (no host psql needed).
  const toml = fs.readFileSync(path.join(ROOT, "supabase/config.toml"), "utf8");
  const projectId = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  const port = /\[db\][^[]*?\bport\s*=\s*(\d+)/s.exec(toml)?.[1];
  if (new URL(dbUrl).port !== port) throw new Error("REHEARSAL_DB_URL is not this worktree's stack (port differs from supabase/config.toml [db])");
  const r = spawnSync(
    "docker",
    ["exec", `supabase_db_${projectId}`, "psql", "-U", "postgres", "-X", "-qAt", "-c",
      "select version from supabase_migrations.schema_migrations where to_regclass('supabase_migrations.schema_migrations') is not null order by 1"],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error("could not read the local migration history");
  return r.stdout.split("\n").filter(Boolean);
}

function run(args, env, url) {
  const r = spawnSync(supabaseBin(), args, { cwd: ROOT, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, output: redact(`${r.stdout ?? ""}${r.stderr ?? ""}`, url) };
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

  if (step === "dump") {
    const files = migrationFiles();
    let applied;
    if (rehearse) applied = localAppliedVersions(rawUrl);
    else {
      const dry = run(cliArgs("dry-run", target, dbUrl), childEnv, rawUrl);
      if (dry.status !== 0) {
        console.error(dry.output);
        return 1;
      }
      const pending = pendingFromDryRun(dry.output);
      applied = files.filter((f) => !pending.includes(f)).map((f) => f.slice(0, 6));
    }
    if (applied.length === 0) {
      console.log(`migrate: dump skipped (${label}): the database has no migration history yet (first apply)`);
      summary("### Pre-migration dump\n\nSkipped: the database has no migration history yet (first apply to an empty project).");
      return 0;
    }
    const backupEnv = { ...childEnv, BACKUP_ENV: rehearse ? "local" : "production", DB_URL: dbUrl };
    const r = spawnSync("bash", [path.join(ROOT, "ops/backup/backup.sh")], { cwd: ROOT, env: backupEnv, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const out = redact(`${r.stdout ?? ""}${r.stderr ?? ""}`, rawUrl);
    process.stdout.write(out);
    // 3 = uploaded, but the job runner's dead-man is stale (R-41): the dump exists, so the migration may proceed.
    if (r.status !== 0 && r.status !== 3) {
      console.error(`migrate: dump failed (${label}, backup.sh exit ${r.status}); nothing was applied`);
      return 1;
    }
    console.log(`migrate: dump done (${label})${r.status === 3 ? " (job runner stale: see docs/runbooks/alerts.md)" : ""}`);
    return 0;
  }

  if (step === "apply") {
    const r = run(cliArgs("apply", target, dbUrl), childEnv, rawUrl);
    process.stdout.write(r.output);
    if (r.status !== 0) {
      console.error(`migrate: apply failed (${label}); restore path: docs/runbooks/production-migrate.md §5`);
      return 1;
    }
    console.log(`migrate: apply done (${label})`);
    return 0;
  }

  // dry-run / verify
  let pending;
  if (rehearse) {
    const r = run(cliArgs(step, target, dbUrl), childEnv, rawUrl);
    if (r.status !== 0) {
      console.error(r.output);
      return 1;
    }
    pending = pendingFromApplied(migrationFiles(), localAppliedVersions(rawUrl));
  } else {
    const r = run(cliArgs(step, target, dbUrl), childEnv, rawUrl);
    process.stdout.write(r.output);
    if (r.status !== 0) return 1;
    pending = pendingFromDryRun(r.output);
  }
  const heading = step === "dry-run" ? "### Pending migrations (dry run)" : "### After apply (verify)";
  summary(`${heading}\n\n${pending.length ? pending.map((f) => `- \`${f}\``).join("\n") : "Nothing pending: the database is up to date."}\n`);
  console.log(`migrate: ${step} (${label}): ${pending.length} pending${pending.length ? `: ${pending.join(", ")}` : ""}`);
  if (step === "verify" && pending.length) {
    console.error("migrate: verify failed: migrations are still pending after apply");
    return 1;
  }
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

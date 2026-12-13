#!/usr/bin/env node
/**
 * Local rehearsal of .github/workflows/production-migrate.yml (V2-15 15-01, D-2). Run by hand, never in CI's test lane (it
 * resets the lane stack): it uses THIS worktree's own local Supabase stack as the throwaway target and drives the same
 * script and the same step order as the workflow:
 *
 *   0. preconditions: CLINICOS_LANE_PORT_OFFSET is set and not 0, and `supabase status` shows this worktree's stack on
 *      loopback at 54321 + offset (never the shared offset-0 stack, never a hosted project);
 *   1. throwaway state: `supabase db reset --local --version <second-newest migration>`, so exactly the newest migration is
 *      pending, as on production before a release;
 *   2. `scripts/prod/migrate.mjs guard   --rehearse-local`
 *   3. `scripts/prod/migrate.mjs dry-run --rehearse-local`  (job summary written to a temp GITHUB_STEP_SUMMARY)
 *   4. `scripts/prod/migrate.mjs dump    --rehearse-local`  (ops/backup/backup.sh BACKUP_ENV=local: age to two throwaway
 *      recipients, uploaded to a throwaway bucket on the stack's own Storage S3 endpoint; the pre-migrate/ prefix)
 *   5. `scripts/prod/migrate.mjs apply   --rehearse-local`
 *   6. `scripts/prod/migrate.mjs verify  --rehearse-local`  (nothing pending)
 * and prints a JSON report (step, exit code, seconds; pending before/after; the archive key and its backup_runs status).
 * The dry-run and apply steps use `supabase migration list/up --local`, the local equivalents of `db push` (agent sessions
 * may not run `supabase db push`, even against loopback); everything else is the workflow's own code path.
 *
 * Usage: CLINICOS_LANE_PORT_OFFSET=<n> node tests/prod/migrate-rehearsal.mjs
 * Needs Docker, the pinned age binary (ops/bin/install-age.sh) and the pinned AWS CLI image (ops/bin/pins.env).
 * Exit 0 = rehearsal passed, 1 = a step failed, 2 = preconditions refused.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SUPABASE = path.join(ROOT, "node_modules/.bin/supabase");
const MIGRATE = path.join(ROOT, "scripts/prod/migrate.mjs");
const BUCKET = "migrate-rehearsal";

function refuse(message) {
  console.error(`migrate-rehearsal: REFUSED: ${message}`);
  process.exit(2);
}

const offset = Number(process.env.CLINICOS_LANE_PORT_OFFSET ?? "");
if (!Number.isInteger(offset) || offset <= 0) refuse("set CLINICOS_LANE_PORT_OFFSET to this worktree's lane offset (never 0: the shared stack)");

const status = {};
for (const line of execFileSync(SUPABASE, ["status", "--workdir", ROOT, "-o", "env"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")) {
  const m = /^([A-Z0-9_]+)="(.*)"$/.exec(line);
  if (m) status[m[1]] = m[2];
}
if (status.API_URL !== `http://127.0.0.1:${54321 + offset}`) refuse(`the running stack is not this lane's (API ${status.API_URL ?? "none"}, expected port ${54321 + offset})`);
if (!/^postgresql:\/\/postgres:postgres@127\.0\.0\.1:\d+\/postgres$/.test(status.DB_URL ?? "")) refuse("the stack's DB_URL is not the loopback local default");

const files = fs.readdirSync(path.join(ROOT, "supabase/migrations")).filter((f) => /^\d{6}_.+\.sql$/.test(f)).sort();
const newest = files.at(-1);
const previous = files.at(-2).slice(0, 6);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-rehearsal-"));
const summaryFile = path.join(tmp, "step-summary.md");
const report = { target: `local lane stack (offset ${offset})`, reset_to: previous, newest, steps: [] };

function age() {
  const cached = path.join(ROOT, ".cache/ops-bin/age");
  if (fs.existsSync(cached)) return cached;
  const out = execFileSync("bash", [path.join(ROOT, "ops/bin/install-age.sh")], { cwd: ROOT, encoding: "utf8" }).trim().split("\n").at(-1);
  return path.join(out, "age");
}

function aws(args) {
  return spawnSync(path.join(ROOT, "ops/bin/aws-docker.sh"), [...args, "--endpoint-url", status.STORAGE_S3_URL], {
    cwd: tmp,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      AWS_DOCKER_MOUNT: tmp,
      AWS_ACCESS_KEY_ID: status.S3_PROTOCOL_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: status.S3_PROTOCOL_ACCESS_KEY_SECRET,
      AWS_REGION: status.S3_PROTOCOL_REGION,
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
    },
  });
}

function psql(sql) {
  const toml = fs.readFileSync(path.join(ROOT, "supabase/config.toml"), "utf8");
  const projectId = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)[1];
  return execFileSync("docker", ["exec", `supabase_db_${projectId}`, "psql", "-U", "postgres", "-X", "-qAt", "-c", sql], { encoding: "utf8" }).trim();
}

function step(name, extraEnv = {}) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [MIGRATE, name, "--rehearse-local"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, REHEARSAL_DB_URL: status.DB_URL, GITHUB_STEP_SUMMARY: summaryFile, ...extraEnv },
  });
  const out = `${r.stdout}${r.stderr}`;
  const line = out.split("\n").filter((l) => l.startsWith("migrate:")).at(-1) ?? "";
  report.steps.push({ step: name, exit: r.status, seconds: Math.round((Date.now() - started) / 100) / 10, result: line });
  if (r.status !== 0) {
    console.error(out.slice(-3000));
    finish(1);
  }
  return out;
}

function finish(code) {
  try {
    aws(["s3", "rb", `s3://${BUCKET}`, "--force"]);
  } catch {
    // best effort
  }
  report.summary = fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "";
  report.passed = code === 0;
  fs.rmSync(tmp, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(code);
}

// 1. Throwaway state: the newest migration pending.
const reset = spawnSync(SUPABASE, ["db", "reset", "--local", "--workdir", ROOT, "--version", previous], { cwd: ROOT, encoding: "utf8" });
report.steps.push({ step: `db reset --local --version ${previous}`, exit: reset.status });
if (reset.status !== 0) {
  console.error(`${reset.stdout}${reset.stderr}`.slice(-2000));
  finish(1);
}
report.pending_before = psql(`select count(*) from supabase_migrations.schema_migrations where version = '${newest.slice(0, 6)}'`) === "0" ? [newest] : [];

// Backup prerequisites: two throwaway age recipients and a throwaway target bucket on the stack's Storage S3 endpoint.
const AGE = age();
const recipients = ["primary", "breakglass"].map((k) => {
  execFileSync(path.join(path.dirname(AGE), "age-keygen"), ["-o", path.join(tmp, `${k}.key`)], { stdio: "ignore" });
  return execFileSync(path.join(path.dirname(AGE), "age-keygen"), ["-y", path.join(tmp, `${k}.key`)], { encoding: "utf8" }).trim();
});
aws(["s3", "rb", `s3://${BUCKET}`, "--force"]);
if (aws(["s3", "mb", `s3://${BUCKET}`]).status !== 0) finish(1);
const runsBefore = psql("select coalesce(max(id), 0) from ops.backup_runs");

// 2-6. The workflow's steps, in its order.
step("guard");
const dry = step("dry-run");
if (!dry.includes(`1 pending: ${newest}`)) {
  console.error(`dry run did not list exactly ${newest} as pending`);
  finish(1);
}
step("dump", {
  AGE_BIN: AGE,
  BACKUP_AGE_RECIPIENTS: recipients.join(" "),
  BACKUP_S3_ENDPOINT: status.STORAGE_S3_URL,
  BACKUP_S3_BUCKET: BUCKET,
  BACKUP_S3_PREFIX: "pre-migrate/",
  BACKUP_S3_ACCESS_KEY_ID: status.S3_PROTOCOL_ACCESS_KEY_ID,
  BACKUP_S3_SECRET_ACCESS_KEY: status.S3_PROTOCOL_ACCESS_KEY_SECRET,
  STORAGE_S3_ENDPOINT: status.STORAGE_S3_URL,
  STORAGE_S3_REGION: status.S3_PROTOCOL_REGION,
  STORAGE_S3_KEY_ID: status.S3_PROTOCOL_ACCESS_KEY_ID,
  STORAGE_S3_SECRET: status.S3_PROTOCOL_ACCESS_KEY_SECRET,
  SUPABASE_WORKDIR: ROOT,
});
const run = psql(`select status || '|' || coalesce(object_key, '') from ops.backup_runs where id > ${runsBefore} order by id desc limit 1`);
report.dump = { backup_run: run };
const listing = aws(["s3", "ls", `s3://${BUCKET}/pre-migrate/`]).stdout.trim();
report.dump.archive_listed = /\.tar\.age$/m.test(listing);
if (!run.startsWith("ok|pre-migrate/") || !report.dump.archive_listed) {
  console.error("the pre-migrate dump left no ok backup_runs row or no archive in the bucket");
  finish(1);
}
step("apply");
step("verify");
report.pending_after = psql(`select count(*) from supabase_migrations.schema_migrations where version = '${newest.slice(0, 6)}'`) === "1" ? [] : [newest];
psql(`delete from ops.backup_runs where id > ${runsBefore}`);
finish(report.pending_after.length === 0 ? 0 : 1);

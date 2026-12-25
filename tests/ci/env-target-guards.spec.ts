/**
 * Environments plan C3 (PO decisions 2026-12-21 and 2026-12-25: main or feature/v2 -> staging; main -> demo and production): the generalised
 * target guard and migration plan refuse a target that is another environment's project, and on a GitHub runner a job
 * whose branch belongs to another environment (production and demo never from feature/v2 or a schedule; the
 * scheduled demo reset may only check or mask a URL, never print one for a migration). Synthetic refs and
 * passwords only; no connection is made (psql is a fake).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitRefProblem, otherRefProblems, targetProblems } from "@/scripts/staging/target-guard.mjs";
import { comparePlan, localMigrations, parsePlanArgs, runMigrationPlan } from "@/scripts/staging/migration-plan.mjs";
import { ROOT } from "./run-checker";

const STAGING = "stagingrefaaaaaaaaaa";
const PRODUCTION = "productionrefbbbbbbb";
const DEMO = "demorefccccccccccccc";
const PW = "Fixture-Pw/Marker+not-real";
const REFS = { SUPABASE_PROJECT_REF_STAGING: STAGING, SUPABASE_PROJECT_REF_PRODUCTION: PRODUCTION, SUPABASE_PROJECT_REF_DEMO: DEMO };
const pooler = (role: string, ref: string) => `postgresql://${role}.${ref}:${encodeURIComponent(PW)}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
const MAIN = "refs/heads/main";
const FEATURE = "refs/heads/feature/v2";
const GUARD = path.join(ROOT, "scripts/staging/target-guard.mjs");

function guard(args: string[], env: Record<string, string | undefined>) {
  const r = spawnSync(process.execPath, [GUARD, ...args], { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv, timeout: 60_000 });
  if (r.error) throw r.error;
  return r;
}

describe("target-guard: one guard, three environments", () => {
  it.each([
    ["staging", "STAGING_DB_URL", STAGING, FEATURE],
    ["staging", "STAGING_DB_URL", STAGING, MAIN],
    ["production", "PRODUCTION_DB_URL", PRODUCTION, MAIN],
    ["demo", "DEMO_DB_URL", DEMO, MAIN],
  ])("%s accepts its own project from its own branch and prints the password-free URL", (env, urlVar, ref, gitRef) => {
    const r = guard(["--env", env, "--var", urlVar, "--print-db-url", "--no-password"], {
      ...REFS,
      GITHUB_ACTIONS: "true",
      GITHUB_REF: gitRef,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      [urlVar]: pooler("postgres", ref),
    });
    expect(r.stderr).toContain(`target-guard: OK ${urlVar} is the ${env} project ${ref}`);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`postgresql://postgres.${ref}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require\n`);
  });

  it.each([
    ["staging", "STAGING_DB_URL", STAGING, "refs/heads/v2/some-branch"],
    ["staging", "STAGING_DB_URL", STAGING, "refs/heads/Feature/V2"],
    ["production", "PRODUCTION_DB_URL", PRODUCTION, FEATURE],
    ["demo", "DEMO_DB_URL", DEMO, FEATURE],
    ["production", "PRODUCTION_DB_URL", PRODUCTION, "refs/heads/Main"],
    ["production", "PRODUCTION_DB_URL", PRODUCTION, "refs/tags/v1.0-mvp-baseline"],
  ])("%s refuses a runner job from the wrong branch (%s, %s, %s) with nothing on stdout", (env, urlVar, ref, gitRef) => {
    for (const mode of [["--mask"], ["--print-pgpassword"], ["--print-db-url", "--no-password"]]) {
      const r = guard(["--env", env, "--var", urlVar, ...mode], {
        ...REFS,
        GITHUB_ACTIONS: "true",
        GITHUB_REF: gitRef,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        [urlVar]: pooler("postgres", ref),
      });
      expect(r.status, mode.join(" ")).toBe(1);
      expect(r.stdout.replace(/^::add-mask::.*\n/gm, "")).toBe("");
      expect(r.stderr).toContain(`${env} jobs run from ${env === "staging" ? `${MAIN} or ${FEATURE}` : MAIN} only`);
      expect(r.stderr).not.toContain(PW);
    }
  });

  it.each([MAIN, FEATURE])("the scheduled demo reset (default branch %s) may check or mask the demo URL but never print it for a CLI", (gitRef) => {
    const base = { ...REFS, GITHUB_ACTIONS: "true", GITHUB_REF: gitRef, DEMO_DB_URL_RO: pooler("clinicos_drift_ro", DEMO) };
    expect(guard(["--env", "demo", "--var", "DEMO_DB_URL_RO", "--mask"], { ...base, GITHUB_EVENT_NAME: "schedule" }).status).toBe(0);
    for (const mode of [["--print-pgpassword"], ["--print-db-url", "--no-password"]]) {
      const r = guard(["--env", "demo", "--var", "DEMO_DB_URL_RO", ...mode], { ...base, GITHUB_EVENT_NAME: "schedule" });
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
    }
    // A dispatched run from feature/v2 is not the schedule: refused even for --mask.
    expect(guard(["--env", "demo", "--var", "DEMO_DB_URL_RO", "--mask"], { ...base, GITHUB_REF: FEATURE, GITHUB_EVENT_NAME: "workflow_dispatch" }).status).toBe(1);
    // The schedule exception is demo's alone.
    expect(gitRefProblem("production", { GITHUB_ACTIONS: "true", GITHUB_REF: gitRef, GITHUB_EVENT_NAME: "schedule" })).toMatch(
      gitRef === MAIN ? /production jobs are started by hand, never by a schedule/ : /production jobs run from refs\/heads\/main only/,
    );
  });

  it.each([
    ["production", "PRODUCTION_DB_URL", "SUPABASE_PROJECT_REF_STAGING", "STAGING"],
    ["production", "PRODUCTION_DB_URL", "SUPABASE_PROJECT_REF_DEMO", "DEMO"],
    ["demo", "DEMO_DB_URL", "SUPABASE_PROJECT_REF_PRODUCTION", "PRODUCTION"],
    ["demo", "DEMO_DB_URL", "SUPABASE_PROJECT_REF_STAGING", "STAGING"],
    ["staging", "STAGING_DB_URL", "SUPABASE_PROJECT_REF_PRODUCTION", "PRODUCTION"],
    ["staging", "STAGING_DB_URL", "SUPABASE_PROJECT_REF_DEMO", "DEMO"],
  ])("%s refuses a target that is the project named by %s", (env, urlVar, otherVar, label) => {
    // The env's own ref variable was pasted with the other project's ref: the URL matches it, the cross-check does not.
    const own = env === "staging" ? "SUPABASE_PROJECT_REF_STAGING" : env === "production" ? "SUPABASE_PROJECT_REF_PRODUCTION" : "SUPABASE_PROJECT_REF_DEMO";
    const vars = { ...REFS, [own]: REFS[otherVar as keyof typeof REFS], [urlVar]: pooler("postgres", REFS[otherVar as keyof typeof REFS]) };
    const problems = targetProblems({ environment: env, urlVar, vars, kind: "db" });
    expect(problems.join("\n")).toContain(`equals ${otherVar}: the target is the ${label} project`);
  });

  it("production and demo require both other refs; staging checks them only when set", () => {
    expect(otherRefProblems("production", PRODUCTION, { SUPABASE_PROJECT_REF_STAGING: STAGING })).toEqual([
      "SUPABASE_PROJECT_REF_DEMO must be set so the production target can be checked against the demo project",
    ]);
    expect(otherRefProblems("demo", DEMO, {})).toHaveLength(2);
    expect(otherRefProblems("staging", STAGING, {})).toEqual([]);
    expect(otherRefProblems("staging", STAGING, { SUPABASE_PROJECT_REF_DEMO: "Bad" })).toEqual(["SUPABASE_PROJECT_REF_DEMO must be a 20-character project ref ([a-z0-9])"]);
  });

  it("a production URL handed to the demo guard is refused by host/user (and the reverse)", () => {
    const demoVars = { ...REFS, DEMO_DB_URL: pooler("postgres", PRODUCTION) };
    expect(targetProblems({ environment: "demo", urlVar: "DEMO_DB_URL", vars: demoVars, kind: "db" }).join("\n")).toContain(`does not end in ".${DEMO}" (the demo project)`);
    const prodVars = { ...REFS, PRODUCTION_DB_URL: `https://${DEMO}.supabase.co` };
    expect(targetProblems({ environment: "production", urlVar: "PRODUCTION_DB_URL", vars: prodVars }).join("\n")).toContain("is not the production project");
  });

  it("CLI usage: an unknown --env, a repeated flag or a missing value exits 2", () => {
    const env = { ...REFS, X: pooler("postgres", PRODUCTION) };
    for (const args of [["--env", "Production", "--var", "X"], ["--env", "production", "--env", "demo", "--var", "X"], ["--env"], ["--var", "X", "--var", "X"]]) {
      expect(guard(args, env).status, args.join(" ")).toBe(2);
    }
  });
});

describe("migration-plan: production and demo, first run", () => {
  function dir(files: string[]): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "migration-plan-env-"));
    for (const f of files) fs.writeFileSync(path.join(d, f), "");
    return d;
  }
  type Call = { args: string[] };
  function fakePsql(rows: string[]) {
    const calls: Call[] = [];
    const spawnImpl = (_cmd: string, args: string[]) => {
      calls.push({ args });
      return { status: 0, stdout: `${rows.shift() ?? ""}\n`, stderr: "" };
    };
    return { calls, spawnImpl };
  }
  const files = dir(["000001_a.sql", "000002_b.sql"]);

  it("--env production reads PRODUCTION_DB_URL_RO and refuses it from feature/v2 on a runner", () => {
    const vars = { ...REFS, PRODUCTION_DB_URL_RO: pooler("clinicos_drift_ro", PRODUCTION), GITHUB_ACTIONS: "true", GITHUB_REF: MAIN };
    const ok = fakePsql(["000001"]);
    const r = runMigrationPlan({ vars, environment: "production", migrationsDir: files, spawnImpl: ok.spawnImpl });
    expect(r.lines[0]).toBe("migration-plan: 1 applied on production, 2 file(s) in supabase/migrations, 1 pending");
    expect(r.exitCode).toBe(0);
    const wrong = fakePsql(["000001"]);
    const refused = runMigrationPlan({ vars: { ...vars, GITHUB_REF: FEATURE }, environment: "production", migrationsDir: files, spawnImpl: wrong.spawnImpl });
    expect(refused.exitCode).toBe(2);
    expect(refused.lines[0]).toContain("migration-plan: REFUSED PRODUCTION_DB_URL_RO: production jobs run from refs/heads/main only");
    expect(wrong.calls).toEqual([]);
  });

  it("--first-run lists every file without any connection or secret", () => {
    const psql = fakePsql([]);
    const r = runMigrationPlan({ vars: {}, environment: "demo", mode: "first-run", migrationsDir: files, spawnImpl: psql.spawnImpl });
    expect(r.exitCode).toBe(0);
    expect(r.lines).toEqual([
      "migration-plan: FIRST RUN on demo: the history is not read; every file is pending (2); migrate refuses unless the database is empty",
      "migration-plan: pending 000001_a.sql",
      "migration-plan: pending 000002_b.sql",
    ]);
    expect(psql.calls).toEqual([]);
  });

  it.each([
    ["a fresh project (no public table, no history table)", ["0|false"], 0, /demo is empty/],
    ["a project whose history table exists but is empty", ["0|true", "0"], 0, /demo is empty/],
    ["a database holding an application", ["57|true", "189"], 1, /NOT EMPTY demo: 57 table\(s\) in public, 189 applied migration\(s\)/],
    ["a database with history but no public table", ["0|true", "3"], 1, /NOT EMPTY demo: 0 table\(s\) in public, 3 applied/],
    ["a public table without history", ["1|false"], 1, /NOT EMPTY demo: 1 table/],
  ])("--expect-empty on %s exits %s", (_label, rows, exitCode, line) => {
    const psql = fakePsql([...rows]);
    const vars = { ...REFS, DEMO_DB_URL: pooler("postgres", DEMO), GITHUB_ACTIONS: "true", GITHUB_REF: MAIN };
    const r = runMigrationPlan({ vars, environment: "demo", mode: "expect-empty", urlVar: "DEMO_DB_URL", migrationsDir: files, spawnImpl: psql.spawnImpl });
    expect(r.exitCode).toBe(exitCode);
    expect(r.lines.join("\n")).toMatch(line);
    // Every query runs inside a read-only transaction.
    for (const c of psql.calls) expect(c.args).toEqual(expect.arrayContaining(["begin read only", "rollback"]));
  });

  it("--expect-empty refuses an unexpected probe row and the wrong project", () => {
    const vars = { ...REFS, DEMO_DB_URL: pooler("postgres", DEMO) };
    expect(runMigrationPlan({ vars, environment: "demo", mode: "expect-empty", urlVar: "DEMO_DB_URL", spawnImpl: fakePsql(["garbage"]).spawnImpl }).exitCode).toBe(2);
    const wrong = { ...vars, DEMO_DB_URL: pooler("postgres", STAGING) };
    const psql = fakePsql(["0|false"]);
    expect(runMigrationPlan({ vars: wrong, environment: "demo", mode: "expect-empty", urlVar: "DEMO_DB_URL", spawnImpl: psql.spawnImpl }).exitCode).toBe(2);
    expect(psql.calls).toEqual([]);
  });

  it("the summary names the commit, the count and the exact value to type; the step output holds the count of a good plan only", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "migration-plan-out-"));
    const summaryFile = path.join(out, "summary.md");
    const outputFile = path.join(out, "output.txt");
    const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
    const sha = "c".repeat(40);
    const vars = { ...REFS, PRODUCTION_DB_URL_RO: pooler("clinicos_drift_ro", PRODUCTION), GITHUB_SHA: sha };
    const r = runMigrationPlan({ vars, environment: "production", migrationsDir: files, summaryFile, outputFile, spawnImpl: fakePsql(["000001"]).spawnImpl });
    expect(r.exitCode).toBe(0);
    expect(r.lines.at(-1)).toBe(`migration-plan: To start a write task, run the workflow again from main and type this into confirm: ${sha}`);
    expect(read(summaryFile)).toContain(`Commit: \`${sha}\``);
    expect(read(summaryFile)).toContain("1 pending (1 applied, 2 files)");
    expect(read(summaryFile)).toContain(`type this into **confirm**: \`${sha}\``);
    expect(read(outputFile)).toBe("pending=1\n");
    // A plan with drift gives neither a count nor a value to type.
    fs.rmSync(outputFile);
    fs.rmSync(summaryFile);
    const drift = runMigrationPlan({ vars, environment: "production", migrationsDir: files, summaryFile, outputFile, spawnImpl: fakePsql(["000009"]).spawnImpl });
    expect(drift.exitCode).toBe(1);
    expect(read(outputFile)).toBe("");
    expect(read(summaryFile) + drift.lines.join("\n")).not.toContain(sha);
    // A first run lists every file, so a task that needs 0 pending stays refused.
    runMigrationPlan({ vars: { GITHUB_SHA: sha }, environment: "demo", mode: "first-run", migrationsDir: files, outputFile });
    expect(read(outputFile)).toBe("pending=2\n");
    fs.rmSync(out, { recursive: true, force: true });
  });

  it("two files with one version number stop the plan, applied or not, on a first run too", () => {
    const twice = dir(["000001_a.sql", "000002_b.sql", "000002_other.sql", "000003_c.sql"]);
    const vars = { ...REFS, DEMO_DB_URL_RO: pooler("clinicos_drift_ro", DEMO) };
    for (const applied of [["000001"], ["000001\n000002\n000003"]]) {
      const r = runMigrationPlan({ vars, environment: "demo", migrationsDir: twice, spawnImpl: fakePsql([...applied]).spawnImpl });
      expect(r.exitCode).toBe(1);
      expect(r.lines.join("\n")).toContain("same version number (only one would ever be applied): 000002_b.sql, 000002_other.sql");
    }
    expect(runMigrationPlan({ vars: {}, environment: "demo", mode: "first-run", migrationsDir: twice }).exitCode).toBe(1);
    // 000004 and 4 are the same number to a reader; the CLI would store them apart. Refused as well.
    expect(comparePlan([], localMigrations(dir(["000004_a.sql", "4_b.sql"]))).duplicates).toHaveLength(2);
    expect(comparePlan([], localMigrations()).duplicates).toEqual([]);
  });

  it("parses its arguments strictly", () => {
    expect(parsePlanArgs([])).toEqual({ environment: "staging", mode: "plan", urlVar: undefined });
    expect(parsePlanArgs(["--env", "production", "--first-run"])).toEqual({ environment: "production", mode: "first-run", urlVar: undefined });
    expect(parsePlanArgs(["--env", "demo", "--expect-empty", "--var", "DEMO_DB_URL"])).toEqual({ environment: "demo", mode: "expect-empty", urlVar: "DEMO_DB_URL" });
    for (const bad of [["--env", "prod"], ["--first-run", "--expect-empty", "--var", "X"], ["--expect-empty"], ["--var", "X"], ["--first-run", "--first-run"], ["--x"]]) {
      expect(parsePlanArgs(bad), bad.join(" ")).toBeNull();
    }
  });
});

// C4 review (L4): a *_RO variable reaches Environments without a reviewer, so it must hold the read-only role's URL.
describe("target guard: *_RO URLs connect as the read-only role", () => {
  it.each(["production", "demo"] as const)("%s: the owner URL pasted as the _RO secret is refused; the read-only role passes", (environment) => {
    const ref = environment === "production" ? PRODUCTION : DEMO;
    const urlVar = `${environment.toUpperCase()}_DB_URL_RO`;
    const ok = targetProblems({ environment, urlVar, vars: { ...REFS, [urlVar]: pooler("clinicos_drift_ro", ref) } });
    expect(ok).toEqual([]);
    const owner = targetProblems({ environment, urlVar, vars: { ...REFS, [urlVar]: pooler("postgres", ref) } });
    expect(owner).toEqual([`${urlVar} must connect as the read-only role clinicos_drift_ro (it is given to jobs without a reviewer)`]);
    const direct = `postgresql://postgres:${encodeURIComponent(PW)}@db.${ref}.supabase.co:5432/postgres`;
    expect(targetProblems({ environment, urlVar, vars: { ...REFS, [urlVar]: direct } })).toHaveLength(1);
    // The owner variable keeps the owner role.
    const ownerVar = `${environment.toUpperCase()}_DB_URL`;
    expect(targetProblems({ environment, urlVar: ownerVar, vars: { ...REFS, [ownerVar]: pooler("postgres", ref) } })).toEqual([]);
  });
});

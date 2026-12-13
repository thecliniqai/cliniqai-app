/**
 * V2-15 15-01 (D-2): scripts/prod/migrate.mjs, the steps of .github/workflows/production-migrate.yml. Pure checks, no database
 * and no network: the production target is refused outside GitHub Actions on feature/v2 and for any URL that is not the
 * named production project (the staging target guard's rules), the rehearsal target is loopback only, the CLI never gets
 * the password in argv, the pending list is read from the dry run, and output is redacted. The end-to-end rehearsal against
 * a throwaway local stack is tests/prod/migrate-rehearsal.mjs (run by hand; it resets the lane stack).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cliArgs,
  pendingFromApplied,
  pendingFromDryRun,
  productionTargetProblems,
  redact,
  rehearsalTargetProblems,
} from "@/scripts/prod/migrate.mjs";

const ROOT = path.resolve(__dirname, "../..");
const REF = "abcdefghijklmnopqrst";
const PW = "MARKER-prod-db-password";
const POOLER = `postgresql://postgres.${REF}:${PW}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
const GH = { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/feature/v2", SUPABASE_PROJECT_REF_PRODUCTION: REF, PRODUCTION_DB_URL: POOLER };

describe("production-migrate steps: targets", () => {
  it("accepts the named production project from GitHub Actions on feature/v2 (pooler or direct host)", () => {
    expect(productionTargetProblems(GH)).toEqual([]);
    expect(productionTargetProblems({ ...GH, PRODUCTION_DB_URL: `postgresql://postgres:${PW}@db.${REF}.supabase.co:5432/postgres` })).toEqual([]);
  });

  it.each([
    ["outside GitHub Actions (an agent or a laptop)", { GITHUB_ACTIONS: undefined }, "runs only in GitHub Actions"],
    ["from another branch", { GITHUB_REF: "refs/heads/main" }, "runs only from refs/heads/feature/v2"],
    ["from a case variant of the branch", { GITHUB_REF: "refs/heads/Feature/V2" }, "runs only from refs/heads/feature/v2"],
    ["a loopback URL", { PRODUCTION_DB_URL: `postgresql://postgres:${PW}@127.0.0.1:54322/postgres` }, "IP address"],
    ["another project's host", { PRODUCTION_DB_URL: `postgresql://postgres:${PW}@db.zzzzzzzzzzzzzzzzzzzz.supabase.co:5432/postgres` }, "is neither db.abcdefghijklmnopqrst.supabase.co"],
    ["a query parameter that re-targets the driver", { PRODUCTION_DB_URL: `${POOLER}?host=evil.example.org` }, "query parameters other than sslmode"],
    ["no project ref variable", { SUPABASE_PROJECT_REF_PRODUCTION: undefined }, "SUPABASE_PROJECT_REF_PRODUCTION must be a 20-character project ref"],
    ["no URL", { PRODUCTION_DB_URL: undefined }, "the target URL is not set"],
  ])("refuses %s", (_label, overrides, message) => {
    const problems = productionTargetProblems({ ...GH, ...overrides });
    expect(problems.join("\n")).toContain(message);
    expect(problems.join("\n")).not.toContain(PW);
    expect(problems.join("\n")).not.toMatch(/staging/i);
  });

  it("the rehearsal target is a loopback postgres URL only", () => {
    expect(rehearsalTargetProblems("postgresql://postgres:postgres@127.0.0.1:54822/postgres")).toEqual([]);
    expect(rehearsalTargetProblems("postgresql://postgres:postgres@localhost:54822/postgres")).toEqual([]);
    expect(rehearsalTargetProblems(POOLER)[0]).toContain("loopback");
    expect(rehearsalTargetProblems("https://127.0.0.1:54821")[0]).toContain("postgres URL");
    expect(rehearsalTargetProblems(undefined)[0]).toContain("not set");
  });
});

describe("production-migrate steps: commands and output", () => {
  const url = `postgresql://postgres.${REF}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require`;

  it("production runs supabase db push (dry run, then --yes) with a password-free URL; the rehearsal its local equivalents", () => {
    expect(cliArgs("dry-run", "production", url)).toEqual(["db", "push", "--db-url", url, "--dry-run"]);
    expect(cliArgs("verify", "production", url)).toEqual(["db", "push", "--db-url", url, "--dry-run"]);
    expect(cliArgs("apply", "production", url)).toEqual(["db", "push", "--db-url", url, "--yes"]);
    expect(cliArgs("apply", "production", url).join(" ")).not.toContain(PW);
    expect(cliArgs("dry-run", "local", url).slice(0, 3)).toEqual(["migration", "list", "--local"]);
    expect(cliArgs("apply", "local", url).slice(0, 3)).toEqual(["migration", "up", "--local"]);
    expect(cliArgs("apply", "local", url)).not.toContain("push");
  });

  it("reads the pending files from dry-run output; nothing pending when the remote is up to date", () => {
    const out = "Connecting to remote database...\nWould push these migrations:\n • 000205_production_guards.sql\n • 000206_uat_campaign_support.sql\nFinished supabase db push.\n";
    expect(pendingFromDryRun(out)).toEqual(["000205_production_guards.sql", "000206_uat_campaign_support.sql"]);
    expect(pendingFromDryRun("Connecting to remote database...\nRemote database is up to date.\n")).toEqual([]);
    expect(pendingFromApplied(["000204_a.sql", "000205_b.sql"], ["000204"])).toEqual(["000205_b.sql"]);
  });

  it("redacts any connection string and the password", () => {
    const text = `failed to connect to ${POOLER}: password ${PW} rejected`;
    const out = redact(text, POOLER);
    expect(out).not.toContain(PW);
    expect(out).not.toMatch(/postgres(ql)?:\/\//);
    expect(out).toContain("<db-url>");
  });
});

describe("production-migrate steps: the CLI refuses before spawning anything", () => {
  const run = (args: string[], env: Record<string, string | undefined>) =>
    spawnSync(process.execPath, [path.join(ROOT, "scripts/prod/migrate.mjs"), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { PATH: process.env.PATH, NODE_ENV: "test", ...env },
      timeout: 30_000,
    });

  it("the production target outside GitHub Actions exits 2 for every step and never echoes the URL", () => {
    for (const step of ["guard", "dry-run", "dump", "apply", "verify"]) {
      const r = run([step], { PRODUCTION_DB_URL: POOLER, SUPABASE_PROJECT_REF_PRODUCTION: REF });
      expect(r.status, step).toBe(2);
      expect(r.stderr).toContain("REFUSED: the production target runs only in GitHub Actions");
      expect(r.stdout + r.stderr).not.toContain(PW);
    }
  });

  it("the rehearsal refuses a hosted URL; an unknown step is a usage error", () => {
    const r = run(["apply", "--rehearse-local"], { REHEARSAL_DB_URL: POOLER });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("must point at a loopback host");
    expect(r.stdout + r.stderr).not.toContain(PW);
    expect(run(["push"], {}).status).toBe(2);
  });
});

/**
 * Environments plan C6/F: the demo size check after each reset (scripts/demo/quota-check.mjs) reads only the database
 * size, with the demo read-only URL checked by the target guard, and fails the run at the critical level (70 % of the
 * Free plan). psql is a fake; synthetic refs and passwords only.
 */
import { describe, expect, it } from "vitest";
import { CRITICAL_RATIO, FREE_DB_BYTES, runQuotaCheck, sizeLevel } from "@/scripts/demo/quota-check.mjs";

const STAGING = "stagingrefaaaaaaaaaa";
const PRODUCTION = "productionrefbbbbbbb";
const DEMO = "demorefccccccccccccc";
const PW = "Fixture-Pw/Marker+not-real";
const ro = (ref: string) => `postgresql://clinicos_drift_ro.${ref}:${encodeURIComponent(PW)}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
const VARS = { SUPABASE_PROJECT_REF_STAGING: STAGING, SUPABASE_PROJECT_REF_PRODUCTION: PRODUCTION, SUPABASE_PROJECT_REF_DEMO: DEMO, DEMO_DB_URL_RO: ro(DEMO) };

function fakePsql(stdout: string, status = 0, stderr = "") {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const spawnImpl = (_cmd: string, args: string[], opts: { env: Record<string, string> }) => {
    calls.push({ args, env: opts.env });
    return { status, stdout, stderr };
  };
  return { calls, spawnImpl };
}

describe("demo quota check", () => {
  it.each([
    [0, "ok"],
    [FREE_DB_BYTES * 0.6 - 1, "ok"],
    [FREE_DB_BYTES * 0.6, "warning"],
    [FREE_DB_BYTES * CRITICAL_RATIO - 1, "warning"],
    [FREE_DB_BYTES * CRITICAL_RATIO, "critical"],
  ])("%s bytes is %s", (bytes, level) => {
    expect(sizeLevel(bytes)).toBe(level);
  });

  it("passes below critical, reading only the size in a read-only transaction with the password in PGPASSWORD", () => {
    const psql = fakePsql("123000000\n");
    const r = runQuotaCheck({ vars: VARS, spawnImpl: psql.spawnImpl as never });
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toBe("quota-check: demo database 123000000 bytes = 24.6 % of the Free plan's 500000000 (level ok)");
    expect(psql.calls[0].args).toEqual(["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", "select pg_catalog.pg_database_size(pg_catalog.current_database())", "-c", "rollback"]);
    expect(psql.calls[0].args.join(" ")).not.toContain(PW);
    expect(psql.calls[0].env.PGPASSWORD).toBe(PW);
  });

  it("warns at 60 % and fails the run at 70 %", () => {
    expect(runQuotaCheck({ vars: VARS, spawnImpl: fakePsql("310000000").spawnImpl as never }).lines.join("\n")).toContain("::warning::demo database at 62.0 %");
    const critical = runQuotaCheck({ vars: VARS, spawnImpl: fakePsql("350000000").spawnImpl as never });
    expect(critical.exitCode).toBe(1);
    expect(critical.lines.join("\n")).toContain("CRITICAL");
  });

  it("refuses the staging or production read-only URL without connecting", () => {
    for (const ref of [STAGING, PRODUCTION]) {
      const psql = fakePsql("1");
      const r = runQuotaCheck({ vars: { ...VARS, DEMO_DB_URL_RO: ro(ref) }, spawnImpl: psql.spawnImpl as never });
      expect(r.exitCode).toBe(2);
      expect(r.lines.join("\n")).toContain("REFUSED DEMO_DB_URL_RO");
      expect(psql.calls).toEqual([]);
    }
  });

  it("exits 2 on a psql failure (password redacted) or a non-numeric answer", () => {
    const failed = runQuotaCheck({ vars: VARS, spawnImpl: fakePsql("", 2, `could not connect with ${PW}`).spawnImpl as never });
    expect(failed.exitCode).toBe(2);
    expect(failed.lines.join("\n")).not.toContain(PW);
    expect(runQuotaCheck({ vars: VARS, spawnImpl: fakePsql("lots").spawnImpl as never }).exitCode).toBe(2);
  });
});

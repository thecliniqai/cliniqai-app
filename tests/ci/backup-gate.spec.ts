/**
 * Environments plan C9 (FT-02; PO decision D6): the production fresh-backup gate of production.yml. The newest
 * production row of ops.backup_runs must be `ok` and younger than 2 hours, or the migration does not run. The migrate
 * job reads the table with the owner URL it already holds (no dependency on migration 000214); the plan job's advisory
 * run reads ops.backup_freshness with the read-only role and only warns. The first run of an empty project is skipped. Synthetic refs and passwords only; no connection is made (psql is a fake that records its call).
 * The SQL function itself: supabase/tests/database/ops_backup_freshness.test.sql.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADVISORY_FRESHNESS_SQL,
  BACKUP_GATE_IMPLEMENTED,
  FRESHNESS_SQL,
  MAX_BACKUP_AGE_HOURS,
  gatePsqlArgs,
  judgeFreshness,
  runBackupGate,
} from "@/scripts/prod/backup-gate.mjs";

const STAGING = "stagingrefaaaaaaaaaa";
const PRODUCTION = "productionrefbbbbbbb";
const DEMO = "demorefccccccccccccc";
const PW = "Fixture-Pw/Marker+not-real";
const REFS = { SUPABASE_PROJECT_REF_STAGING: STAGING, SUPABASE_PROJECT_REF_PRODUCTION: PRODUCTION, SUPABASE_PROJECT_REF_DEMO: DEMO };
const pooler = (role: string, ref: string) =>
  `postgresql://${role}.${ref}:${encodeURIComponent(PW)}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
const VARS = { ...REFS, PRODUCTION_DB_URL: pooler("postgres", PRODUCTION), PATH: "/usr/bin:/bin" };
const RO_VARS = { ...REFS, PRODUCTION_DB_URL_RO: pooler("clinicos_drift_ro", PRODUCTION), PATH: "/usr/bin:/bin" };

type Call = { cmd: string; args: string[]; env: Record<string, string> };
function fakePsql(result: { status: number; stdout?: string; stderr?: string }) {
  const calls: Call[] = [];
  const spawnImpl = ((cmd: string, args: string[], opts: { env: Record<string, string> }) => {
    calls.push({ cmd, args, env: opts.env });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }) as never;
  return { calls, spawnImpl };
}

describe("judgeFreshness", () => {
  it("passes only an ok run younger than the limit", () => {
    expect(MAX_BACKUP_AGE_HOURS).toBe(2);
    expect(judgeFreshness("ok|0\n")).toEqual({ fresh: true, reason: "the newest production backup is ok and 0 min old (limit 2 h)" });
    expect(judgeFreshness("ok|7199").fresh).toBe(true);
    expect(judgeFreshness("ok|7200")).toEqual({ fresh: false, reason: "the newest production backup is 2 h 0 min old (limit 2 h)" });
    expect(judgeFreshness("ok|46800").reason).toBe("the newest production backup is 13 h 0 min old (limit 2 h)");
  });

  it("refuses a failed newest run, even a minute old (an older ok run does not count)", () => {
    expect(judgeFreshness("failed|60")).toEqual({ fresh: false, reason: "the newest production backup FAILED (started 1 min ago)" });
  });

  it("refuses no row, several rows, a malformed row and a start far in the future", () => {
    expect(judgeFreshness("")).toEqual({ fresh: false, reason: "no production backup is recorded in ops.backup_runs" });
    expect(judgeFreshness("ok|1\nok|2").fresh).toBe(false);
    expect(judgeFreshness("running|1").reason).toBe("the backup record query returned an unexpected row");
    expect(judgeFreshness("ok|").fresh).toBe(false);
    expect(judgeFreshness("ok|-3600").reason).toContain("in the future");
    expect(judgeFreshness("ok|-60").fresh).toBe(true); // small clock skew between the job and the database
  });
});

describe("runBackupGate", () => {
  it("is the built gate (check-readiness reads this flag)", () => {
    expect(BACKUP_GATE_IMPLEMENTED).toBe(true);
  });

  it("migrate: a fresh ok backup passes; the owner URL reads ops.backup_runs itself in one read-only transaction, psql gets only PATH + PG*", () => {
    const { calls, spawnImpl } = fakePsql({ status: 0, stdout: "ok|1500\n" });
    const r = runBackupGate({ vars: { ...VARS, UNRELATED_SECRET: "x" }, spawnImpl });
    expect(r).toEqual({ exitCode: 0, lines: ["backup-gate: the newest production backup is ok and 25 min old (limit 2 h)"] });
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("psql");
    expect(calls[0].args).toEqual(gatePsqlArgs());
    expect(calls[0].args).toEqual(["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", FRESHNESS_SQL, "-c", "rollback"]);
    // No dependency on migration 000214: the enforcing read never calls ops.backup_freshness.
    expect(FRESHNESS_SQL).toContain("from ops.backup_runs where environment = 'production' order by started_at desc, id desc limit 1");
    expect(FRESHNESS_SQL).not.toContain("backup_freshness");
    expect(Object.keys(calls[0].env).sort()).toEqual(["PATH", "PGCONNECT_TIMEOUT", "PGDATABASE", "PGHOST", "PGPASSWORD", "PGPORT", "PGSSLMODE", "PGUSER"]);
    expect(calls[0].env.PGUSER).toBe(`postgres.${PRODUCTION}`);
    expect(calls[0].env.PGSSLMODE).toBe("require");
    expect(calls[0].args.join(" ")).not.toContain(PW);
  });

  it("a stale or failed backup fails the migrate job (exit 1) with the one-line fix", () => {
    for (const stdout of ["ok|9000", "failed|60", ""]) {
      const r = runBackupGate({ vars: VARS, spawnImpl: fakePsql({ status: 0, stdout }).spawnImpl });
      expect(r.exitCode).toBe(1);
      expect(r.lines[0]).toMatch(/^::error title=Fresh-backup gate::/);
      expect(r.lines[0]).toContain("gcloud run jobs execute clinicos-backup --region asia-south1 --wait");
    }
  });

  it("--advisory (the plan job) reads ops.backup_freshness with the read-only role and only warns", () => {
    const { calls, spawnImpl } = fakePsql({ status: 0, stdout: "ok|9000" });
    const r = runBackupGate({ vars: RO_VARS, advisory: true, spawnImpl });
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toMatch(/^::warning title=Fresh-backup gate::the newest production backup is 2 h 30 min old/);
    expect(calls[0].args).toEqual(["-v", "ON_ERROR_STOP=1", "-qAt", "-c", "begin read only", "-c", ADVISORY_FRESHNESS_SQL, "-c", "rollback"]);
    expect(ADVISORY_FRESHNESS_SQL).toBe("select status || '|' || age_seconds::text from ops.backup_freshness('production')");
    expect(calls[0].env.PGUSER).toBe(`clinicos_drift_ro.${PRODUCTION}`);
    // The plan job never holds the owner URL; advisory with only the owner URL is refused (as a warning).
    const owner = runBackupGate({ vars: VARS, advisory: true, spawnImpl: fakePsql({ status: 0, stdout: "ok|1" }).spawnImpl });
    expect(owner.exitCode).toBe(0);
    expect(owner.lines[0]).toContain("::warning title=Fresh-backup gate::REFUSED PRODUCTION_DB_URL_RO");
  });

  it("--advisory before migration 000214 is applied: a missing function is a warning, not a failure", () => {
    const stderr = 'psql:<stdin>:1: ERROR:  function ops.backup_freshness(unknown) does not exist\nLINE 1: select ...\n';
    const r = runBackupGate({ vars: RO_VARS, advisory: true, spawnImpl: fakePsql({ status: 1, stderr }).spawnImpl });
    expect(r.exitCode).toBe(0);
    expect(r.lines).toEqual([
      "::warning title=Fresh-backup gate::ops.backup_freshness does not exist yet (migration 000214 is still pending); the migrate job checks the backup record with the owner URL",
    ]);
  });

  it("FIRST_RUN=true is skipped without any connection (empty project, no read-only role yet)", () => {
    const { calls, spawnImpl } = fakePsql({ status: 2 });
    const r = runBackupGate({ vars: { FIRST_RUN: "true" }, spawnImpl });
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toContain("first run");
    expect(calls).toHaveLength(0);
  });

  it("refuses a missing URL, staging's or demo's project and a local URL (exit 2, no connection)", () => {
    for (const vars of [
      { ...REFS },
      { ...REFS, PRODUCTION_DB_URL_RO: pooler("clinicos_drift_ro", PRODUCTION) }, // migrate never falls back to the RO URL
      { ...REFS, PRODUCTION_DB_URL: pooler("postgres", STAGING) },
      { ...REFS, PRODUCTION_DB_URL: pooler("postgres", DEMO) },
      { ...REFS, PRODUCTION_DB_URL: "postgresql://postgres:pw@127.0.0.1:54322/postgres" },
    ]) {
      const { calls, spawnImpl } = fakePsql({ status: 0, stdout: "ok|1" });
      const r = runBackupGate({ vars, spawnImpl });
      expect(r.exitCode).toBe(2);
      expect(r.lines[0]).toContain("REFUSED PRODUCTION_DB_URL:");
      expect(r.lines.join("\n")).not.toContain(PW);
      expect(calls).toHaveLength(0);
    }
  });

  it("on a runner, refuses any branch but main", () => {
    const r = runBackupGate({ vars: { ...VARS, GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/feature/v2" }, spawnImpl: fakePsql({ status: 0, stdout: "ok|1" }).spawnImpl });
    expect(r.exitCode).toBe(2);
    expect(r.lines[0]).toContain("refs/heads/main");
  });

  it("a read error in migrate is exit 2 (no bypass) and never echoes the URL or password", () => {
    const url = VARS.PRODUCTION_DB_URL;
    const r = runBackupGate({
      vars: VARS,
      spawnImpl: fakePsql({ status: 2, stderr: `psql: error: connection to ${url} failed: timeout\n` }).spawnImpl,
    });
    expect(r.exitCode).toBe(2);
    expect(r.lines[0]).toMatch(/^::error title=Fresh-backup gate::reading the backup record failed \(exit 2\)/);
    expect(r.lines[0]).not.toContain(PW);
    expect(r.lines[0]).not.toContain(encodeURIComponent(PW));
  });

  it("an advisory read error (e.g. the grant is missing) names the bootstrap grant, as a warning", () => {
    const url = RO_VARS.PRODUCTION_DB_URL_RO;
    const r = runBackupGate({
      vars: RO_VARS,
      advisory: true,
      spawnImpl: fakePsql({ status: 1, stderr: `psql: error: connection to ${url} failed: permission denied for function backup_freshness\n` }).spawnImpl,
    });
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toMatch(/^::warning /);
    expect(r.lines[0]).toContain("production-bootstrap.sql block 4");
    expect(r.lines[0]).not.toContain(PW);
    expect(r.lines[0]).not.toContain(encodeURIComponent(PW));
  });

  it("writes the verdict to the job summary", () => {
    const summaryFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gate-")), "summary.md");
    runBackupGate({ vars: VARS, summaryFile, spawnImpl: fakePsql({ status: 0, stdout: "failed|30" }).spawnImpl });
    expect(fs.readFileSync(summaryFile, "utf8")).toContain("### Fresh-backup gate\n\n**Not fresh:** the newest production backup FAILED");
  });
});

/**
 * Environments plan C8 / C5 / C9: the production readiness check fails on the security.txt placeholder, on a
 * production.yml that does not run the enforcing fresh-backup gate, on a real-looking id committed into the bootstrap
 * SQL, and on an unhealthy or schema-behind production app. No network (fetch is a fake). The gate itself:
 * tests/ci/backup-gate.spec.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BOOTSTRAP_SQL, PRODUCTION_WORKFLOW, liveChecks, parseArgs, repoChecks } from "@/scripts/prod/check-readiness.mjs";
import { BACKUP_GATE_IMPLEMENTED } from "@/scripts/prod/backup-gate.mjs";

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-"));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
const READY_SEC = "# comment mentions REPLACE-ME\nContact: mailto:security@clinic.example.test\nExpires: 2027-06-30T00:00:00.000Z\n";
// A synthetic bootstrap file with the same placeholders as the committed one.
const SQL = "insert into public.platform_admins (user_id, granted_by) values ('<admin-user-uuid>', null);\nselect platform.create_plan_price('standard', 'flat_recurring', 149900, 1800, false, '<live plan id>', '<effective-from>');\n";
// The enforcing gate step as production.yml writes it (the plan job's --advisory step alone is not enough).
const WORKFLOW = "      - name: Fresh-backup gate\n        run: node scripts/prod/backup-gate.mjs\n";
const byId = (checks: { id: string; ok: boolean }[]) => Object.fromEntries(checks.map((c) => [c.id, c.ok]));

describe("production readiness: repository checks", () => {
  it("the committed repository: the backup gate is built and wired (C9); security.txt still holds placeholders", () => {
    expect(BACKUP_GATE_IMPLEMENTED).toBe(true);
    expect(byId(repoChecks())).toEqual({ "security-txt": false, "backup-gate": true, "bootstrap-sql": true });
  });

  it.each([
    ["the advisory step only", WORKFLOW.replace("backup-gate.mjs", "backup-gate.mjs --advisory")],
    ["the BACKUP-GATE-TODO marker", `${WORKFLOW}      # BACKUP-GATE-TODO\n`],
    ["no gate step", "      - run: echo migrate\n"],
  ])("fails the backup-gate check when production.yml has %s", (_label, workflow) => {
    const root = repo({ "public/.well-known/security.txt": READY_SEC, [BOOTSTRAP_SQL]: SQL, [PRODUCTION_WORKFLOW]: workflow });
    expect(byId(repoChecks({ root, backupGateImplemented: true }))["backup-gate"]).toBe(false);
  });

  it("fails the backup-gate check while the gate is not built, even when the step is wired", () => {
    const root = repo({ "public/.well-known/security.txt": READY_SEC, [BOOTSTRAP_SQL]: SQL, [PRODUCTION_WORKFLOW]: WORKFLOW });
    expect(byId(repoChecks({ root, backupGateImplemented: false }))["backup-gate"]).toBe(false);
  });

  it("passes once the contact is filled (comments may mention the placeholder) and the gate is built", () => {
    const root = repo({ "public/.well-known/security.txt": READY_SEC, [BOOTSTRAP_SQL]: SQL, [PRODUCTION_WORKFLOW]: WORKFLOW });
    expect(byId(repoChecks({ root, backupGateImplemented: true }))).toEqual({ "security-txt": true, "backup-gate": true, "bootstrap-sql": true });
  });

  it.each([
    ["an admin UUID", SQL.replace("'<admin-user-uuid>', null", "'0b5f7c1e-1111-4a2b-9c3d-123456789abc', null")],
    ["a Razorpay plan id", SQL.replace("'<live plan id>'", "'plan_Synthetic123abc'")],
  ])("fails when %s was committed into the bootstrap SQL", (_label, sql) => {
    const root = repo({ "public/.well-known/security.txt": READY_SEC, [BOOTSTRAP_SQL]: sql });
    expect(byId(repoChecks({ root, backupGateImplemented: true }))["bootstrap-sql"]).toBe(false);
  });

  it("fails when a file is missing", () => {
    expect(byId(repoChecks({ root: repo({}), backupGateImplemented: true }))).toEqual({ "security-txt": false, "backup-gate": false, "bootstrap-sql": false });
  });
});

describe("production readiness: live checks", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const fakeFetch = (health: [number, unknown], ready: [number, unknown]) =>
    (async (url: string) => {
      const [status, body] = url.endsWith("/api/health") ? health : ready;
      return { status, json: async () => body } as Response;
    }) as unknown as typeof fetch;

  it("passes a healthy bom1 release with the schema current", async () => {
    const checks = await liveChecks("https://app.clinic.example.test", fakeFetch([200, { release: SHA, region: "bom1" }], [200, { status: "ready", checks: { database: "ok", schema: "current" } }]));
    expect(byId(checks)).toEqual({ health: true, ready: true });
  });

  it("fails on another region, a missing release, a schema behind or a 503", async () => {
    const checks = await liveChecks("https://app.clinic.example.test", fakeFetch([200, { release: null, region: "iad1" }], [503, { status: "not_ready", checks: { database: "ok", schema: "behind" } }]));
    expect(checks.find((c) => c.id === "health")!.detail).toBe("no 40-hex release, region is not bom1");
    expect(checks.find((c) => c.id === "ready")!.detail).toBe("status 503, status is not ready, checks.schema is not current");
  });

  it("a failed request is a failed check, not a crash", async () => {
    const throwing = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    expect(byId(await liveChecks("https://app.clinic.example.test", throwing))).toEqual({ health: false, ready: false });
  });

  it("accepts only a bare https origin", () => {
    expect(parseArgs([])).toEqual({ origin: null });
    expect(parseArgs(["--origin", "https://app.clinic.example.test"])).toEqual({ origin: "https://app.clinic.example.test" });
    for (const bad of [["--origin", "http://app.clinic.example.test"], ["--origin", "https://app.clinic.example.test/"], ["--origin"], ["--x", "y"]]) expect(parseArgs(bad)).toBeNull();
  });
});

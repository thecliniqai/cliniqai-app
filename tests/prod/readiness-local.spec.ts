/**
 * V2-15 15-01 tracer: `node scripts/prod/check-readiness.mjs`.
 *   --local   against this build and the local stack: every production-tier check passes (or is informational) except the
 *             expected `security-txt` failure while public/.well-known/security.txt holds its REPLACE-ME placeholder (PO
 *             action 11), asserted AS a failure; a seeded test-looking provider plan id fails `plan-ids`.
 *   --pasted  the PO's pasted outputs: a production-shaped verify.txt + ready.json pass; a test plan id, a database not marked
 *             production, a test key mode or a missing catalogue fail; a secret-looking paste is refused (exit 2).
 *   --print   prints the read-only verify SQL and the commands for the PO; connects to nothing.
 * The checker reaches the local stack only through `docker exec` into its container; nothing here touches a hosted system.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { securityTxtProblems } from "@/scripts/prod/checks/security-txt.mjs";
import { EXPECTED_MIGRATION } from "@/app/api/ready/expected-migration";
import { psql } from "../helpers/sql";

const ROOT = path.resolve(__dirname, "../..");
const CHECKER = path.join(ROOT, "scripts/prod/check-readiness.mjs");
const SEEDED = "plan_FakeReadinessC15";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "readiness-"));

type Result = { id: string; status: "pass" | "fail" | "info"; detail: string; proves: string[] };

function runChecker(args: string[]) {
  const r = spawnSync(process.execPath, [CHECKER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test" },
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function results(args: string[]): { status: number | null; byId: Record<string, Result> } {
  const r = runChecker([...args, "--json"]);
  expect(r.stderr).toBe("");
  const parsed = JSON.parse(r.stdout) as { results: Result[] };
  return { status: r.status, byId: Object.fromEntries(parsed.results.map((x) => [x.id, x])) };
}

const failing = (byId: Record<string, Result>) => Object.values(byId).filter((r) => r.status === "fail").map((r) => r.id).sort();

// The readiness check reads the live platform switch. tests/api/v1-voice-bot-db.spec.ts leaves api_v1_enabled on by design (other
// files may call the API), and DB files run one at a time (vitest.config.ts fileParallelism: false), so this file puts the
// production default (off) in place for its own run and restores whatever it found.
let apiV1Before = "f";
beforeAll(() => {
  apiV1Before = psql("select api_v1_enabled from public.platform_settings where id")[0] ?? "f";
  psql("update public.platform_settings set api_v1_enabled = false where id");
});

afterAll(() => {
  psql(`update public.platform_settings set api_v1_enabled = ${apiV1Before === "t" ? "true" : "false"} where id`);
  psql(`delete from public.plan_prices where provider_plan_id = '${SEEDED}'`);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("check-readiness --local (this build + the local stack)", () => {
  it("passes every production-tier check except security.txt, which fails while it holds REPLACE-ME", () => {
    const { status, byId } = results(["--local"]);
    expect(status).toBe(1);
    expect(failing(byId)).toEqual(["security-txt"]);
    expect(byId["security-txt"].detail).toContain("REPLACE-ME");
    for (const id of ["env-schema", "dev-shortcuts", "api-v1-default-off", "reference-rows", "environment-row", "plan-ids", "migrations-current", "migrate-workflow"]) {
      expect(byId[id]?.status, `${id}: ${byId[id]?.detail}`).toBe("pass");
    }
    expect(byId["migrations-current"].detail).toContain(EXPECTED_MIGRATION);
  });

  it("prints the §17.1 lines it proves and the failing one", () => {
    const r = runChecker(["--local"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/§17\.1 lines this run proves[\s\S]*api-v1 \(off by default/);
    expect(r.stdout).toMatch(/§17\.1 lines with a failing check:\n {2}- incident \(security contact published\)/);
    expect(r.stdout).toContain("RESULT: 1 check(s) failed");
  });

  it("fails plan-ids on a seeded test-looking provider plan id (production tier)", () => {
    psql(
      "insert into public.plan_prices (plan_id, billing_model, base_amount_paise, tax_rate_bp, \"interval\", interval_count, provider_plan_id, active_from) " +
        `select id, 'flat_recurring', 149900, 1800, 'month', 1, '${SEEDED}', now() + interval '900 days' from public.plans where code = 'standard'`,
    );
    try {
      const { status, byId } = results(["--local"]);
      expect(status).toBe(1);
      expect(failing(byId)).toEqual(["plan-ids", "security-txt"]);
      expect(byId["plan-ids"].detail).toBe("1 plan_prices row(s) carry a test-looking provider plan id");
    } finally {
      psql(`delete from public.plan_prices where provider_plan_id = '${SEEDED}'`);
    }
    expect(failing(results(["--local"]).byId)).toEqual(["security-txt"]);
  });
});

describe("check-readiness --pasted (the PO's outputs) and --print", () => {
  const GOOD_VERIFY = [
    "environment|production",
    "guard_triggers|2",
    "api_v1_enabled|false",
    "api_v1_clinics_enabled|0",
    `latest_migration|${EXPECTED_MIGRATION}`,
    "reference_plans|3",
    "entitlement_keys|21",
    "standard_live_plan_ids|1",
    "test_like_plan_ids|0",
    "ai_plan_ids|0",
    "opd_diagnoses|1200",
    "cdci_medicines_search|50000",
  ];
  const GOOD_READY = { status: "ready", checks: { database: "ok", schema: "current" }, providers: { ai: "disabled", messaging: "configured", email: "configured", razorpay: "live" } };

  function pasted(verify: string[], ready: unknown = GOOD_READY) {
    const dir = fs.mkdtempSync(path.join(tmp, "p-"));
    fs.writeFileSync(path.join(dir, "verify.txt"), `${verify.join("\n")}\n`);
    fs.writeFileSync(path.join(dir, "ready.json"), JSON.stringify(ready));
    return dir;
  }
  const replace = (key: string, value: string) => GOOD_VERIFY.map((l) => (l.startsWith(`${key}|`) ? `${key}|${value}` : l));

  it("a production-shaped paste passes everything but the security.txt placeholder", () => {
    const { status, byId } = results(["--pasted", pasted(GOOD_VERIFY)]);
    expect(status).toBe(1);
    expect(failing(byId)).toEqual(["security-txt"]);
    expect(byId["razorpay-key-mode"].status).toBe("pass");
    expect(byId["environment-row"].status).toBe("pass");
  });

  it.each([
    ["test_like_plan_ids", "1", "plan-ids"],
    ["standard_live_plan_ids", "0", "plan-ids"],
    ["ai_plan_ids", "1", "plan-ids"],
    ["environment", "local", "environment-row"],
    ["guard_triggers", "1", "environment-row"],
    ["latest_migration", "000001", "migrations-current"],
    ["opd_diagnoses", "0", "reference-rows"],
  ])("%s=%s fails %s", (key, value, check) => {
    const { byId } = results(["--pasted", pasted(replace(key, value))]);
    expect(byId[check].status, byId[check].detail).toBe("fail");
  });

  it("a test key mode on /api/ready fails; a missing field fails; off is informational (comp fallback)", () => {
    expect(results(["--pasted", pasted(GOOD_VERIFY, { ...GOOD_READY, providers: { ...GOOD_READY.providers, razorpay: "test" } })]).byId["razorpay-key-mode"].status).toBe("fail");
    expect(results(["--pasted", pasted(GOOD_VERIFY, { ...GOOD_READY, providers: { email: "configured" } })]).byId["razorpay-key-mode"].status).toBe("fail");
    expect(results(["--pasted", pasted(GOOD_VERIFY, { ...GOOD_READY, providers: { ...GOOD_READY.providers, razorpay: "off" } })]).byId["razorpay-key-mode"].status).toBe("info");
  });

  it("refuses a paste that looks like it carries a secret, a key or an e-mail address (exit 2, nothing echoed)", () => {
    const leaks = [
      ["rzp", "live", "MARKERleak0001"].join("_"),
      "postgresql://postgres:MARKER-pw@db.example.invalid:5432/postgres",
      "owner@synthetic-clinic.example.org",
    ];
    for (const leak of leaks) {
      const r = runChecker(["--pasted", pasted([...GOOD_VERIFY, `note|${leak}`])]);
      expect(r.status, leak).toBe(2);
      expect(r.stderr).toContain("refused");
      expect(r.stdout + r.stderr).not.toContain(leak);
    }
  });

  it("--print prints the read-only verify SQL and the PO's commands; bad usage exits 2", () => {
    const r = runChecker(["--print"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("private.provider_plan_id_looks_test(provider_plan_id)");
    expect(r.stdout).toContain("/api/ready");
    expect(r.stdout).not.toMatch(/\b(insert|update|delete|drop|alter)\b/i);
    expect(runChecker([]).status).toBe(2);
    expect(runChecker(["--local", "--pasted"]).status).toBe(2);
  });

  it("security.txt: a filled-in file with a near expiry passes; placeholders, a past or far expiry fail", () => {
    const now = new Date("2026-12-13T00:00:00Z");
    const good = "Contact: mailto:security@clinic.example.org\nExpires: 2027-06-30T00:00:00.000Z\n";
    expect(securityTxtProblems(good, now)).toEqual([]);
    expect(securityTxtProblems(`# the check fails while REPLACE-ME is present\n${good}`, now)).toEqual([]);
    expect(securityTxtProblems(good.replace("security@", "REPLACE-ME@"), now)).toHaveLength(1);
    expect(securityTxtProblems(good.replace("2027-06-30", "2026-01-01"), now)).toEqual(["Expires: is in the past"]);
    expect(securityTxtProblems(good.replace("2027-06-30", "2029-01-01"), now)).toHaveLength(1);
    expect(securityTxtProblems("Expires: 2027-01-01T00:00:00Z\n", now)).toEqual(["no Contact: line"]);
  });
});

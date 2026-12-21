/**
 * V2-14 14-02: scripts/ci/db-lint-gate.mjs. An allowlisted plpgsql_check error passes, a new error fails naming it, a
 * stale allowlist entry fails, warnings never block, and output that is not a report fails closed. Fixtures only.
 */
import { describe, expect, it } from "vitest";
import { runNodeChecker } from "./run-checker";

const gate = (input: string) => runNodeChecker("db-lint-gate.mjs", ["--input", `lint-fixtures/db-lint/${input}`]);

describe("db lint gate", () => {
  it("passes when the only error is allowlisted (warnings ignored)", () => {
    const r = gate("report.json");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("allowlisted: private.ret_clinical_files_horizon 42P01");
  });

  it("fails on a new error, naming the function", () => {
    const r = gate("report-new.json");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('FAIL public.broken: 42703 column "x" does not exist');
  });

  it("fails on a stale allowlist entry when the error is gone (output with progress lines only)", () => {
    const r = gate("empty.txt");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("STALE allowlist entry");
  });

  it("fails closed on a JSON part that does not parse", () => {
    expect(gate("broken.txt").status).toBe(2);
  });
});

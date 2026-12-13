/**
 * G2 coverage gate (V2-14 14-PLAN D-5; scripts/ci/coverage-summary.mjs). Runs the script the way the CI `test` gate job
 * does, on fixture `json-summary` files: 80% lines / 70% branches per TEST_STRATEGY §9.5 domain module, a domain that
 * matches no file fails, a missing summary fails under `--enforce`, and without `--enforce` the script stays report-only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DOMAINS, evaluateCoverage, inDir } from "../../scripts/ci/coverage-summary.mjs";
import { ROOT, runChecker } from "./run-checker";

type Metric = { total: number; covered: number; skipped: number; pct: number };
type Entry = Record<"lines" | "branches" | "functions" | "statements", Metric>;

/** `[covered, total]` pairs throughout. */
const metric = (covered: number, total: number): Metric => ({ total, covered, skipped: 0, pct: total === 0 ? 100 : (covered / total) * 100 });
const entry = (lines: [number, number], branches: [number, number]): Entry => ({
  lines: metric(...lines),
  branches: metric(...branches),
  functions: metric(10, 10),
  statements: metric(...lines),
});

/** One file per domain directory, each at the given lines / branches, keyed by `prefix` + the repo-relative path. */
function summaryAt(prefix: string, lines: [number, number] = [90, 100], branches: [number, number] = [80, 100]) {
  const out: Record<string, Entry> = { total: entry([1000, 1000], [1000, 1000]) };
  for (const d of DOMAINS) for (const dir of d.dirs) out[`${prefix}${dir}file.ts`] = entry(lines, branches);
  return out;
}

const RUNNER = "/home/runner/work/clinicOS/clinicOS/";

function run(summary: unknown, ...flags: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-gate-"));
  const file = path.join(dir, "coverage-summary.json");
  if (summary !== undefined) fs.writeFileSync(file, typeof summary === "string" ? summary : JSON.stringify(summary));
  // The script appends its markdown to $GITHUB_STEP_SUMMARY when that is set (as on every CI runner) and prints it otherwise;
  // these cases read stdout, so the child runs with the variable empty (PR #62 run 49066083318 failed on CI without this).
  return runChecker(process.execPath, [path.join(ROOT, "scripts/ci/coverage-summary.mjs"), ...flags, file], ROOT, { GITHUB_STEP_SUMMARY: "" });
}

describe("coverage gate (--enforce)", () => {
  it("passes when every domain module is at or above 80 % lines and 70 % branches (keys as a CI runner writes them)", () => {
    const r = run(summaryAt(RUNNER, [80, 100], [70, 100]), "--enforce");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("coverage-gate: PASS (5 domain modules at or above 80% lines / 70% branches)");
    expect(r.stdout).toContain("coverage-gate: scheduling (appointments, waitlist) files=2 lines=80.0% branches=70.0%");
    expect(r.stdout).toContain("## Coverage (G2 gate, enforced)");
  });

  it("fails a domain under the lines floor, naming it", () => {
    const s = summaryAt(RUNNER);
    s[`${RUNNER}features/billing/file.ts`] = entry([79, 100], [90, 100]);
    const r = run(s, "--enforce");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("coverage-gate: FAIL billing lines 79.0% < 80%");
    expect(r.stderr).not.toContain("branches");
  });

  it("fails a domain under the branches floor, pooling both scheduling directories", () => {
    const s = summaryAt(RUNNER);
    // 60/87 branches over the two scheduling files = 69.0 % (the feature/v2 baseline): below 70 %.
    s[`${RUNNER}features/appointments/file.ts`] = entry([90, 100], [34, 52]);
    s[`${RUNNER}features/waitlist/file.ts`] = entry([90, 100], [26, 35]);
    const r = run(s, "--enforce");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("coverage-gate: FAIL scheduling (appointments, waitlist) branches 69.0% < 70%");
    expect(r.stdout).toContain("coverage-gate: FAIL (1 finding(s))");
  });

  it("fails a domain that matched no file (a renamed directory never passes silently)", () => {
    const s = summaryAt(RUNNER);
    delete s[`${RUNNER}lib/permissions/file.ts`];
    const r = run(s, "--enforce");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("coverage-gate: FAIL permissions matched 0 files (lib/permissions/)");
  });

  it("a missing or unreadable summary fails under --enforce", () => {
    const missing = run(undefined, "--enforce");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/coverage-gate: FAIL .*coverage-summary\.json not readable \(ENOENT\)/);
    const garbled = run("{not json", "--enforce");
    expect(garbled.status).toBe(1);
    expect(garbled.stderr).toContain("not readable");
  });
});

describe("coverage summary without --enforce (report only)", () => {
  it("exits 0 when a domain is below a floor, still listing the finding", () => {
    const s = summaryAt(RUNNER);
    s[`${RUNNER}features/queue/file.ts`] = entry([50, 100], [10, 100]);
    const r = run(s);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("coverage-gate: FAIL queue lines 50.0% < 80%");
    expect(r.stdout).toContain("(report only, exit 0)");
    expect(r.stdout).toContain("## Coverage (report only)");
  });

  it("exits 0 with a warning when the summary is missing", () => {
    const r = run(undefined);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("::warning title=coverage summary missing::");
  });
});

describe("domain path matching", () => {
  it("matches runner-absolute, local-absolute and relative keys at a segment boundary only", () => {
    expect(inDir("/home/runner/work/clinicOS/clinicOS/features/billing/service.ts", "features/billing/")).toBe(true);
    expect(inDir("/home/sid/clinicOS-wt-pr2/features/waitlist/service.ts", "features/waitlist/")).toBe(true);
    expect(inDir("features/queue/actions.ts", "features/queue/")).toBe(true);
    expect(inDir("C:\\work\\repo\\lib\\permissions\\index.ts", "lib/permissions/")).toBe(true);
    expect(inDir("/repo/features/billing-legacy/x.ts", "features/billing/")).toBe(false);
    expect(inDir("/repo/otherfeatures/billing/x.ts", "features/billing/")).toBe(false);
  });

  it("counts each file once per domain and ignores the total row", () => {
    const result = evaluateCoverage(summaryAt("/somewhere/else/")) as { domains: { name: string; files: number }[]; failures: string[] };
    expect(result.failures).toEqual([]);
    expect(result.domains.map((d) => [d.name, d.files])).toEqual([
      ["billing", 1],
      ["scheduling (appointments, waitlist)", 2],
      ["queue", 1],
      ["prescriptions", 1],
      ["permissions", 1],
    ]);
  });
});

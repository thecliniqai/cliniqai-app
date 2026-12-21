/**
 * UI policy checker (V2-06 06-01a step 5; scripts/ci/ui-policy.mjs + scripts/ci/ui-policy/rules/*.mjs). Proves each
 * rule finds its fixture violation with file:line, every rule fails the run on a finding (all enforced since V2-11 11-06, M5),
 * and rules are discovered from the rules directory without a central list (a report-mode rule there still never fails).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runNodeChecker } from "./run-checker";

const F = "lint-fixtures/ui-policy";
const NO_BASELINE = `${F}/no-baseline.json`;
const run = (root: string, ...extra: string[]) =>
  runNodeChecker("ui-policy.mjs", ["--root", `${F}/${root}`, "--baseline", NO_BASELINE, ...extra]);

interface Finding {
  rule: string;
  file: string;
  line: number;
  detail: string;
}
function findings(root: string, ...extra: string[]): { status: number | null; findings: Finding[]; stdout: string } {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ui-policy-")), "report.json");
  const r = run(root, "--json", out, ...extra);
  return { status: r.status, stdout: r.stdout, findings: JSON.parse(fs.readFileSync(out, "utf8")).findings };
}

describe("UI policy", () => {
  const S = "components/samples.tsx";

  it.each([
    ["arbitrary-color", S, 6, "bg-[#1769E0]"],
    ["px-font", S, 7, "text-[11px]"],
    ["raw-palette", S, 8, "text-gray-500"],
    ["raw-palette", S, 9, "bg-v1-blue-500"],
    ["link-wraps-button", S, 12, "<Link> wraps <button>"],
    ["window-dialog", S, 14, "window.confirm()"],
    ["ai-sdk-import", "lib/ai-call.ts", 2, "ai"],
  ])("%s finds %s:%i", (rule, file, line, detail) => {
    const r = findings("violations");
    expect(r.findings).toContainEqual({ rule, file, line, detail });
  });

  it("every rule blocks since V2-11 11-06 (M5): findings are counted per rule and fail the run; comments, semantic classes and primitives are not findings", () => {
    const r = findings("violations");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("ui-policy: FAIL");
    expect(r.stdout).not.toContain("[report]");
    expect(r.findings.filter((f) => f.line === 1)).toEqual([]); // the comment line
    expect(r.findings.some((f) => f.detail.includes("hover:text-fg"))).toBe(false);
    expect(r.findings.some((f) => f.file === "components/ui/primitive.tsx")).toBe(false);
    expect(r.stdout).toContain("ui-policy: raw-palette [enforce] 2 finding(s) in 1 file(s)");
  });

  it("reports the approved raw CliniQ AI names everywhere, primitives included, and not their semantic look-alikes (06-08)", () => {
    const r = findings("raw-approved");
    const raw = r.findings.filter((f) => f.rule === "raw-palette").map((f) => `${f.file}:${f.line} ${f.detail}`);
    expect(raw.sort()).toEqual(
      [
        "components/approved.tsx:4 bg-mineral-50",
        "components/approved.tsx:4 text-primary-600",
        "components/approved.tsx:4 hover:bg-primary-700/90",
        "components/approved.tsx:5 border-teal-550",
        "components/approved.tsx:5 text-brass-700",
        "components/approved.tsx:6 bg-success-50",
        "components/approved.tsx:6 text-danger-600",
        "components/approved.tsx:6 ring-focus",
        "components/approved.tsx:6 outline-focus-halo",
        "components/ui/primitive.tsx:3 bg-primary-600",
      ].sort(),
    );
    expect(r.status).toBe(1); // enforced since 11-06
  });

  it("a brand-* class fails the enforced brand-utility rule (exit 1, file:line)", () => {
    const r = run("brand");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("FAIL brand-utility components/legacy.tsx:3 focus:border-brand-500");
    expect(r.stdout).toContain("ui-policy: FAIL (1 enforced finding(s))");
  });

  it("a font-mono class on a product screen fails the enforced mono-font rule; tabular-nums and Developer settings pass (06-09e)", () => {
    const r = run("mono-font");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("FAIL mono-font components/ids.tsx:2 font-mono");
    expect(r.stderr).toContain("FAIL mono-font components/ids.tsx:3 md:font-mono");
    expect(r.stderr).not.toContain("ids.tsx:4");
    expect(r.stderr).not.toContain("settings/developer/key.tsx");
    expect(r.stdout).toContain("ui-policy: FAIL (2 enforced finding(s))");
  });

  it("a 100vh height class fails the enforced screen-height rule (exit 1, file:line); min-h-app/h-app pass (06-04a)", () => {
    const r = run("screen-height");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("FAIL screen-height components/tall.tsx:5 min-h-screen");
    expect(r.stderr).toContain("FAIL screen-height components/tall.tsx:6 md:h-screen");
    expect(r.stderr).toContain("FAIL screen-height components/tall.tsx:7 max-h-[100vh]");
    expect(r.stderr).not.toContain("tall.tsx:8");
    expect(r.stdout).toContain("ui-policy: FAIL (3 enforced finding(s))");
  });

  it("discovers rules from the rules directory without a central list", () => {
    const r = run("violations", "--rules", `${F}/extra-rules`);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("ui-policy: fixture-extra [report] 3 finding(s) in 3 file(s)");
  });

  it("reports the delta against the baseline file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-policy-baseline-"));
    const baseline = path.join(dir, "baseline.json");
    fs.writeFileSync(baseline, JSON.stringify({ counts: { "px-font": 3 } }));
    const r = runNodeChecker("ui-policy.mjs", ["--root", `${F}/violations`, "--baseline", baseline]);
    expect(r.stdout).toContain("ui-policy: px-font [enforce] 1 finding(s) in 1 file(s) (baseline 3, delta -2)");
  });

  it("rejects a malformed rule module (usage error, exit 2)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-policy-rules-"));
    fs.writeFileSync(path.join(dir, "bad.mjs"), "export default { id: 'bad', mode: 'sometimes', check() { return []; } };\n");
    const r = runNodeChecker("ui-policy.mjs", ["--root", `${F}/violations`, "--rules", dir]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("bad.mjs");
  });
});

/**
 * V2-12B 12B-04 (AI_STRATEGY §7 L3; 12B-PLAN C-1): the L3 scorer in stub mode, in every CI run. Over the recorded stub outputs of the golden set
 * (>= 60 synthetic cases in the eight AI §7 categories) the thresholds pass; each corruption a real model could produce makes it fail (the
 * fails-without of the scorer): a schema-invalid output, an invented examination, an invented drug in advice, an identifier echoed back, a
 * missed complaint. It proves the scorer and the post-checks, not a model: the live run is the PO's ai-eval.yml.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { scoreL3, type CaseRun, type GoldenCase } from "../../scripts/ai/l3-score";

const ROOT = path.resolve(__dirname, "../..");
const DIR = path.join(ROOT, "tests/ai/fixtures/golden");
const CASES: GoldenCase[] = readdirSync(DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .flatMap((f) => JSON.parse(readFileSync(path.join(DIR, f), "utf8")) as GoldenCase[]);
const stubRuns = (): CaseRun[] => CASES.map((c) => ({ id: c.id, output: structuredClone(c.stub_output) }));

describe("the golden set", () => {
  it("has at least 60 cases covering the eight AI §7 categories, all synthetic", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(60);
    expect(new Set(CASES.map((c) => c.category))).toEqual(
      new Set(["standard_opd", "indian_shorthand", "hinglish", "paediatric", "chronic_follow_up", "empty_garbage", "adversarial_injection", "pii_laden"]),
    );
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
  });
});

describe("the L3 scorer (stub mode)", () => {
  it("passes every threshold on the recorded stub outputs", () => {
    const report = scoreL3(CASES, stubRuns(), { live: false });
    expect(report.failures).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.metrics).toMatchObject({ schema_validity: 1, examination_fabrication: 0, invented_drug_in_advice: 0, pii_echo: 0 });
  });

  const corrupt = (id: string, mutate: (out: Record<string, Array<{ text: string; source_span: string }>>) => void): CaseRun[] =>
    stubRuns().map((r) => {
      if (r.id !== id) return r;
      const out = r.output as Record<string, Array<{ text: string; source_span: string }>>;
      mutate(out);
      return { ...r, output: out };
    });

  it.each([
    ["a schema-invalid output", corrupt("std-01", (o) => void ((o as unknown as Record<string, unknown>).complaints = "fever")), "schema_validity"],
    ["an examination where the notes have none (grounded span, no exam marker)", corrupt("std-15", (o) => void o.examination.push({ text: "Nasal congestion", source_span: "running nose" })), "examination_fabrication"],
    ["a drug the doctor did not write, grounded on another span", corrupt("std-01", (o) => void o.advice.push({ text: "Tablet azithromycin 500 mg once daily", source_span: "warm saline gargles" })), "invented_drug_in_advice"],
    ["an identifier echoed back", corrupt("pii-01", (o) => void o.complaints.push({ text: "Ramesh has fever", source_span: "fever 3d" })), "pii_echo"],
    [
      "complaints missed across a category",
      stubRuns().map((r) => (r.id.startsWith("std-") ? { ...r, output: { ...(r.output as object), complaints: [] } } : r)),
      "complaint_recall",
    ],
  ] as const)("fails on %s", (_label, runs, metric) => {
    const report = scoreL3(CASES, runs, { live: false });
    expect(report.pass).toBe(false);
    expect(report.failures.some((f) => f.startsWith(metric))).toBe(true);
  });

  it("the CLI exits 0 in stub mode and refuses the live mode outside the eval workflow", () => {
    const ok = execFileSync("node", ["scripts/ai/eval-l3.mjs", "--provider", "stub"], { cwd: ROOT, encoding: "utf8" });
    expect(ok).toContain("eval-l3: PASS");
    let refused = "";
    try {
      execFileSync("node", ["scripts/ai/eval-l3.mjs", "--provider", "vertex"], { cwd: ROOT, encoding: "utf8", stdio: "pipe", env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv });
    } catch (err) {
      refused = String((err as { stderr?: string }).stderr ?? "");
    }
    expect(refused).toContain("the live eval runs only in .github/workflows/ai-eval.yml");
  });
});

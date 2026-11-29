#!/usr/bin/env node
/**
 * The L3 eval harness (AI_STRATEGY §7; 12B-PLAN 12B-04, C-1). Runs the golden set (tests/ai/fixtures/golden/*.json, synthetic only) through the
 * scribe's prompt, schema and post-checks and scores it (scripts/ai/l3-score.ts). Writes a JSON report and exits 1 under the thresholds.
 *
 *   node scripts/ai/eval-l3.mjs --provider stub [--out <file>] [--golden <dir>]
 *       Scores each case's recorded `stub_output` (proves the scorer and the post-checks, not a model). Runs in every lane; no network.
 *   node --conditions=react-server scripts/ai/eval-l3.mjs --provider vertex --out <file>
 *       The live eval, ONLY from .github/workflows/ai-eval.yml (workflow_dispatch, environment `ai-eval`, the PO-held budget-capped eval key):
 *       refuses unless AI_EVAL_LIVE=true and GITHUB_ACTIONS=true, and needs GOOGLE_VERTEX_PROJECT, AI_MODEL_ID and GOOGLE_VERTEX_CREDENTIALS.
 *       Every request goes to asia-south1-aiplatform.googleapis.com (the adapter asserts the host). Synthetic cases only; no PHI.
 *
 * The report names case ids, metrics and failure classes only (never the model's text).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tsImport } from "tsx/esm/api";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const provider = arg("--provider") ?? "stub";
const goldenDir = resolve(REPO, arg("--golden") ?? "tests/ai/fixtures/golden");
const out = arg("--out");
if (!["stub", "vertex"].includes(provider)) {
  console.error("usage: eval-l3.mjs --provider stub|vertex [--out <file>] [--golden <dir>]");
  process.exit(2);
}

const { scoreL3, providerInput } = await tsImport("./l3-score.ts", import.meta.url);
const cases = readdirSync(goldenDir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .flatMap((f) => JSON.parse(readFileSync(join(goldenDir, f), "utf8")));

let runs;
if (provider === "stub") {
  runs = cases.map((c) => ({ id: c.id, output: c.stub_output }));
} else {
  if (process.env.AI_EVAL_LIVE !== "true" || process.env.GITHUB_ACTIONS !== "true") {
    console.error("eval-l3: the live eval runs only in .github/workflows/ai-eval.yml (AI_EVAL_LIVE=true on GitHub Actions)");
    process.exit(2);
  }
  for (const name of ["GOOGLE_VERTEX_PROJECT", "AI_MODEL_ID", "GOOGLE_VERTEX_CREDENTIALS"]) {
    if (!process.env[name]) {
      console.error(`eval-l3: ${name} is required for --provider vertex`);
      process.exit(2);
    }
  }
  const { createVertexProvider } = await tsImport("../../lib/integrations/ai/vertex.ts", import.meta.url);
  const { SCRIBE_SYSTEM_PROMPT, scribeUserBlock } = await tsImport("../../lib/integrations/ai/prompts/scribe.v1.ts", import.meta.url);
  const { scribeOutputSchema } = await tsImport("../../lib/integrations/ai/schemas/scribe.v1.ts", import.meta.url);
  const { costEstimatePaise, AI_CALL_TIMEOUT_S, AI_SCRIBE_MAX_OUTPUT_TOKENS } = await tsImport("../../lib/integrations/ai/config.ts", import.meta.url);
  const vertex = createVertexProvider({
    provider: "vertex",
    project: process.env.GOOGLE_VERTEX_PROJECT,
    location: "asia-south1",
    modelId: process.env.AI_MODEL_ID,
    credentials: process.env.GOOGLE_VERTEX_CREDENTIALS,
  });
  runs = [];
  for (const c of cases) {
    const ctx = c.context ?? {};
    const vitals = Object.entries(ctx.vitals ?? {}).map(([k, v]) => `${k} ${v}`);
    const contextLine = [ctx.age !== undefined ? `age: ${ctx.age}` : null, ctx.sex ? `sex: ${ctx.sex}` : null, vitals.length ? `vitals: ${vitals.join(", ")}` : null]
      .filter(Boolean)
      .join("; ") || "none";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_CALL_TIMEOUT_S * 1000);
    const started = Date.now();
    try {
      const r = await vertex.generateStructured({
        schema: scribeOutputSchema,
        system: SCRIBE_SYSTEM_PROMPT,
        input: { kind: "text", text: scribeUserBlock(contextLine, providerInput(c)) },
        signal: controller.signal,
        maxOutputTokens: AI_SCRIBE_MAX_OUTPUT_TOKENS,
      });
      runs.push({
        id: c.id,
        output: r.object,
        latencyMs: Date.now() - started,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        costPaise: costEstimatePaise(process.env.AI_MODEL_ID, r.inputTokens, r.outputTokens),
      });
    } catch (err) {
      runs.push({ id: c.id, output: null, latencyMs: Date.now() - started, error: err?.kind ?? "error" });
    } finally {
      clearTimeout(timer);
    }
  }
}

const report = { provider, generatedAt: new Date().toISOString(), model: provider === "vertex" ? process.env.AI_MODEL_ID : "stub", ...scoreL3(cases, runs, { live: provider === "vertex" }) };
if (out) {
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(resolve(out), `${JSON.stringify(report, null, 2)}\n`);
}
const m = report.metrics;
console.log(
  `eval-l3 (${provider}): ${report.cases} cases; schema ${m.schema_validity.toFixed(3)}, recall ${m.complaint_recall.toFixed(3)}, precision ${m.complaint_precision.toFixed(3)}, ` +
    `fabricated ${m.fabricated_item_rate.toFixed(3)}, exam fabrication ${m.examination_fabrication}, invented drugs ${m.invented_drug_in_advice}, PII echo ${m.pii_echo}` +
    (m.latency_p95_ms !== null ? `, p95 ${m.latency_p95_ms} ms` : ""),
);
if (!report.pass) {
  console.error(`eval-l3: FAIL\n  ${report.failures.join("\n  ")}`);
  process.exit(1);
}
console.log("eval-l3: PASS");

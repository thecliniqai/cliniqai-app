#!/usr/bin/env node
/**
 * Required-check gate verdict (CI speed-up R1-R3, PO 2026-12-11). The required checks `test` and `e2e` are gate jobs
 * that `needs:` the parallel jobs doing the work (Vitest shards and the database job; e2e shards and the latency
 * budgets) plus the `changes` classifier, and run with `if: always()`. GitHub reports a skipped job as a success, so
 * the gate must never be skipped and must decide itself:
 *   - `changes` must have succeeded (otherwise nothing below can be trusted): FAIL;
 *   - docs-only change (`changes` output `docs_only` == "true"): every other needed job must be `skipped` (or
 *     `success`): PASS with "skipped: docs-only change";
 *   - otherwise every other needed job must be `success`; `failure`, `cancelled` or `skipped` FAILS.
 *
 * SECURITY-SENSITIVE: changes to this file get the adversarial review (TEST_STRATEGY §8).
 * Input: the `needs` context as JSON in NEEDS_JSON (`${{ toJSON(needs) }}` through `env:`).
 * Usage: NEEDS_JSON=… node scripts/ci/needs-gate.mjs --gate <name> [--summary <file>]
 * Exit 0 = pass, 1 = a needed job did not pass, 2 = usage / unreadable input.
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @param {Record<string, { result?: string, outputs?: Record<string, string> }>} needs
 * @returns {{ pass: boolean, docsOnly: boolean, lines: string[] }}
 */
export function verdict(needs) {
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
    return { pass: false, docsOnly: false, lines: ["the needs context is missing or not an object"] };
  }
  const changes = needs.changes;
  if (!changes || changes.result !== "success") {
    return { pass: false, docsOnly: false, lines: [`\`changes\` did not succeed (result: ${changes?.result ?? "missing"}): cannot classify the run`] };
  }
  const docsOnly = changes.outputs?.docs_only === "true";
  const others = Object.entries(needs).filter(([id]) => id !== "changes");
  if (others.length === 0) return { pass: false, docsOnly, lines: ["no job to gate besides `changes`"] };
  const ok = docsOnly ? new Set(["skipped", "success"]) : new Set(["success"]);
  const bad = others.filter(([, n]) => !ok.has(n?.result));
  const lines = others.map(([id, n]) => `- \`${id}\`: ${n?.result ?? "missing"}`);
  if (docsOnly && bad.length === 0) lines.unshift("**skipped: docs-only change** (static and security ran in full)");
  if (bad.length > 0) {
    lines.unshift(`**${bad.length} needed job(s) did not ${docsOnly ? "skip or pass" : "pass"}:** ${bad.map(([id]) => `\`${id}\``).join(", ")}`);
  }
  return { pass: bad.length === 0, docsOnly, lines };
}

function main() {
  const gi = process.argv.indexOf("--gate");
  const gate = gi > -1 ? process.argv[gi + 1] : undefined;
  if (!gate) {
    console.error("usage: NEEDS_JSON=… needs-gate.mjs --gate <name> [--summary <file>]");
    process.exit(2);
  }
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS_JSON ?? "");
  } catch {
    console.error("needs-gate: NEEDS_JSON is not valid JSON");
    process.exit(2);
  }
  const v = verdict(needs);
  const text = [`### Gate \`${gate}\`: ${v.pass ? "PASS" : "FAIL"}`, "", ...v.lines].join("\n");
  console.log(text);
  const si = process.argv.indexOf("--summary");
  if (si > -1 && process.argv[si + 1]) appendFileSync(process.argv[si + 1], `${text}\n`);
  process.exit(v.pass ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

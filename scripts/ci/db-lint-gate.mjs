#!/usr/bin/env node
/**
 * `supabase db lint` gate (V2-14 14-02, SVP §2). Reads the JSON the CLI prints (`npx supabase db lint --local --level
 * error --fail-on none`) on stdin or from a file and fails on any error-level issue that is not on the exact allowlist
 * (scripts/ci/db-lint-allowlist.json: function + SQLSTATE + message, with a reason). A stale allowlist entry fails too,
 * so an exception disappears with its cause. Output with no JSON array (no issue) passes, unless an allowlist entry is then stale.
 *
 * Usage: npx supabase db lint ... | node scripts/ci/db-lint-gate.mjs [--allowlist <file>] [--input <file>]
 * Exit 0 pass, 1 violation, 2 input error (a JSON part that does not parse fails closed).
 */
import { readFileSync } from "node:fs";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const raw = readFileSync(arg("--input") ?? 0, "utf8");
const allowlist = JSON.parse(readFileSync(arg("--allowlist") ?? "scripts/ci/db-lint-allowlist.json", "utf8"));
const start = raw.indexOf("[");
let report = [];
// The CLI prints progress lines and, only when there are issues, a JSON array; its own exit status (a connection
// failure) is checked by `set -o pipefail` in the workflow.
if (start !== -1) {
  try {
    report = JSON.parse(raw.slice(start, raw.lastIndexOf("]") + 1));
  } catch {
    console.error("db-lint-gate: output is not valid JSON; failing closed");
    process.exit(2);
  }
  if (!Array.isArray(report)) process.exit(2);
}

const used = new Set();
const problems = [];
for (const entry of report) {
  for (const issue of entry?.issues ?? []) {
    if (issue?.level !== "error") continue;
    const i = allowlist.findIndex((a) => a.function === entry.function && a.sqlState === issue.sqlState && a.message === issue.message);
    if (i > -1) {
      used.add(i);
      console.log(`allowlisted: ${entry.function} ${issue.sqlState} ${issue.message}`);
    } else {
      problems.push(`${entry.function}: ${issue.sqlState ?? "?"} ${issue.message}`);
    }
  }
}
allowlist.forEach((a, i) => {
  if (!used.has(i)) problems.push(`STALE allowlist entry (no longer reported, remove it): ${a.function} ${a.sqlState} ${a.message}`);
});
if (problems.length) {
  for (const p of problems) console.error(`FAIL ${p}`);
  process.exit(1);
}
console.log("db-lint-gate: PASS");

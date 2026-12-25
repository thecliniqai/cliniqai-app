#!/usr/bin/env node
/**
 * The failed jobs of a nightly run, as one line for the "Nightly failing" issue (nightly.yml job `report-failure`).
 *
 * stdin: one JSON object per line, `{"name", "conclusion"}`, the run's jobs from the Actions API (the jobs inside `ci-full`
 * included, e.g. `ci-full / e2e-shard 3/6`). A job stopped at its time limit has the conclusion `cancelled`. When stdin names no
 * failed job (the API did not answer), the names come from `NEEDS_JSON` (`toJSON(needs)`), the reporter's own needs.
 *
 * Every name is reduced to letters, digits and ` ._/()-` before it is printed, so nothing in it can act as markdown, a mention
 * or shell text; at most 40 are listed. Always prints a line and exits 0: a reporter that fails would hide the failure.
 */
import { readFileSync } from "node:fs";

const FAILED = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
const MAX = 40;

/** @param {unknown} name */
const plain = (name) => String(name ?? "").replace(/[^A-Za-z0-9 ._/()-]/g, "").slice(0, 100).trim() || "unnamed";
/** @param {string} name @param {string} conclusion */
const entry = (name, conclusion) => (conclusion === "failure" ? plain(name) : `${plain(name)} (${conclusion === "startup_failure" ? "did not start" : "stopped or timed out"})`);

/** @param {string} ndjson @param {string | undefined} needsJson @returns {string} */
function failedJobs(ndjson, needsJson) {
  /** @type {string[]} */
  let names = [];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    try {
      const job = JSON.parse(line);
      if (FAILED.has(job?.conclusion)) names.push(entry(job.name, job.conclusion));
    } catch {
      // A broken line names no job; the others still count.
    }
  }
  if (names.length === 0) {
    try {
      names = Object.entries(JSON.parse(needsJson ?? "{}"))
        .filter(([, need]) => FAILED.has(need?.result))
        .map(([name, need]) => entry(name, need.result));
    } catch {
      names = [];
    }
  }
  if (names.length === 0) return "unknown (see the run)";
  const shown = names.slice(0, MAX).join(", ");
  return names.length > MAX ? `${shown} and ${names.length - MAX} more` : shown;
}

let input = "";
try {
  input = readFileSync(0, "utf8");
} catch {
  // No stdin: NEEDS_JSON names the jobs.
}
process.stdout.write(`${failedJobs(input, process.env.NEEDS_JSON)}\n`);

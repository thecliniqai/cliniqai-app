#!/usr/bin/env node
/**
 * Skips the scheduled nightly when this very commit already has a green scheduled nightly (cost, PO 2026-12-25).
 *
 * Reads the Actions API (`GET /repos/{repo}/actions/workflows/nightly.yml/runs?event=schedule&status=success&head_sha=…`)
 * with the job's read-only token and writes the step output `skip` = `true` or `false`. FAILS OPEN: another event, a missing
 * value, an API error, an unexpected answer or a slow one is `skip=false`, and the exit code is always 0, so the whole
 * nightly runs. Nothing is written to GitHub.
 *
 * A skipped night is itself a green scheduled run of the same commit. That is sound: it exists only because the commit had
 * a green one before it, and the first in that chain ran everything.
 *
 * Usage: GH_TOKEN, GH_REPO, EVENT, HEAD_SHA, RUN_ID in the environment; node scripts/ci/nightly-already-green.mjs
 *   [--runs-file <answer.json>]   (offline: the API's answer from a file)
 */
import { appendFileSync, readFileSync } from "node:fs";

const WORKFLOW = ".github/workflows/nightly.yml";
const { EVENT, GH_REPO, GH_TOKEN, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, HEAD_SHA, RUN_ID } = process.env;
const fileAt = process.argv.indexOf("--runs-file");

/** The green scheduled run of this commit in the API's answer, or undefined. The filters are checked again here. */
function greenRun(body) {
  if (!Array.isArray(body?.workflow_runs)) throw new Error("unexpected answer");
  return body.workflow_runs.find(
    (r) =>
      r?.event === "schedule" && r.status === "completed" && r.conclusion === "success" && r.head_sha === HEAD_SHA &&
      r.path === WORKFLOW && Number.isInteger(r.id) && String(r.id) !== RUN_ID,
  );
}

async function answer() {
  if (fileAt > -1) return JSON.parse(readFileSync(process.argv[fileAt + 1], "utf8"));
  if (!GH_TOKEN || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(GH_REPO ?? "")) throw new Error("GH_REPO and GH_TOKEN are required");
  const res = await fetch(
    `https://api.github.com/repos/${GH_REPO}/actions/workflows/nightly.yml/runs?event=schedule&status=success&head_sha=${HEAD_SHA}&per_page=20`,
    {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${GH_TOKEN}`, "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  return res.json();
}

let skip = false;
let text;
if (EVENT !== "schedule") {
  text = "started by hand: the whole nightly runs";
} else {
  try {
    if (!/^[0-9a-f]{40}$/.test(HEAD_SHA ?? "")) throw new Error("HEAD_SHA is not a commit");
    const run = greenRun(await answer());
    skip = run !== undefined;
    text = skip
      ? `skipped: commit ${HEAD_SHA.slice(0, 12)} already has a green scheduled nightly (run ${run.id}); nothing has changed since`
      : `commit ${HEAD_SHA.slice(0, 12)} has no green scheduled nightly yet: the whole nightly runs`;
  } catch (error) {
    text = `could not look up earlier runs (${error instanceof Error ? error.message : "error"}): the whole nightly runs`;
    console.log(`::warning title=Nightly lookup::${text.replace(/[\r\n%]/g, " ")}`);
  }
}
console.log(`nightly-already-green: ${text}`);
if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `skip=${skip}\n`);
if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `### Nightly: ${text}\n`);

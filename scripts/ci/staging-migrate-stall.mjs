#!/usr/bin/env node
/**
 * Staging migrate-approval stall check (forward-fix 2026-12-14). staging.yml's `migrate` job waits for the PO's approval
 * of the `staging` Environment while Vercel deploys the newer app code at once; a run left waiting for days meant the
 * staging database was behind the deployed app. This check fails when any staging.yml run has been `waiting` (the
 * Environment approval) or `pending` / `queued` / `requested` for more than 6 hours, and names the run to approve.
 *
 * Reads only the Actions API (`GET /repos/{repo}/actions/workflows/staging.yml/runs?status=…`) with the job's default
 * GITHUB_TOKEN (`actions: read`); no Supabase access, no secret, nothing written. It never approves or dispatches.
 *
 * Usage (nightly.yml job `staging-migrate-stall`): GH_TOKEN, GH_REPO (owner/name) in the environment;
 *   node scripts/ci/staging-migrate-stall.mjs [--hours 6]
 *   node scripts/ci/staging-migrate-stall.mjs --runs-file <runs.json> [--now <iso>]   (offline: a JSON array of runs)
 * Exit 0 = nothing stalled, 1 = a run is stalled (message on stderr, in $GITHUB_STEP_SUMMARY and as the step output
 * `message`), 2 = usage / API error.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

/** Run statuses that mean "not started its work yet": the Environment approval wait and the queue states before it. */
export const STALL_STATUSES = ["waiting", "pending", "queued", "requested"];
export const DEFAULT_HOURS = 6;

/** The message the check prints for one stalled run (the PO acts on it). */
export function stallMessage(run) {
  return `staging DB is behind the deployed app; approve the migrate job at ${run.html_url}`;
}

/**
 * The runs that have sat in a stall status for more than `hours`, oldest first. The age is measured from the run's start
 * (`run_started_at`, else `created_at`): the `plan` job before the approval takes minutes, so a run this old is waiting
 * on the approval.
 */
export function findStalledRuns(runs, now, hours = DEFAULT_HOURS) {
  const limitMs = hours * 3_600_000;
  return runs
    .filter((r) => r && STALL_STATUSES.includes(r.status))
    .map((r) => ({ run: r, since: Date.parse(r.run_started_at ?? r.created_at) }))
    .filter(({ since }) => Number.isFinite(since) && now.getTime() - since > limitMs)
    .sort((a, b) => a.since - b.since)
    .map(({ run }) => run);
}

async function fetchRuns(repo, token) {
  const seen = new Map();
  for (const status of STALL_STATUSES) {
    const url = `https://api.github.com/repos/${repo}/actions/workflows/staging.yml/runs?status=${status}&per_page=100`;
    const res = await fetch(url, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for status=${status}`);
    const body = await res.json();
    for (const r of body.workflow_runs ?? []) seen.set(r.id, r);
  }
  return [...seen.values()];
}

function arg(name) {
  const at = process.argv.indexOf(name);
  return at > -1 ? process.argv[at + 1] : undefined;
}

async function main() {
  const hours = arg("--hours") === undefined ? DEFAULT_HOURS : Number(arg("--hours"));
  if (!Number.isFinite(hours) || hours <= 0) {
    console.error("staging-migrate-stall: --hours must be a positive number");
    return 2;
  }
  const now = arg("--now") ? new Date(arg("--now")) : new Date();
  let runs;
  try {
    const file = arg("--runs-file");
    if (file) {
      runs = JSON.parse(fs.readFileSync(file, "utf8"));
    } else {
      const repo = process.env.GH_REPO;
      const token = process.env.GH_TOKEN;
      if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !token) {
        console.error("staging-migrate-stall: GH_REPO (owner/name) and GH_TOKEN are required");
        return 2;
      }
      runs = await fetchRuns(repo, token);
    }
  } catch (err) {
    console.error(`staging-migrate-stall: ${err instanceof Error ? err.message : "could not read the runs"}`);
    return 2;
  }
  if (!Array.isArray(runs)) {
    console.error("staging-migrate-stall: expected a JSON array of runs");
    return 2;
  }

  const stalled = findStalledRuns(runs, now, hours);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (stalled.length === 0) {
    console.log(`staging-migrate-stall: no staging.yml run waiting or pending for more than ${hours} h`);
    if (summary) fs.appendFileSync(summary, `### Staging migrations: no run waiting more than ${hours} h\n`);
    return 0;
  }
  const lines = stalled.map((r) => {
    const hoursWaiting = Math.floor((now.getTime() - Date.parse(r.run_started_at ?? r.created_at)) / 3_600_000);
    return `${stallMessage(r)} (status ${r.status}, ${hoursWaiting} h, commit ${String(r.head_sha ?? "").slice(0, 12)})`;
  });
  for (const line of lines) console.error(`::error title=Staging migrations waiting::${line}`);
  // The nightly reporter puts the oldest run's message into the "Nightly failing" issue (job output `message`).
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `message=${stallMessage(stalled[0])}\n`);
  if (summary) {
    fs.appendFileSync(
      summary,
      [`### Staging migrations waiting more than ${hours} h`, "", ...lines.map((l) => `- ${l}`), ""].join("\n"),
    );
  }
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code));
}

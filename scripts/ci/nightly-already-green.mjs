#!/usr/bin/env node
/**
 * Skips the scheduled nightly when this very commit already has a green scheduled nightly that ran every lane (cost, PO
 * 2026-12-25).
 *
 * Reads the Actions API (the nightly.yml runs of this commit, then each candidate's jobs) with the job's read-only token
 * and writes the step output `skip` = `true` or `false`. FAILS OPEN: another event, a missing value, an API error, an
 * unexpected answer or a slow one is `skip=false`, and the exit code is always 0, so the whole nightly runs. Nothing is
 * written to GitHub.
 *
 * A skipped night is itself a green scheduled run, but never a reason to skip the next one: only a run whose own jobs
 * succeeded is (nightly-full-run.mjs). When that run is re-run later and fails, the next night runs everything.
 *
 * Usage: GH_TOKEN, GH_REPO, EVENT, HEAD_SHA, RUN_ID in the environment; node scripts/ci/nightly-already-green.mjs
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ranEveryLane } from "./nightly-full-run.mjs";

const WORKFLOW = ".github/workflows/nightly.yml";

/**
 * @param {{ vars?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ skip: boolean, text: string, failed?: boolean }>}
 */
export async function alreadyGreen({ vars = process.env, fetchImpl = globalThis.fetch } = {}) {
  const { EVENT, GH_REPO = "", GH_TOKEN, HEAD_SHA = "", RUN_ID } = vars;
  if (EVENT !== "schedule") return { skip: false, text: "started by hand: the whole nightly runs" };
  try {
    if (!/^[0-9a-f]{40}$/.test(HEAD_SHA)) throw new Error("HEAD_SHA is not a commit");
    if (!GH_TOKEN || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(GH_REPO)) throw new Error("GH_REPO and GH_TOKEN are required");
    const getJson = async (path) => {
      const res = await fetchImpl(`https://api.github.com/repos/${GH_REPO}${path}`, {
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${GH_TOKEN}`, "X-GitHub-Api-Version": "2022-11-28" },
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status !== 200) throw new Error(`GitHub API ${res.status}`);
      return res.json();
    };
    const body = await getJson(`/actions/workflows/nightly.yml/runs?event=schedule&status=success&head_sha=${HEAD_SHA}&per_page=100`);
    if (!Array.isArray(body?.workflow_runs)) throw new Error("the answer holds no run list");
    // The filters are checked again here.
    const candidates = body.workflow_runs.filter(
      (r) =>
        r?.event === "schedule" && r.status === "completed" && r.conclusion === "success" && r.head_sha === HEAD_SHA &&
        r.path === WORKFLOW && String(r.id) !== RUN_ID,
    );
    for (const run of candidates) {
      if (await ranEveryLane(getJson, run.id)) {
        return { skip: true, text: `skipped: every lane passed on commit ${HEAD_SHA.slice(0, 12)} in the scheduled run ${run.id}; nothing has changed since` };
      }
    }
    return { skip: false, text: `commit ${HEAD_SHA.slice(0, 12)} has no green scheduled nightly that ran every lane: the whole nightly runs` };
  } catch (error) {
    return { skip: false, failed: true, text: `could not look up earlier runs (${error instanceof Error ? error.message : "error"}): the whole nightly runs` };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { skip, text, failed } = await alreadyGreen();
  if (failed) console.log(`::warning title=Nightly lookup::${text.replace(/[\r\n%]/g, " ")}`);
  console.log(`nightly-already-green: ${text}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=${skip}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Nightly: ${text}\n`);
}

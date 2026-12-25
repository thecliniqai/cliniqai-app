#!/usr/bin/env node
/**
 * Green full run before a hand-started write to production or demo (PO 2026-12-25; review of PR #111). A normal pull
 * request runs only the smoke browser lane, so nothing else proves that the commit being released passed every lane.
 *
 * Passes only when GitHub has a successful run for exactly `GITHUB_SHA` that is one of:
 *   - `.github/workflows/ci.yml` started by `workflow_dispatch` (every dispatched run is a full run, classify-changes.mjs);
 *   - `.github/workflows/nightly.yml` started by `schedule` (it calls ci.yml). A DISPATCHED nightly does not count: its
 *     `m0-baseline` lane skips every CI job and still ends green.
 * A pull request's run never counts: it can be a smoke or docs-only run, and it tested a merge commit.
 *
 * Every field is checked again on the answer, not only in the query. Any API error, timeout or unexpected answer is a
 * refusal. Reads only, with the job's own token (`actions: read`, `contents: read`), which it never prints.
 *
 * A re-run (`GITHUB_RUN_ATTEMPT` other than 1) is refused too: write tasks are started again, never repeated.
 *
 * Usage: GH_TOKEN=… node scripts/release/green-run.mjs      (the GITHUB_* values come from the runner)
 * Exit 0 = a green full run exists, 1 = none, 2 = refused (environment or API).
 */
import { pathToFileURL } from "node:url";

const API = "https://api.github.com";
const TIMEOUT_MS = 20_000;
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The runs that prove a full run: workflow file and the event that started it. */
export const FULL_RUNS = Object.freeze([
  Object.freeze({ file: "ci.yml", event: "workflow_dispatch" }),
  Object.freeze({ file: "nightly.yml", event: "schedule" }),
]);

/** True when `run` (an Actions API workflow run) is a completed, successful run of `kind` for `sha` in `repository`. */
export function isGreenFullRun(run, { file, event }, sha, repository) {
  return (
    run?.head_sha === sha &&
    run.event === event &&
    run.path === `.github/workflows/${file}` &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.repository?.full_name === repository &&
    run.head_repository?.full_name === repository
  );
}

/**
 * @param {{ vars?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ exitCode: number, lines: string[] }>}
 */
export async function findGreenRun({ vars = process.env, fetchImpl = globalThis.fetch } = {}) {
  const sha = vars.GITHUB_SHA ?? "";
  const repository = vars.GITHUB_REPOSITORY ?? "";
  const token = vars.GH_TOKEN ?? "";
  const refuse = (why) => ({ exitCode: 2, lines: [`green-run: REFUSED: ${why}`] });
  if (!SHA.test(sha)) return refuse("GITHUB_SHA is not a full commit SHA");
  if (!REPOSITORY.test(repository)) return refuse("GITHUB_REPOSITORY is not owner/name");
  if (token === "") return refuse("GH_TOKEN is not set");
  // A re-run repeats the old commit, the old workflow file and the old plan.
  if (vars.GITHUB_RUN_ATTEMPT !== "1") return refuse("this is a re-run; start a new run with task plan");
  for (const kind of FULL_RUNS) {
    const url = `${API}/repos/${repository}/actions/workflows/${kind.file}/runs?head_sha=${sha}&event=${kind.event}&status=success&per_page=100`;
    let body;
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status !== 200) return refuse(`the GitHub API answered ${res.status} for ${kind.file}`);
      body = await res.json();
    } catch (e) {
      return refuse(`the GitHub API request for ${kind.file} failed (${e instanceof Error ? e.name : "error"})`);
    }
    if (!Array.isArray(body?.workflow_runs)) return refuse(`the GitHub API answer for ${kind.file} holds no run list`);
    const run = body.workflow_runs.find((r) => isGreenFullRun(r, kind, sha, repository));
    if (run) return { exitCode: 0, lines: [`green-run: PASS ${sha}: ${kind.file} run ${Number(run.id)} (${kind.event}) passed every lane`] };
  }
  return {
    exitCode: 1,
    lines: [
      `green-run: REFUSED: no green full run for ${sha}`,
      "green-run: start one (Actions > CI > Run workflow > main), wait until it is green, then start this task again. If main moved on meanwhile, plan again first.",
    ],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv.length > 2) {
    console.error("usage: GH_TOKEN=... node scripts/release/green-run.mjs");
    process.exit(2);
  }
  const { exitCode, lines } = await findGreenRun();
  for (const line of lines) (exitCode === 0 ? console.log : console.error)(line);
  process.exit(exitCode);
}

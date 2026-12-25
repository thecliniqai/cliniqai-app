/**
 * Did this scheduled nightly run really run every lane? Shared by scripts/release/green-run.mjs (proof before a write to
 * production or demo) and scripts/ci/nightly-already-green.mjs (skip a night on a commit already proven).
 *
 * A night on an already green commit skips its lanes and still ends green, so the run's own conclusion proves nothing: the
 * full night it relied on can be re-run later and fail. Only the jobs count: each of {@link PROOF_JOBS} (the gates of the
 * unit and database tests, of the browser lane and of the device lane) must have a real `success` in the latest attempt;
 * `skipped` is not one.
 */

/** Job names as the Actions API gives them (`ci-full` is the call of ci.yml). */
export const PROOF_JOBS = Object.freeze(["ci-full / test", "ci-full / e2e", "e2e-nightly"]);
const PER_PAGE = 100;
/** Far above a nightly's 40 jobs; a longer list is an unexpected answer. */
const MAX_PAGES = 10;

/**
 * Throws on any API problem or unexpected answer; the caller decides what that means.
 * @param {(path: string) => Promise<any>} getJson GET below `/repos/{owner}/{repo}`; throws unless the answer is a 200 with JSON
 * @param {number} runId
 * @returns {Promise<boolean>}
 */
export async function ranEveryLane(getJson, runId) {
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error("a run without an id");
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await getJson(`/actions/runs/${runId}/jobs?filter=latest&per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(body?.jobs) || !Number.isSafeInteger(body.total_count)) throw new Error("the answer holds no job list");
    jobs.push(...body.jobs);
    if (jobs.length >= body.total_count) break;
    if (body.jobs.length === 0 || page === MAX_PAGES) throw new Error("the job list is incomplete");
  }
  return PROOF_JOBS.every((name) => {
    const named = jobs.filter((job) => job?.name === name);
    return named.length > 0 && named.every((job) => job.run_id === runId && job.status === "completed" && job.conclusion === "success");
  });
}

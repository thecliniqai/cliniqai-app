/**
 * The green-full-run check of production.yml and demo.yml (PO 2026-12-25, PR #111 review): only a successful dispatched
 * ci.yml run, or a scheduled nightly.yml run whose own lanes succeeded, of exactly this commit passes; every API problem is
 * a refusal.
 * The API is a fake; no request leaves the test.
 */
import { describe, expect, it } from "vitest";
import { findGreenRun } from "@/scripts/release/green-run.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const REPO = "clinicos/clinicOS";
const TOKEN = "LEAK-token";
const vars = { GITHUB_SHA: SHA, GITHUB_REPOSITORY: REPO, GH_TOKEN: TOKEN, GITHUB_RUN_ATTEMPT: "1" };
const run = (file: string, event: string, extra = {}) => ({
  id: 7,
  head_sha: SHA,
  event,
  path: `.github/workflows/${file}`,
  status: "completed",
  conclusion: "success",
  repository: { full_name: REPO },
  head_repository: { full_name: REPO },
  ...extra,
});

const PROOF = ["ci-full / test", "ci-full / e2e", "e2e-nightly"];
type Job = { name: string; run_id: number; status: string; conclusion: string | null };
const job = (id: number, name: string, conclusion: string | null = "success"): Job => ({ name, run_id: id, status: conclusion ? "completed" : "in_progress", conclusion });
const lanes = (id: number, conclusion = "success") => PROOF.map((name) => job(id, name, conclusion));

/**
 * Answers each workflow's run list without filtering, as an API that ignored the query would, and each run's jobs in pages
 * of `per_page` (a run with no entry in `jobs` ran and passed every lane; a number is that HTTP status).
 */
function api(lists: Record<string, unknown[]>, status = 200, jobs: Record<number, Job[] | number> = {}) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    const jobsOf = /runs\/(\d+)\/jobs\?(.*)/.exec(url);
    if (jobsOf) {
      const all = jobs[Number(jobsOf[1])] ?? lanes(Number(jobsOf[1]));
      if (typeof all === "number") return Response.json({}, { status: all });
      const q = new URLSearchParams(jobsOf[2]);
      const [size, page] = [Number(q.get("per_page")), Number(q.get("page"))];
      return Response.json({ total_count: all.length, jobs: all.slice(size * (page - 1), size * page) });
    }
    const file = /workflows\/([a-z.]+)\/runs/.exec(url)![1];
    return Response.json({ workflow_runs: lists[file] ?? [] }, { status });
  }) as unknown as typeof fetch;
  return { urls, fetchImpl };
}

describe("green full run", () => {
  it("passes on a dispatched CI run, or on a scheduled Nightly, of this commit", async () => {
    const ci = api({ "ci.yml": [run("ci.yml", "workflow_dispatch")] });
    expect(await findGreenRun({ vars, fetchImpl: ci.fetchImpl })).toMatchObject({ exitCode: 0 });
    expect(ci.urls[0]).toBe(`https://api.github.com/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&event=workflow_dispatch&status=success&per_page=100`);
    const nightly = api({ "nightly.yml": [run("nightly.yml", "schedule")] });
    expect(await findGreenRun({ vars, fetchImpl: nightly.fetchImpl })).toMatchObject({ exitCode: 0 });
    expect(nightly.urls[1]).toContain("nightly.yml/runs?head_sha=" + SHA + "&event=schedule&");
  });

  it.each([
    ["no run at all", {}],
    ["a dispatched Nightly (the m0-baseline lane skips every CI job)", { "nightly.yml": [run("nightly.yml", "workflow_dispatch")] }],
    ["a pull request's CI run (it can be smoke or docs-only)", { "ci.yml": [run("ci.yml", "pull_request")] }],
    ["a run of another commit", { "ci.yml": [run("ci.yml", "workflow_dispatch", { head_sha: OTHER })] }],
    ["a failed run", { "ci.yml": [run("ci.yml", "workflow_dispatch", { conclusion: "failure" })] }],
    ["a run still going", { "ci.yml": [run("ci.yml", "workflow_dispatch", { status: "in_progress", conclusion: null })] }],
    ["a fork's run", { "ci.yml": [run("ci.yml", "workflow_dispatch", { head_repository: { full_name: "attacker/clinicOS" } })] }],
    ["another workflow's run", { "ci.yml": [run("fake.yml", "workflow_dispatch")] }],
  ])("refuses %s", async (_label, lists) => {
    const r = await findGreenRun({ vars, fetchImpl: api(lists as Record<string, unknown[]>).fetchImpl });
    expect(r.exitCode).toBe(1);
    expect(r.lines[0]).toBe(`green-run: REFUSED: no green full run for ${SHA}`);
  });

  const night = (id: number) => run("nightly.yml", "schedule", { id });
  const nights = (jobs: Record<number, Job[] | number>, ...ids: number[]) => {
    const a = api({ "nightly.yml": ids.map(night) }, 200, jobs);
    return findGreenRun({ vars, fetchImpl: a.fetchImpl }).then((r) => ({ ...r, urls: a.urls }));
  };

  it("a skipped night is green but proves nothing: refused when the full night behind it was re-run and failed", async () => {
    // Night 1 (id 1) is no longer a success, so the API does not list it; nights 2 and 3 skipped every lane.
    expect((await nights({ 2: lanes(2, "skipped"), 3: lanes(3, "skipped") }, 3, 2)).exitCode).toBe(1);
  });

  it("looks at every candidate: a full night behind skipped ones passes", async () => {
    const r = await nights({ 3: lanes(3, "skipped"), 2: lanes(2, "skipped") }, 3, 2, 1);
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toContain("nightly.yml run 1 ");
  });

  it.each(PROOF)("needs a real success of %s", async (name) => {
    for (const conclusion of ["skipped", "failure", "cancelled", null]) {
      expect((await nights({ 1: lanes(1).map((j) => (j.name === name ? job(1, name, conclusion) : j)) }, 1)).exitCode, String(conclusion)).toBe(1);
    }
    expect((await nights({ 1: lanes(1).filter((j) => j.name !== name) }, 1)).exitCode, "missing").toBe(1);
    expect((await nights({ 1: [...lanes(1), job(1, name, "failure")] }, 1)).exitCode, "one of two").toBe(1);
  });

  it("reads every page of the latest attempt's jobs", async () => {
    const filler = Array.from({ length: 150 }, (_, i) => job(1, `other ${i}`));
    const r = await nights({ 1: [...filler, ...lanes(1)] }, 1);
    expect(r.exitCode).toBe(0);
    expect(r.urls.filter((u) => u.includes("/jobs?")).map((u) => u.split("?")[1])).toEqual(["filter=latest&per_page=100&page=1", "filter=latest&per_page=100&page=2"]);
    expect((await nights({ 1: [...filler, ...lanes(1, "skipped")] }, 1)).exitCode).toBe(1);
  });

  it("an API error, or a job list that is odd or cut short, refuses even when another night could pass", async () => {
    const r = await nights({ 2: 502 }, 2, 1);
    expect(r).toMatchObject({ exitCode: 2, lines: ["green-run: REFUSED: nightly.yml: the GitHub API answered 502"] });
    for (const body of [{ message: "ok" }, { total_count: 200, jobs: [] }, { total_count: 5000, jobs: lanes(1) }]) {
      const fetchImpl = (async (url: string) =>
        Response.json(url.includes("/jobs?") ? body : { workflow_runs: url.includes("nightly.yml") ? [night(1)] : [] })) as unknown as typeof fetch;
      expect((await findGreenRun({ vars, fetchImpl })).exitCode, JSON.stringify(body).slice(0, 40)).toBe(2);
    }
  });

  it("refuses on any API problem, even when the other workflow could still answer", async () => {
    const good = [run("ci.yml", "workflow_dispatch")];
    for (const status of [401, 403, 404, 500]) {
      const r = await findGreenRun({ vars, fetchImpl: api({ "ci.yml": good }, status).fetchImpl });
      expect(r.exitCode, String(status)).toBe(2);
      expect(r.lines.join()).toContain(String(status));
    }
    const nightlyOnly = (async (url: string) => {
      if (url.includes("ci.yml")) throw new TypeError("network");
      return Response.json({ workflow_runs: [run("nightly.yml", "schedule")] });
    }) as unknown as typeof fetch;
    expect((await findGreenRun({ vars, fetchImpl: nightlyOnly })).exitCode).toBe(2);
    const odd = (async () => Response.json({ message: "ok" })) as unknown as typeof fetch;
    expect((await findGreenRun({ vars, fetchImpl: odd })).exitCode).toBe(2);
  });

  it("refuses a re-run before any request, even with a green run to show", async () => {
    for (const attempt of ["2", "", undefined]) {
      const a = api({ "ci.yml": [run("ci.yml", "workflow_dispatch")] });
      const r = await findGreenRun({ vars: { ...vars, GITHUB_RUN_ATTEMPT: attempt }, fetchImpl: a.fetchImpl });
      expect(r).toEqual({ exitCode: 2, lines: ["green-run: REFUSED: this is a re-run; start a new run with task plan"] });
      expect(a.urls).toEqual([]);
    }
  });

  it("refuses a missing token, commit or repository before any request, and never prints the token", async () => {
    for (const bad of [{ GH_TOKEN: "" }, { GITHUB_SHA: "abc123" }, { GITHUB_SHA: undefined }, { GITHUB_REPOSITORY: "x/../y" }]) {
      const a = api({});
      expect((await findGreenRun({ vars: { ...vars, ...bad }, fetchImpl: a.fetchImpl })).exitCode).toBe(2);
      expect(a.urls).toEqual([]);
    }
    expect((await findGreenRun({ vars, fetchImpl: api({}, 500).fetchImpl })).lines.join("\n")).not.toContain(TOKEN);
  });
});

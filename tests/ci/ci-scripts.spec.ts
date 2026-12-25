/**
 * CI hardening scripts (V2-02 02-06):
 *   - scripts/ci/retry.mjs (IR-F8): `supabase start` is retried with cleanup and backoff, a bounded number of times,
 *     and a step that keeps failing still fails;
 *   - scripts/ci/pick-nightly-issue.mjs (AR-L1): the nightly workflow comments only on the "Nightly failing" issue
 *     its own bot opened, never on one a stranger opened with the same title.
 * They run as child processes, the way the workflows run them (nightly-already-green.mjs also with a fake API); nothing
 * touches the network.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { alreadyGreen } from "@/scripts/ci/nightly-already-green.mjs";
import { ROOT, runNodeChecker } from "./run-checker";

function counterDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ci-retry-"));
}

/** A command that fails until it has run `succeedOn` times (counting in a file), then exits 0. */
const flaky = (dir: string, succeedOn: number) => [
  process.execPath,
  "-e",
  `const f=require("path").join(${JSON.stringify(dir)},"n");const fs=require("fs");` +
    `const n=(fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0)+1;fs.writeFileSync(f,String(n));process.exit(n>=${succeedOn}?0:7);`,
];
const runs = (dir: string) => Number(fs.readFileSync(path.join(dir, "n"), "utf8"));

describe("retry.mjs (IR-F8)", () => {
  it("retries a failing step, running the cleanup between attempts, until it succeeds", () => {
    const dir = counterDir();
    const cleanup = `${JSON.stringify(process.execPath)} -e "require('fs').appendFileSync(${JSON.stringify(path.join(dir, "cleanup")).replace(/"/g, "'")}, 'x')"`;
    const r = runNodeChecker("retry.mjs", ["--attempts", "3", "--delay", "0", "--cleanup", cleanup, "--", ...flaky(dir, 3)]);
    expect(r.status).toBe(0);
    expect(runs(dir)).toBe(3);
    expect(fs.readFileSync(path.join(dir, "cleanup"), "utf8")).toBe("xx");
    expect(r.stdout).toContain("retry: succeeded on attempt 3/3");
  });

  it("gives up after the bounded number of attempts with the step's own exit code", () => {
    const dir = counterDir();
    const r = runNodeChecker("retry.mjs", ["--attempts", "2", "--delay", "0", "--", ...flaky(dir, 10)]);
    expect(r.status).toBe(7);
    expect(runs(dir)).toBe(2);
    expect(r.stderr).toContain("retry: attempt 2/2 exited 7");
  });

  it("refuses an unbounded or malformed retry", () => {
    expect(runNodeChecker("retry.mjs", ["--attempts", "50", "--", "true"]).status).toBe(2);
    expect(runNodeChecker("retry.mjs", ["--attempts", "3"]).status).toBe(2);
  });
});

describe("pick-nightly-issue.mjs (AR-L1)", () => {
  const pick = (issues: unknown, args: string[] = []) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/ci/pick-nightly-issue.mjs"), ...args], {
      input: JSON.stringify(issues),
      encoding: "utf8",
    });
    return { status: r.status, out: r.stdout.trim() };
  };
  const bot = { login: "app/github-actions", is_bot: true };
  const stranger = { login: "someone-else", is_bot: false };

  it("picks the bot's own issue even when a stranger's same-titled issue is listed first", () => {
    expect(
      pick([
        { number: 7, title: "Nightly failing", author: stranger },
        { number: 3, title: "Nightly failing", author: bot },
      ]),
    ).toEqual({ status: 0, out: "3" });
  });

  it("--title picks the bot's own issue with that title (V2-04 04-05a backup alert), never the default one", () => {
    const issues = [
      { number: 3, title: "Nightly failing", author: bot },
      { number: 9, title: "Staging backup failing", author: stranger },
      { number: 11, title: "Staging backup failing", author: bot },
    ];
    expect(pick(issues, ["--title", "Staging backup failing"])).toEqual({ status: 0, out: "11" });
    expect(pick(issues.slice(0, 2), ["--title", "Staging backup failing"])).toEqual({ status: 0, out: "" });
    expect(pick(issues, ["--title"]).status).toBe(2);
  });

  it("picks nothing when only a stranger's issue (or a near-miss title) exists, so the bot opens its own", () => {
    expect(pick([{ number: 7, title: "Nightly failing", author: stranger }])).toEqual({ status: 0, out: "" });
    expect(pick([{ number: 8, title: "Nightly failing!", author: bot }])).toEqual({ status: 0, out: "" });
    expect(pick([{ number: 9, title: "Nightly failing", author: { login: "app/github-actions", is_bot: false } }])).toEqual({
      status: 0,
      out: "",
    });
  });

  it("exits 2 on input that is not a JSON array", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/ci/pick-nightly-issue.mjs")], { input: "nope", encoding: "utf8" });
    expect(r.status).toBe(2);
  });
});

describe("nightly-failed-jobs.mjs (the jobs named in the Nightly failing issue)", () => {
  const run = (input: string, needs?: unknown) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/ci/nightly-failed-jobs.mjs")], {
      input,
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...(needs === undefined ? {} : { NEEDS_JSON: JSON.stringify(needs) }) } as unknown as NodeJS.ProcessEnv,
    });
    return { status: r.status, out: r.stdout.trim() };
  };
  const jobs = (...list: Array<[string, string | null]>) => list.map(([name, conclusion]) => JSON.stringify({ name, conclusion })).join("\n");

  it("names every failed job, those inside ci-full too, and marks one stopped at its time limit", () => {
    expect(
      run(jobs(["latency", "failure"], ["lhci", "success"], ["ci-full / e2e-shard 3/6", "failure"], ["e2e-nightly-shard 2/6", "cancelled"], ["m0-baseline", "skipped"], ["report-failure", null])),
    ).toEqual({ status: 0, out: "latency, ci-full / e2e-shard 3/6, e2e-nightly-shard 2/6 (stopped or timed out)" });
  });

  it("falls back to the reporter's needs when the API gave nothing, and never fails", () => {
    expect(run("", { design: { result: "failure", outputs: {} }, lhci: { result: "success", outputs: {} } }).out).toBe("design");
    expect(run("not json\n")).toEqual({ status: 0, out: "unknown (see the run)" });
  });

  it("prints plain characters only: no markdown, mention or shell text from a name", () => {
    expect(run(jobs(["x`$(id)` @someone [a](http://b) <img>\n#1", "failure"])).out).toBe("x(id) someone a(http//b) img1");
  });
});

describe("assert-playwright-report.mjs --nightly (the merged nightly device lane)", () => {
  const DEVICES = ["iphone-se-3", "galaxy-tab-s4", "galaxy-tab-s4-landscape", "android-tablet-800", "ipad-gen7", "ipad-gen7-landscape", "ipad-mini-744"];
  const gate = (devices: string[], perDevice: number) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nightly-gate-")), "results.json");
    const tests = devices.flatMap((projectName) => Array.from({ length: perDevice }, () => ({ projectName })));
    fs.writeFileSync(file, JSON.stringify({ suites: [{ specs: [{ tests }] }] }));
    return runNodeChecker("assert-playwright-report.mjs", [file, "--nightly"]);
  };

  it("passes the whole lane, and fails when a device is missing or the lane shrank", () => {
    expect(gate(DEVICES, 182).status).toBe(0);
    const missing = gate(DEVICES.slice(1), 250);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("project iphone-se-3 has no test");
    expect(gate(DEVICES, 100).status).toBe(1);
  });
});

describe("nightly-already-green.mjs (skip a scheduled night on a commit whose lanes all passed)", () => {
  const SHA = "a".repeat(40);
  const REPO = "clinicos/clinicOS";
  const vars = { EVENT: "schedule", HEAD_SHA: SHA, RUN_ID: "99", GH_REPO: REPO, GH_TOKEN: "synthetic" };
  const run = (id: number, over: Record<string, unknown> = {}) => ({
    id, event: "schedule", status: "completed", conclusion: "success", head_sha: SHA, path: ".github/workflows/nightly.yml", ...over,
  });
  /** A run list, and per run the conclusion its lanes ended with (or an HTTP status). */
  const check = async (runs: unknown, lanes: Record<number, string | number> = {}, over: Record<string, string> = {}) => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const id = Number(/runs\/(\d+)\/jobs/.exec(url)?.[1]);
      if (!id) return typeof runs === "number" ? Response.json({}, { status: runs }) : Response.json({ workflow_runs: runs });
      const lane = lanes[id];
      if (typeof lane === "number") return Response.json({}, { status: lane });
      const jobs = ["ci-full / test", "ci-full / e2e", "e2e-nightly"].map((name) => ({ name, run_id: id, status: "completed", conclusion: lane }));
      return Response.json({ total_count: jobs.length, jobs });
    }) as unknown as typeof fetch;
    return { ...(await alreadyGreen({ vars: { ...vars, ...over }, fetchImpl })), urls };
  };

  it("skips when an earlier scheduled run of this very commit passed every lane", async () => {
    expect(await check([run(11)], { 11: "success" })).toMatchObject({ skip: true });
    expect(await check([])).toMatchObject({ skip: false });
    for (const other of [{ event: "workflow_dispatch" }, { conclusion: "failure" }, { status: "in_progress" }, { head_sha: "b".repeat(40) }, { id: 99 }, { path: ".github/workflows/ci.yml" }]) {
      const r = await check([run(11, other)], { 11: "success", 99: "success" });
      expect(r.skip, JSON.stringify(other)).toBe(false);
      expect(r.urls, "not a candidate: its jobs are not read").toHaveLength(1);
    }
  });

  it("a skipped night is no reason to skip; in a chain, only the full one behind it is", async () => {
    // Night 1 was re-run and failed, so it is no longer listed as a success; nights 2 and 3 were skipped.
    expect(await check([run(13), run(12)], { 13: "skipped", 12: "skipped" })).toMatchObject({ skip: false });
    expect(await check([run(13), run(12), run(11)], { 13: "skipped", 12: "skipped", 11: "success" })).toMatchObject({ skip: true });
  });

  it("a run started by hand never skips, and asks nothing", async () => {
    expect(await check([run(11)], { 11: "success" }, { EVENT: "workflow_dispatch" })).toMatchObject({ skip: false, urls: [] });
  });

  it("fails open: an API error on the runs or on a run's jobs, an unexpected answer, a missing commit or token runs everything", async () => {
    expect(await check(500)).toMatchObject({ skip: false, failed: true });
    expect(await check([run(12), run(11)], { 12: 502, 11: "success" })).toMatchObject({ skip: false, failed: true });
    expect(await check({ message: "?" })).toMatchObject({ skip: false, failed: true });
    expect(await check([run(11)], { 11: "success" }, { HEAD_SHA: "" })).toMatchObject({ skip: false, failed: true });
    const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "already-green-")), "output");
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/ci/nightly-already-green.mjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, EVENT: "schedule", HEAD_SHA: SHA, GITHUB_OUTPUT: output } as unknown as NodeJS.ProcessEnv,
    });
    expect([r.status, fs.readFileSync(output, "utf8")]).toEqual([0, "skip=false\n"]);
  });
});

describe("latency-ceilings.mjs: a raise needs its reason", () => {
  const summary = (calls: number) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ceilings-")), "summary.json");
    fs.writeFileSync(file, JSON.stringify({ latencyMs: 300, rows: [{ id: "in-app.R.today", samples: [{ calls, depth: 1 }] }] }));
    return file;
  };
  // Never --write: the script prints what it would set.
  const ceilings = (...args: string[]) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/perf/latency-ceilings.mjs"), summary(50), "--only", "in-app.R.today", ...args], { encoding: "utf8" });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };

  it("refuses a missing reason, an empty one and a flag in its place; --allow-raise does not replace it", () => {
    for (const args of [["--reason"], ["--reason", ""], ["--reason", "  "], ["--reason", "--allow-raise"]]) {
      expect(ceilings(...args).status, JSON.stringify(args)).toBe(2);
    }
    for (const args of [[], ["--allow-raise"]]) {
      expect(ceilings(...args)).toMatchObject({ status: 1, err: expect.stringContaining("refused, a ceiling would rise") });
    }
    const r = ceilings("--reason", "+49 calls: synthetic");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out).rows["in-app.R.today"]).toMatchObject({ maxCalls: 50, reason: "+49 calls: synthetic" });
  });
});

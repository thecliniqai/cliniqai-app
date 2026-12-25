/**
 * CI hardening scripts (V2-02 02-06):
 *   - scripts/ci/retry.mjs (IR-F8): `supabase start` is retried with cleanup and backoff, a bounded number of times,
 *     and a step that keeps failing still fails;
 *   - scripts/ci/pick-nightly-issue.mjs (AR-L1): the nightly workflow comments only on the "Nightly failing" issue
 *     its own bot opened, never on one a stranger opened with the same title.
 * Both run as child processes, the way the workflows run them; nothing touches the network.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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

describe("nightly-already-green.mjs (skip a scheduled night on a commit that is already green)", () => {
  const SHA = "a".repeat(40);
  const run = (over: Record<string, unknown> = {}) => ({
    id: 11, event: "schedule", status: "completed", conclusion: "success", head_sha: SHA, path: ".github/workflows/nightly.yml", ...over,
  });
  const check = (answer: unknown, env: Record<string, string> = {}, args?: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "already-green-"));
    const file = path.join(dir, "answer.json");
    fs.writeFileSync(file, typeof answer === "string" ? answer : JSON.stringify(answer));
    const output = path.join(dir, "output");
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/ci/nightly-already-green.mjs"), ...(args ?? ["--runs-file", file])], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, EVENT: "schedule", HEAD_SHA: SHA, RUN_ID: "99", GITHUB_OUTPUT: output, ...env } as unknown as NodeJS.ProcessEnv,
    });
    return { status: r.status, output: fs.readFileSync(output, "utf8").trim() };
  };
  const SKIP = { status: 0, output: "skip=true" };
  const RUN = { status: 0, output: "skip=false" };

  it("skips only when an earlier scheduled run of this very commit is green", () => {
    expect(check({ workflow_runs: [run()] })).toEqual(SKIP);
    expect(check({ workflow_runs: [] })).toEqual(RUN);
    for (const other of [{ event: "workflow_dispatch" }, { conclusion: "failure" }, { conclusion: "cancelled" }, { status: "in_progress" }, { head_sha: "b".repeat(40) }, { id: 99 }, { path: ".github/workflows/ci.yml" }]) {
      expect(check({ workflow_runs: [run(other)] }), JSON.stringify(other)).toEqual(RUN);
    }
  });

  it("a run started by hand never skips", () => {
    expect(check({ workflow_runs: [run()] }, { EVENT: "workflow_dispatch" })).toEqual(RUN);
  });

  it("fails open: a broken or unexpected answer, a missing commit or no token runs everything and exits 0", () => {
    expect(check("not json")).toEqual(RUN);
    expect(check({ message: "Not Found" })).toEqual(RUN);
    expect(check({ workflow_runs: [run()] }, { HEAD_SHA: "" })).toEqual(RUN);
    expect(check({}, {}, [])).toEqual(RUN);
  });
});

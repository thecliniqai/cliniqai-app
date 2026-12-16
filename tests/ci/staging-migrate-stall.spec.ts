/**
 * Staging migrate-approval stall check (forward-fix 2026-12-14): scripts/ci/staging-migrate-stall.mjs fails, naming the
 * run to approve, when a staging.yml run has been waiting or pending for more than 6 hours, and passes otherwise. Run
 * as a child process the way nightly.yml runs it, offline (`--runs-file`, a fixed `--now`): nothing touches the network.
 * The nightly wiring is checked on the parsed job: read-only token, no secret, and a failure reaches the reporter.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkWorkflow } from "@/scripts/ci/workflow-policy.mjs";
import { ROOT, runChecker } from "./run-checker";

const NOW = "2026-12-14T12:00:00Z";
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();
const run = (id: number, status: string, startedHoursAgo: number) => ({
  id,
  status,
  run_started_at: hoursAgo(startedHoursAgo),
  created_at: hoursAgo(startedHoursAgo),
  head_sha: "a".repeat(40),
  html_url: `https://github.com/example/repo/actions/runs/${id}`,
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function check(runs: unknown, extra: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stall-"));
  dirs.push(dir);
  const file = path.join(dir, "runs.json");
  const summary = path.join(dir, "summary.md");
  const output = path.join(dir, "output");
  fs.writeFileSync(file, JSON.stringify(runs));
  const r = runChecker(
    process.execPath,
    [path.join(ROOT, "scripts/ci/staging-migrate-stall.mjs"), "--runs-file", file, "--now", NOW, ...extra],
    ROOT,
    { GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, GH_TOKEN: "", GH_REPO: "" },
  );
  const read = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
  return { ...r, summary: read(summary), output: read(output) };
}

describe("staging-migrate-stall.mjs", () => {
  it("fails on a run waiting for approval more than 6 hours, naming the run to approve", () => {
    const r = check([run(11, "waiting", 7), run(12, "completed", 30)]);
    expect(r.status).toBe(1);
    const msg = "staging DB is behind the deployed app; approve the migrate job at https://github.com/example/repo/actions/runs/11";
    expect(r.stderr).toContain(msg);
    expect(r.summary).toContain(msg);
    expect(r.output).toBe(`message=${msg}\n`);
    expect(r.stderr).not.toContain("/runs/12");
  });

  it("fails on a pending run too, and names the oldest stalled run first", () => {
    const r = check([run(21, "pending", 8), run(22, "waiting", 50)]);
    expect(r.status).toBe(1);
    expect(r.output).toContain("/actions/runs/22");
    expect(r.stderr.indexOf("/runs/22")).toBeLessThan(r.stderr.indexOf("/runs/21"));
  });

  it("passes when the only waiting run is younger than 6 hours, or nothing waits", () => {
    expect(check([run(31, "waiting", 5.9), run(32, "in_progress", 20)]).status).toBe(0);
    const empty = check([]);
    expect(empty.status).toBe(0);
    expect(empty.output).toBe("");
    expect(empty.summary).toContain("no run waiting more than 6 h");
  });

  it("honours --hours and refuses bad input (exit 2)", () => {
    expect(check([run(41, "waiting", 3)], ["--hours", "2"]).status).toBe(1);
    expect(check([run(41, "waiting", 3)], ["--hours", "-1"]).status).toBe(2);
    expect(check({ not: "an array" }).status).toBe(2);
  });

  it("refuses to call the API without GH_REPO and GH_TOKEN (exit 2, no network)", () => {
    const r = runChecker(process.execPath, [path.join(ROOT, "scripts/ci/staging-migrate-stall.mjs")], ROOT, {
      GH_TOKEN: "",
      GH_REPO: "",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("GH_REPO (owner/name) and GH_TOKEN are required");
  });
});

describe("nightly.yml job staging-migrate-stall", () => {
  const text = fs.readFileSync(path.join(ROOT, ".github/workflows/nightly.yml"), "utf8");
  /** The job's own block: from its key to the next two-space job key. */
  const block = (name: string) => {
    const lines = text.split("\n");
    const start = lines.indexOf(`  ${name}:`);
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l));
    return lines.slice(start, end === -1 ? undefined : end).join("\n");
  };

  it("passes the workflow policy", () => {
    expect(checkWorkflow(".github/workflows/nightly.yml", text)).toEqual([]);
  });

  it("holds a read-only token and no secret, and runs the check with a 6 hour limit", () => {
    const job = block("staging-migrate-stall");
    const perms = job.match(/\n {4}permissions:\n((?: {6}\S.*\n)+)/)?.[1] ?? "";
    expect(perms.trim().split("\n").map((l) => l.trim()).sort()).toEqual(["actions: read", "contents: read"]);
    expect(job).not.toMatch(/secrets\.|environment:/);
    expect(job).toContain("node scripts/ci/staging-migrate-stall.mjs --hours 6");
  });

  it("is a dependency of the Nightly failing reporter, which carries its message", () => {
    const reporter = block("report-failure");
    const needs = reporter.match(/needs: \[([^\]]*)\]/)?.[1].split(",").map((s) => s.trim()) ?? [];
    expect(needs).toContain("staging-migrate-stall");
    expect(reporter).toContain("needs.staging-migrate-stall.outputs.message");
  });
});

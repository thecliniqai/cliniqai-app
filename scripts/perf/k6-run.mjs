#!/usr/bin/env node
/**
 * The k6 load test against the LOCAL e2e server only (V2-15 15-05, P1-41, 15-PLAN D-4). Nightly `k6` job; locally with
 * the lane's stack (`CLINICOS_LANE_PORT_OFFSET=<offset> node scripts/perf/k6-run.mjs`).
 *
 * 1. Refuses unless the target is the loopback e2e server (127.0.0.1:3100+offset) and the k6 binary is the pinned one
 *    (scripts/ci/install-k6.sh; `--k6 <path>` or K6_BIN overrides the default .cache/k6-bin/k6).
 * 2. Starts the guarded e2e server (`tests/e2e/support/serve.ts`: `next start` of the `npm run e2e:build` output, loopback
 *    stack, allowlisted env) and waits for `/api/health`.
 * 3. scripts/perf/k6-world.ts `login`: seeds the PO-13 world on the local stack and signs its 15 users in (world.json in the
 *    git-ignored work dir .cache/k6-run, mode 0600; never uploaded).
 * 4. Runs perf/k6/journeys.js with BASE_URL and WORLD_FILE; the summary goes to `--out` (default test-results/k6/: summary.json,
 *    summary.md; no cookie, id or name). k6's exit status is the verdict: 99 = a threshold failed.
 * 5. Always: k6-world.ts `cleanup` (teardown with the cross-tenant leak check, lock released, world.json deleted), then the
 *    server is stopped.
 *
 * Usage: node scripts/perf/k6-run.mjs [--out test-results/k6] [--k6 <path>] [--duration <seconds>]   (--duration: local smoke only; the
 * nightly run uses thresholds.json durationSeconds and refuses --duration when CI is set)
 * Exit: k6's status (0 pass, 99 thresholds failed), 2 = the server, the world or k6 could not run.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORK_DIR = ".cache/k6-run";

function fail(message) {
  console.error(`k6-run: ${message}`);
  process.exit(2);
}

function laneOffset() {
  const raw = process.env.CLINICOS_LANE_PORT_OFFSET;
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 9000 || n % 100 !== 0) fail("CLINICOS_LANE_PORT_OFFSET must be a multiple of 100 between 0 and 9000");
  return n;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const TARGET = `http://127.0.0.1:${3100 + laneOffset()}`;

async function waitForHealth(deadlineMs) {
  while (Date.now() < deadlineMs) {
    try {
      const res = await fetch(`${TARGET}/api/health`); // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the loopback e2e server (plain http by design)
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

function k6Binary() {
  const bin = path.resolve(ROOT, arg("--k6", process.env.K6_BIN || ".cache/k6-bin/k6"));
  if (!fs.existsSync(bin)) fail(`no k6 binary at ${path.relative(ROOT, bin)} (run scripts/ci/install-k6.sh)`);
  const v = spawnSync(bin, ["version"], { encoding: "utf8" });
  const pinned = /^VERSION="([^"]+)"/m.exec(fs.readFileSync(path.join(ROOT, "scripts/ci/install-k6.sh"), "utf8"))?.[1];
  if (v.status !== 0 || !pinned || !v.stdout.includes(`k6 v${pinned} `)) fail(`k6 at ${bin} is not the pinned v${pinned}`);
  return bin;
}

async function main() {
  if (new URL(TARGET).hostname !== "127.0.0.1") fail("the target must be the loopback e2e server");
  const out = path.resolve(ROOT, arg("--out", "test-results/k6"));
  const duration = arg("--duration", null);
  if (duration !== null && (process.env.CI || !/^\d+$/.test(duration))) fail("--duration is a local smoke option (whole seconds, not in CI)");
  const k6 = k6Binary();
  fs.mkdirSync(out, { recursive: true });

  const server = spawn(process.execPath, ["--import", "tsx", "tests/e2e/support/serve.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
  });
  let serverExited = false;
  server.on("exit", () => {
    serverExited = true;
  });
  const stopServer = () => {
    if (serverExited) return;
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      // already gone
    }
  };
  process.on("exit", stopServer);
  if (!(await waitForHealth(Date.now() + 120_000)) || serverExited) {
    stopServer();
    fail("the e2e server did not answer /api/health within 120 s");
  }

  const world = (...args) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/perf/k6-world.ts", ...args, "--dir", WORK_DIR], { cwd: ROOT, stdio: "inherit" });
    if (r.status !== 0) throw new Error(`k6-world.ts ${args[0]} failed (exit ${r.status})`);
  };

  let status = 2;
  try {
    fs.mkdirSync(path.join(ROOT, WORK_DIR), { recursive: true, mode: 0o700 });
    try {
      world("login");
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        K6_NO_USAGE_REPORT: "true", // k6 sends no usage statistics (nothing leaves the machine)
      };
      const k6Args = [
        "run",
        "--no-color",
        "--no-usage-report",
        "-e",
        `BASE_URL=${TARGET}`,
        "-e",
        `WORLD_FILE=${path.join(ROOT, WORK_DIR, "world.json")}`,
        "-e",
        `SUMMARY_DIR=${out}`,
        ...(duration !== null ? ["--duration", `${duration}s`, "--vus", "15"] : []),
        "perf/k6/journeys.js",
      ];
      const r = spawnSync(k6, k6Args, { cwd: ROOT, env, stdio: "inherit" });
      if (r.error) throw new Error(`k6 could not run: ${r.error.message}`);
      status = r.status ?? 2;
      console.log(`k6-run: k6 exit ${status}${status === 99 ? " (a threshold failed)" : ""}; summary in ${path.relative(ROOT, out)}/`);
    } finally {
      world("cleanup");
    }
  } catch (err) {
    stopServer();
    fail(err instanceof Error ? err.message : String(err));
  }
  stopServer();
  process.exitCode = status;
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));

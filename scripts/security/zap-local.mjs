#!/usr/bin/env node
/**
 * ZAP baseline against the LOCAL e2e server only (V2-14 14-02, SVP §7; plan D-1, CTO-1). CI `zap` job.
 *
 * 1. Starts the guarded e2e server (`tests/e2e/support/serve.ts`: `next start` of the `npm run e2e:build` output on
 *    127.0.0.1:3100, loopback stack, allowlisted env) and waits for `/api/health`.
 * 2. Runs the digest-pinned ZAP image's `zap-baseline.py` (passive scan + a short spider) with host networking against
 *    http://127.0.0.1:3100 only. `-silent`: ZAP makes no unsolicited calls (no update or news checks). The webhook, job
 *    runner and `/api/v1` paths are kept out of the spider (zap/baseline.conf rules, `-config` excludes below).
 * 3. Writes zap-out/zap-report.{json,html,md}; scripts/security/zap-gate.mjs decides (High blocks).
 * 4. `--auth` (nightly; 14-NOTES F-2): then the authenticated baselines, one per context in zap/contexts/ (clinic A's receptionist and
 *    owner). scripts/security/zap-auth.ts seeds the security world (tests/fixtures/security-seed.ts), signs each user in against the local
 *    stack and checks the session opens /today; ZAP loads the context (scope, the same excludes) and a replacer rule that sends the
 *    session's Cookie header (`-configfile`, from .zap-auth/, mounted read-only and never uploaded). The spider never submits forms
 *    (`spider.postform=false`: no server action runs). After each scan the session must still open /today (the scan stayed signed in).
 *    Writes zap-out/zap-report-<role>.{json,html,md}; the run's data and the session files are removed at the end.
 *
 * Refuses any target that is not the loopback e2e server: this script never scans staging, hosted Supabase, Razorpay,
 * MSG91 or an AI provider (CLAUDE.md; CTO-1 keeps a staging scan a PO action, 14-P4).
 *
 * A parallel lane (CLINICOS_LANE_PORT_OFFSET, tests/setup/test-env.ts) scans its own server on 127.0.0.1:3100+offset.
 *
 * Usage: node scripts/security/zap-local.mjs [--out zap-out] [--minutes 2] [--auth]
 * Exit: ZAP's own status is ignored (the gate decides); 2 = the server or ZAP could not run.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
function laneOffset() {
  const raw = process.env.CLINICOS_LANE_PORT_OFFSET;
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 9000 || n % 100 !== 0) {
    console.error("zap-local: CLINICOS_LANE_PORT_OFFSET must be a multiple of 100 between 0 and 9000");
    process.exit(2);
  }
  return n;
}
const TARGET = `http://127.0.0.1:${3100 + laneOffset()}`;
/** The authenticated contexts (zap/contexts/<role>.context) and the session files' directory (git-ignored, never uploaded). */
const AUTH_ROLES = ["receptionist", "owner"];
const AUTH_DIR = ".zap-auth";
// zaproxy/zap-stable 2.17.0 (2026-11-03), pinned by digest. Bump: a release at least two weeks old, digest from
// `docker buildx imagetools inspect zaproxy/zap-stable:<tag>`, in one reviewed PR.
export const ZAP_IMAGE = "zaproxy/zap-stable:2.17.0@sha256:9624669db72f54d86c4b46a7064518bd9bf79d8c61a4c31befa9923489f328af";
/** Kept out of the spider: provider webhooks, the job runner, the API (off by default), sign-out. */
const EXCLUDES = [
  `${TARGET}/api/webhooks/.*`,
  `${TARGET}/api/jobs/.*`,
  `${TARGET}/api/v1.*`,
  `${TARGET}/auth/signout.*`,
  // Any other loopback port (the local Supabase API that signed-in pages link to, the lane's fakes): the e2e server only.
  `https?://(127\\.0\\.0\\.1|localhost):(?!${new URL(TARGET).port}(/|$))[0-9]+.*`,
];

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
}

function fail(message) {
  console.error(`zap-local: ${message}`);
  process.exit(2);
}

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

async function main() {
  const out = path.resolve(ROOT, arg("--out", "zap-out"));
  const minutes = String(Number(arg("--minutes", "2")) || 2);
  const auth = process.argv.includes("--auth");
  if (new URL(TARGET).hostname !== "127.0.0.1") fail("the target must be the loopback e2e server");
  fs.mkdirSync(out, { recursive: true });
  // The ZAP image runs as its own user: it must be able to write the reports.
  fs.chmodSync(out, 0o777);

  const server = spawn(process.execPath, ["--import", "tsx", "tests/e2e/support/serve.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "inherit", "inherit"],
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

  // ZAP's global exclude list: never requested by the spider or the passive scan's own requests.
  const excludes = EXCLUDES.flatMap((regex, i) => [
    "-config",
    `globalexcludeurl.url_list.url(${i}).regex=${regex}`,
    "-config",
    `globalexcludeurl.url_list.url(${i}).enabled=true`,
  ]);

  /** One zap-baseline.py run; `role` = an authenticated context, null = signed out. */
  const scan = (role) => {
    const suffix = role ? `-${role}` : "";
    const zapOptions = [
      "-silent",
      ...excludes,
      ...(role ? ["-config", "spider.postform=false", "-configfile", `/zap/auth/${role}.prop`] : []),
    ].join(" ");
    const args = [
      "run",
      "--rm",
      "--network",
      "host",
      "-v",
      `${out}:/zap/wrk:rw`,
      "-v",
      `${path.join(ROOT, "zap")}:/zap/cfg:ro`,
      ...(role ? ["-v", `${path.join(ROOT, AUTH_DIR)}:/zap/auth:ro`] : []),
      ZAP_IMAGE,
      "zap-baseline.py",
      "-t",
      `${TARGET}/`,
      "-c",
      "/zap/cfg/baseline.conf",
      ...(role ? ["-n", `/zap/cfg/contexts/${role}.context`] : []),
      "-m",
      minutes,
      "-J",
      `zap-report${suffix}.json`,
      "-r",
      `zap-report${suffix}.html`,
      "-w",
      `zap-report${suffix}.md`,
      "-I",
      "-z",
      zapOptions,
    ];
    console.log(`zap-local: docker run ${ZAP_IMAGE} zap-baseline.py -t ${TARGET}/ -m ${minutes}${role ? ` (signed in: ${role})` : " (signed out)"}`);
    const zap = spawnSync("docker", args, { cwd: ROOT, stdio: "inherit" });
    if (zap.error) fail(`docker could not run: ${zap.error.message}`);
    if (!fs.existsSync(path.join(out, `zap-report${suffix}.json`))) fail(`ZAP wrote no report${role ? ` for ${role}` : ""} (exit ${zap.status})`);
    console.log(`zap-local: ZAP exit ${zap.status}; report in ${path.relative(ROOT, out)}/zap-report${suffix}.json (zap-gate.mjs decides)`);
  };

  /** scripts/security/zap-auth.ts (loopback stack and server only); a non-zero exit stops the scan. */
  const zapAuth = (...authArgs) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/security/zap-auth.ts", ...authArgs, "--dir", AUTH_DIR], { cwd: ROOT, stdio: "inherit" });
    if (r.status !== 0) throw new Error(`zap-auth ${authArgs[0]} failed (exit ${r.status})`);
  };

  try {
    scan(null);
    if (auth) {
      fs.mkdirSync(path.join(ROOT, AUTH_DIR), { recursive: true });
      fs.chmodSync(path.join(ROOT, AUTH_DIR), 0o755);
      try {
        zapAuth("login");
        for (const role of AUTH_ROLES) {
          scan(role);
          zapAuth("check", "--role", role);
        }
      } finally {
        try {
          zapAuth("cleanup");
        } finally {
          fs.rmSync(path.join(ROOT, AUTH_DIR), { recursive: true, force: true });
        }
      }
    }
  } catch (err) {
    stopServer();
    fail(err instanceof Error ? err.message : String(err));
  }
  stopServer();
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));

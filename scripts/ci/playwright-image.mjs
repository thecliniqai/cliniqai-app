#!/usr/bin/env node
/**
 * Playwright container (CI R4, PR-1 lane A1). Every Playwright step in ci.yml and nightly.yml runs inside the official
 * Playwright image, pinned by digest, instead of `npx playwright install --with-deps` on the runner: no apt step, so no
 * packages.microsoft.com / archive.ubuntu.com outage can break an e2e job, and the browsers are the exact builds the
 * image ships for the pinned @playwright/test version.
 *
 * The image runs with `docker run --network host --ipc host`, never a job-level `container:`. Host networking keeps the
 * loopback-only rule: the in-job Supabase stack (127.0.0.1:54321/54322) and the guarded e2e server (127.0.0.1:3100,
 * started by Playwright's webServer inside the container) share the runner's loopback, exactly as before. `--ipc host`
 * is Playwright's documented setting for Chromium in Docker.
 *
 * What the container gets, and nothing more:
 *   - the checkout, mounted at the same absolute path and used as the working directory (the build stamp, the run lock
 *     and the reports keep their paths); the job runs as the runner's own uid:gid, so every file it writes stays owned
 *     by the runner for the later upload/summary steps;
 *   - the host's Docker socket (read-write: full Docker API access, which is host-root-equivalent) and the host's docker
 *     CLI (read-only bind). The e2e helpers already run `docker exec … psql` and `docker logs` against the local stack
 *     (tests/helpers/sql.ts, tests/setup/cron-pause.ts, kong-calls.ts). The bound: the PR code already runs on the host as
 *     the runner user, which holds the same Docker access plus sudo; the e2e jobs hold no secrets (contents: read token,
 *     persist-credentials: false); the only new trust is this digest-pinned image;
 *   - an allowlisted environment: CI, GITHUB_ACTIONS, the non-secret run identifiers GITHUB_SERVER_URL, GITHUB_REPOSITORY,
 *     GITHUB_RUN_ID and GITHUB_SHA (evidence reports link the run), and, when set, GITHUB_STEP_SUMMARY (with only its own
 *     directory mounted at its path), plus any `--env NAME` the caller names. Nothing else from the job's environment
 *     passes (no GITHUB_TOKEN, no Supabase keys).
 *
 * Usage:
 *   node scripts/ci/playwright-image.mjs check            exits 1 unless the image tag equals the lockfile's @playwright/test
 *                                                         (and playwright / playwright-core) version and the ref is digest-pinned
 *   node scripts/ci/playwright-image.mjs ref              prints the pinned image reference (after the check)
 *   node scripts/ci/playwright-image.mjs pull             docker pull of the pinned reference (after the check)
 *   node scripts/ci/playwright-image.mjs run [--env NAME]… -- <command> [args…]
 *                                                         runs the command in the container (after the check); exits with its status
 * Exit codes: 0 ok, 1 version mismatch / unpinned ref / command failed, 2 usage or unreadable lockfile.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Resolved from the registry on 2026-12-12 (`docker buildx imagetools inspect`, and the registry's Docker-Content-Digest
 *  header): the multi-arch index digest of mcr.microsoft.com/playwright:v1.63.0-noble. Bump the tag and the digest
 *  together with @playwright/test; `check` fails CI until they agree. */
export const PLAYWRIGHT_IMAGE =
  "mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const IMAGE_RE = /^mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble@sha256:([0-9a-f]{64})$/;
const LOCK_PACKAGES = ["node_modules/@playwright/test", "node_modules/playwright", "node_modules/playwright-core"];
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
export const ENV_ALLOWLIST = ["CI", "GITHUB_ACTIONS", "GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID", "GITHUB_SHA", "GITHUB_STEP_SUMMARY"];

/** `{ version, digest }` of a pinned image reference, or null when it is not `mcr.microsoft.com/playwright:v<x.y.z>-noble@sha256:<64 hex>`. */
export function parseImageRef(ref) {
  const m = IMAGE_RE.exec(ref);
  return m ? { version: m[1], digest: m[2] } : null;
}

/** The versions the lockfile resolves for @playwright/test, playwright and playwright-core (absent ones omitted). */
export function lockfileVersions(lock) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of LOCK_PACKAGES) {
    const v = lock?.packages?.[key]?.version;
    if (typeof v === "string") out[key.slice("node_modules/".length)] = v;
  }
  return out;
}

/** Problems (empty when the image matches the lockfile). @playwright/test must be present; every Playwright package the
 *  lockfile holds must equal the image tag. */
export function checkImage(ref, lock) {
  const parsed = parseImageRef(ref);
  if (!parsed) return [`image reference is not a digest-pinned mcr.microsoft.com/playwright:v<x.y.z>-noble@sha256:<64 hex>: ${ref}`];
  const versions = lockfileVersions(lock);
  const problems = [];
  if (!versions["@playwright/test"]) problems.push("package-lock.json has no node_modules/@playwright/test entry");
  for (const [name, v] of Object.entries(versions)) {
    if (v !== parsed.version) problems.push(`image tag v${parsed.version} does not match ${name} ${v} in package-lock.json`);
  }
  return problems;
}

/** The `docker run` argv for a command. Pure: every host fact comes in through `host`. */
export function dockerRunArgs(command, host) {
  const { root, uid, gid, dockerGid, dockerBin, env = {}, summaryDir } = host;
  const args = ["run", "--rm", "--init", "--network", "host", "--ipc", "host", "--user", `${uid}:${gid}`];
  if (dockerGid !== undefined && dockerGid !== gid) args.push("--group-add", String(dockerGid));
  args.push("-v", `${root}:${root}`, "-w", root);
  args.push("-v", "/var/run/docker.sock:/var/run/docker.sock");
  if (dockerBin) args.push("-v", `${dockerBin}:/usr/local/bin/docker:ro`);
  if (summaryDir) args.push("-v", `${summaryDir}:${summaryDir}`);
  // A writable HOME for the non-root uid (npm logs, browser profiles); the image's PLAYWRIGHT_BROWSERS_PATH is kept.
  args.push("-e", "HOME=/tmp");
  for (const [name, value] of Object.entries(env)) args.push("-e", `${name}=${value}`);
  args.push(PLAYWRIGHT_IMAGE, ...command);
  return args;
}

/** The allowlisted environment passed into the container. */
export function containerEnv(source, extra = []) {
  const names = [...ENV_ALLOWLIST, ...extra];
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of names) if (source[name] !== undefined) out[name] = source[name];
  return out;
}

function readLock() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  } catch (e) {
    console.error(`playwright-image: cannot read package-lock.json: ${e.message}`);
    process.exit(2);
  }
}

/** True when the file starts with the ELF magic, i.e. it is a real Linux binary and not a wrapper script. */
function isElf(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    return fs.readSync(fd, head, 0, 4, 0) === 4 && head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } finally {
    fs.closeSync(fd);
  }
}

/** The first real binary called `name` on `pathVar`. A managed runner may put a wrapper script first (Avrea does, at
 *  /usr/local/bin/docker); bound alone into the container it cannot find the CLI it wraps. */
export function findBinary(name, pathVar = process.env.PATH ?? "") {
  for (const dir of pathVar.split(path.delimiter)) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      const real = fs.realpathSync(p);
      if (isElf(real)) return real;
    } catch {
      /* next */
    }
  }
  return null;
}

function check() {
  const problems = checkImage(PLAYWRIGHT_IMAGE, readLock());
  for (const p of problems) console.error(`playwright-image: FAIL ${p}`);
  if (problems.length) process.exit(1);
}

function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0] ?? "check";
  if (sub === "check") {
    check();
    console.log(`playwright-image: ok ${PLAYWRIGHT_IMAGE}`);
    return;
  }
  if (sub === "ref") {
    check();
    console.log(PLAYWRIGHT_IMAGE);
    return;
  }
  if (sub === "pull") {
    check();
    const r = spawnSync("docker", ["pull", "-q", PLAYWRIGHT_IMAGE], { stdio: "inherit" });
    process.exit(r.error ? 1 : (r.status ?? 1));
  }
  if (sub === "run") {
    const sep = argv.indexOf("--");
    if (sep < 0 || sep === argv.length - 1) {
      console.error("usage: node scripts/ci/playwright-image.mjs run [--env NAME]… -- <command> [args…]");
      process.exit(2);
    }
    const extra = [];
    const opts = argv.slice(1, sep);
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === "--env" && ENV_NAME.test(opts[i + 1] ?? "")) extra.push(opts[++i]);
      else {
        console.error(`playwright-image: unknown option ${opts[i]}`);
        process.exit(2);
      }
    }
    check();
    const env = containerEnv(process.env, extra);
    const summaryDir = env.GITHUB_STEP_SUMMARY ? path.dirname(env.GITHUB_STEP_SUMMARY) : undefined;
    const dockerBin = findBinary("docker");
    if (!dockerBin) {
      console.error("playwright-image: no real docker binary on PATH, only a wrapper script or nothing (the e2e helpers run docker exec/logs inside the container)");
      process.exit(2);
    }
    let dockerGid;
    try {
      dockerGid = fs.statSync("/var/run/docker.sock").gid;
    } catch {
      console.error("playwright-image: /var/run/docker.sock not found (the e2e helpers need the local stack's Docker)");
      process.exit(2);
    }
    const args = dockerRunArgs(argv.slice(sep + 1), {
      root: ROOT,
      uid: process.getuid(),
      gid: process.getgid(),
      dockerGid,
      dockerBin,
      env,
      summaryDir,
    });
    const r = spawnSync("docker", args, { stdio: "inherit" });
    process.exit(r.error ? 1 : (r.status ?? 1));
  }
  console.error(`playwright-image: unknown subcommand ${sub} (check | ref | pull | run)`);
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();

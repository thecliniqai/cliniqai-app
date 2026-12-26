/**
 * R4 (PR-1 lane A1): scripts/ci/playwright-image.mjs pins the Playwright image by digest and refuses to run when the
 * image tag and the lockfile's @playwright/test (or playwright / playwright-core) disagree; the `docker run` it builds
 * keeps the loopback-only setup (host network, no published ports) and passes only an allowlisted environment.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLAYWRIGHT_IMAGE,
  checkImage,
  containerEnv,
  dockerRunArgs,
  findBinary,
  lockfileVersions,
  parseImageRef,
} from "@/scripts/ci/playwright-image.mjs";
import { ROOT, runNodeChecker } from "./run-checker";

const DIGEST = "a".repeat(64);
const lockWith = (versions: Record<string, string>) => ({
  packages: Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }])),
});

describe("playwright-image: the pinned reference", () => {
  it("is digest-pinned and its tag equals @playwright/test, playwright and playwright-core in package-lock.json", () => {
    const parsed = parseImageRef(PLAYWRIGHT_IMAGE);
    expect(parsed).not.toBeNull();
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    const versions = lockfileVersions(lock);
    expect(versions["@playwright/test"]).toBe(parsed!.version);
    expect(checkImage(PLAYWRIGHT_IMAGE, lock)).toEqual([]);
  });

  it("CLI check passes on the repository and prints the reference", () => {
    const r = runNodeChecker("playwright-image.mjs", ["check"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`playwright-image: ok ${PLAYWRIGHT_IMAGE}`);
    const ref = runNodeChecker("playwright-image.mjs", ["ref"]);
    expect(ref.status).toBe(0);
    expect(ref.stdout.trim()).toBe(PLAYWRIGHT_IMAGE);
  });
});

describe("playwright-image: version match", () => {
  const ref = `mcr.microsoft.com/playwright:v1.63.0-noble@sha256:${DIGEST}`;

  it("passes when every Playwright package in the lockfile equals the tag", () => {
    expect(checkImage(ref, lockWith({ "@playwright/test": "1.63.0", playwright: "1.63.0", "playwright-core": "1.63.0" }))).toEqual([]);
  });

  it("fails when @playwright/test was bumped without the image", () => {
    expect(checkImage(ref, lockWith({ "@playwright/test": "1.64.0", playwright: "1.64.0", "playwright-core": "1.64.0" }))).toEqual([
      "image tag v1.63.0 does not match @playwright/test 1.64.0 in package-lock.json",
      "image tag v1.63.0 does not match playwright 1.64.0 in package-lock.json",
      "image tag v1.63.0 does not match playwright-core 1.64.0 in package-lock.json",
    ]);
  });

  it("fails when only playwright-core drifts", () => {
    expect(checkImage(ref, lockWith({ "@playwright/test": "1.63.0", "playwright-core": "1.63.1" }))).toEqual([
      "image tag v1.63.0 does not match playwright-core 1.63.1 in package-lock.json",
    ]);
  });

  it("fails when the lockfile has no @playwright/test", () => {
    expect(checkImage(ref, lockWith({}))).toEqual(["package-lock.json has no node_modules/@playwright/test entry"]);
  });

  it("refuses an unpinned or foreign reference", () => {
    for (const bad of [
      "mcr.microsoft.com/playwright:v1.63.0-noble",
      "mcr.microsoft.com/playwright:latest",
      `mcr.microsoft.com/playwright:v1.63.0-noble@sha256:${"a".repeat(63)}`,
      `mcr.microsoft.com/playwright:v1.63.0-jammy@sha256:${DIGEST}`,
      `docker.io/playwright:v1.63.0-noble@sha256:${DIGEST}`,
      `mcr.microsoft.com/playwright@sha256:${DIGEST}`,
    ]) {
      expect(parseImageRef(bad), bad).toBeNull();
      expect(checkImage(bad, lockWith({ "@playwright/test": "1.63.0" }))[0], bad).toMatch(/not a digest-pinned/);
    }
  });
});

describe("playwright-image: the docker run it builds", () => {
  const host = {
    root: "/home/runner/work/clinicOS/clinicOS",
    uid: 1001,
    gid: 1001,
    dockerGid: 118,
    dockerBin: "/usr/bin/docker",
    env: { CI: "true" },
    summaryDir: "/home/runner/work/_temp/_runner_file_commands",
  };

  it("uses host networking and IPC, the runner's uid, the checkout at its own path, and the pinned image", () => {
    const args = dockerRunArgs(["npm", "run", "e2e:pr", "--", "--shard=1/6"], host);
    const s = args.join(" ");
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "--init"]);
    expect(s).toContain("--network host --ipc host --user 1001:1001 --group-add 118");
    expect(s).toContain(`-v ${host.root}:${host.root} -w ${host.root}`);
    expect(s).toContain("-v /var/run/docker.sock:/var/run/docker.sock");
    expect(s).toContain("-v /usr/bin/docker:/usr/local/bin/docker:ro");
    expect(s).toContain("-v /home/runner/work/_temp/_runner_file_commands:/home/runner/work/_temp/_runner_file_commands");
    expect(s).not.toContain("-v /home/runner/work/_temp:");
    expect(s).toContain("-e HOME=/tmp -e CI=true");
    // Loopback only: no published port, no privileged mode, no capability added.
    expect(args).not.toContain("-p");
    expect(args).not.toContain("--publish");
    expect(args).not.toContain("--privileged");
    expect(s).not.toContain("--cap-add");
    expect(args.slice(args.indexOf(PLAYWRIGHT_IMAGE))).toEqual([PLAYWRIGHT_IMAGE, "npm", "run", "e2e:pr", "--", "--shard=1/6"]);
  });

  it("adds no group when the socket's group is the user's own, and no temp mount without a step summary", () => {
    const s = dockerRunArgs(["true"], { ...host, dockerGid: 1001, summaryDir: undefined }).join(" ");
    expect(s).not.toContain("--group-add");
    expect(s).not.toContain("_temp");
  });

  it("passes only the allowlisted environment (no secrets, no Supabase keys, no PATH)", () => {
    const source = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_STEP_SUMMARY: "/home/runner/work/_temp/_runner_file_commands/step_summary_x",
      GITHUB_TOKEN: "ghs_x",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "123",
      GITHUB_SHA: "a".repeat(40),
      SUPABASE_SECRET_KEY: "sb_secret_x",
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      PATH: "/usr/bin",
      PERF_LATENCY_MS: "300",
    };
    // The run identifiers pass, so evidence reports written in the container (scripts/m0-baseline-report.mjs) keep the run link.
    expect(containerEnv(source)).toEqual({
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_RUN_ID: "123",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_STEP_SUMMARY: "/home/runner/work/_temp/_runner_file_commands/step_summary_x",
    });
    expect(containerEnv(source, ["PERF_LATENCY_MS"])).toMatchObject({ PERF_LATENCY_MS: "300" });
  });

  it("CLI run refuses a missing command or an unknown option (exit 2) before touching Docker", () => {
    expect(runNodeChecker("playwright-image.mjs", ["run"]).status).toBe(2);
    expect(runNodeChecker("playwright-image.mjs", ["run", "--"]).status).toBe(2);
    expect(runNodeChecker("playwright-image.mjs", ["run", "--env", "lower", "--", "true"]).status).toBe(2);
    expect(runNodeChecker("playwright-image.mjs", ["nope"]).status).toBe(2);
  });
});

describe("playwright-image: the docker CLI bound into the container", () => {
  it("skips a wrapper script earlier on PATH and returns the real binary; none found is null", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "docker-bin-"));
    try {
      const [wrapper, real] = ["wrapper", "real"].map((d) => path.join(root, d));
      fs.mkdirSync(wrapper);
      fs.mkdirSync(real);
      fs.writeFileSync(path.join(wrapper, "docker"), "#!/usr/bin/env bash\nexec /usr/bin/docker \"$@\"\n", { mode: 0o755 });
      fs.writeFileSync(path.join(real, "docker"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]), { mode: 0o755 });
      const expected = fs.realpathSync(path.join(real, "docker"));
      expect(findBinary("docker", [path.join(root, "missing"), wrapper, real].join(path.delimiter))).toBe(expected);
      expect(findBinary("docker", wrapper)).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

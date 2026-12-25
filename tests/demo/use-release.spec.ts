/**
 * Both demo resets run the code of the release demo is on (PO 2026-12-25, PR #111 review): scripts/demo/use-release.mjs
 * against a throwaway repository and a fake demo. A refusal leaves the checkout where it was.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkoutDemoRelease } from "@/scripts/demo/use-release.mjs";

const ORIGIN = "https://demo.example.test";
let dir: string;
let promoted: string;
let side: string;
let head: string;
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
/** main: promoted -> newer; `side` branches off promoted. */
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "use-release-"));
  const commit = (m: string) => (git("commit", "-q", "--allow-empty", "-m", m), git("rev-parse", "HEAD"));
  git("init", "-q", "-b", "main");
  promoted = commit("promoted");
  git("checkout", "-q", "-b", "side");
  side = commit("side");
  git("checkout", "-q", "main");
  head = commit("newer");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const ready = { status: "ready", checks: { database: "ok", schema: "current" } };
function demo(release: unknown, readyBody: unknown = ready, readyStatus = 200) {
  return (async (url: string) => (url.endsWith("/api/health") ? Response.json({ status: "ok", release }) : Response.json(readyBody, { status: readyStatus }))) as unknown as typeof fetch;
}
const use = (fetchImpl: typeof fetch, origin: string | undefined = ORIGIN) => {
  git("checkout", "-q", "main");
  return checkoutDemoRelease({ origin, cwd: dir, fetchImpl, sleep: async () => {} });
};

describe("use-release", () => {
  it("checks out the release demo runs when main is ahead of it", async () => {
    expect((await use(demo(promoted))).exitCode).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(promoted);
  });

  it("refuses, and leaves main checked out, when the release or the schema cannot be trusted", async () => {
    const cases: [string, typeof fetch, string][] = [
      ["a release that is not on main", demo(side), "is not a commit of main"],
      ["an unknown commit", demo("0".repeat(40)), "is not a commit of main"],
      ["no release", demo(null), "gave no release commit"],
      ["an option-shaped release", demo("--orphan"), "gave no release commit"],
      ["a schema behind the release", demo(promoted, { status: "not_ready", checks: { database: "ok", schema: "behind" } }, 503), 'checks.schema "current"'],
      ["a schema reported behind with HTTP 200", demo(promoted, { status: "ready", checks: { schema: "behind" } }), 'checks.schema "current"'],
      ["a 503 that still says current", demo(promoted, ready, 503), 'checks.schema "current"'],
      ["no readiness body", demo(promoted, null), 'checks.schema "current"'],
      ["no answer", (async () => { throw new TypeError("network"); }) as unknown as typeof fetch, "did not answer"],
    ];
    for (const [label, fetchImpl, message] of cases) {
      const r = await use(fetchImpl);
      expect(r.exitCode, label).toBe(1);
      expect(r.lines.join("\n"), label).toContain(message);
      expect(git("rev-parse", "HEAD"), label).toBe(head);
    }
  });

  it("refuses a missing, http or non-bare DEMO_ORIGIN without a request", async () => {
    const never = (async () => { throw new Error("requested"); }) as unknown as typeof fetch;
    for (const origin of ["", "http://demo.example.test", `${ORIGIN}/`, `${ORIGIN}/x`]) {
      const r = await use(never, origin);
      expect(r.exitCode, origin).toBe(1);
      expect(r.lines[0], origin).toContain("DEMO_ORIGIN");
    }
  });
});

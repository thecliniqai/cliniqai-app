/**
 * CI speed-up R3 (PO 2026-12-11): scripts/ci/classify-changes.mjs in git mode, the way the `changes` job runs it, against
 * a throwaway repository in a temp directory; the verdict is read back from the GITHUB_OUTPUT file it writes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ROOT, runChecker } from "./run-checker";

const CLASSIFY = path.join(ROOT, "scripts/ci/classify-changes.mjs");
const tmpDirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ci-classify-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe("git mode (a throwaway repository)", () => {
  function repo(changed: Record<string, string>) {
    const dir = tmp();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    fs.mkdirSync(path.join(dir, ".planning"));
    fs.writeFileSync(path.join(dir, ".planning/a.md"), "a\n");
    fs.writeFileSync(path.join(dir, "app.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    for (const [file, body] of Object.entries(changed)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), body);
    }
    git("add", "-A");
    git("commit", "-qm", "change");
    return { dir, base };
  }
  function run(dir: string, args: string[]) {
    const out = path.join(dir, "gh-output.txt");
    fs.rmSync(out, { force: true });
    const r = runChecker(process.execPath, [CLASSIFY, ...args, "--output", out], dir);
    return { ...r, output: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "" };
  }

  it("writes docs_only=true for a docs-only pull request", () => {
    const { dir, base } = repo({ ".planning/b.md": "b\n", "CLAUDE.md": "c\n" });
    const r = run(dir, ["--event", "pull_request", "--base", base]);
    expect(r.status).toBe(0);
    expect(r.output).toBe("docs_only=true\n");
  });

  it("writes docs_only=false when the pull request touches code, and for a push", () => {
    const { dir, base } = repo({ ".planning/b.md": "b\n", "app.ts": "export const x = 1;\n" });
    expect(run(dir, ["--event", "pull_request", "--base", base]).output).toBe("docs_only=false\n");
    const pushDir = repo({ ".planning/b.md": "b\n" });
    expect(run(pushDir.dir, ["--event", "push", "--base", pushDir.base]).output).toBe("docs_only=false\n");
  });

  it("writes docs_only=false when the base is missing or unknown", () => {
    const { dir } = repo({ ".planning/b.md": "b\n" });
    expect(run(dir, ["--event", "pull_request", "--base", ""]).output).toBe("docs_only=false\n");
    expect(run(dir, ["--event", "pull_request", "--base", "0123456789abcdef0123456789abcdef01234567"]).output).toBe("docs_only=false\n");
  });
});

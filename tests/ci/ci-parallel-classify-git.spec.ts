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
    expect(r.output).toContain("docs_only=true\n");
  });

  it("writes docs_only=false when the pull request touches code, and for a push", () => {
    const { dir, base } = repo({ ".planning/b.md": "b\n", "app.ts": "export const x = 1;\n" });
    expect(run(dir, ["--event", "pull_request", "--base", base]).output).toContain("docs_only=false\n");
    const pushDir = repo({ ".planning/b.md": "b\n" });
    expect(run(pushDir.dir, ["--event", "push", "--base", pushDir.base]).output).toContain("docs_only=false\n");
  });

  it("writes the lanes: smoke for an ordinary change; full for the label, a PR into main and a push", () => {
    const { dir, base } = repo({ "features/patients/list.ts": "export {};\n" });
    const pr = ["--event", "pull_request", "--base", base];
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "false"]).output).toBe("docs_only=false\ne2e_lane=smoke\ndb_job=false\nfull_pending=false\n");
    const full = "docs_only=false\ne2e_lane=full\ndb_job=true\nfull_pending=false\n";
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "true"]).output).toBe(full);
    expect(run(dir, [...pr, "--base-ref", "main", "--full-label", "false"]).output).toBe(full);
    expect(run(dir, ["--event", "push", "--base", base]).output).toBe(full);
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "true", "--draft", "true"]).output).toBe("docs_only=false\ne2e_lane=smoke\ndb_job=true\nfull_pending=true\n");
    expect(run(dir, [...pr, "--base-ref", "main", "--full-label", "false", "--draft", "true"]).output).toBe(full);
    expect(run(dir, ["--event", "schedule", "--base", ""]).output).toBe(full);
    expect(run(dir, ["--event", "pull_request", "--base", ""]).output).toBe(full);
  });

  it("writes docs_only=false when the base is missing or unknown", () => {
    const { dir } = repo({ ".planning/b.md": "b\n" });
    expect(run(dir, ["--event", "pull_request", "--base", ""]).output).toContain("docs_only=false\n");
    expect(run(dir, ["--event", "pull_request", "--base", "0123456789abcdef0123456789abcdef01234567"]).output).toContain("docs_only=false\n");
  });

  describe("against a fetched feature/v2 (the base-switch bypass, review 2026-12-11)", () => {
    /**
     * origin (bare) holds feature/v2 = F. The PR branch H is B + a docs commit, where B = F + a code commit. A PR H → B
     * is docs-only against its base, but switching the base to feature/v2 would merge B's code untested.
     */
    function stacked() {
      const root = tmp();
      const origin = path.join(root, "origin.git");
      const work = path.join(root, "work");
      const sh = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
      sh(root, "init", "-q", "--bare", origin);
      sh(root, "init", "-q", "-b", "feature/v2", work);
      fs.mkdirSync(path.join(work, ".planning"));
      fs.writeFileSync(path.join(work, ".planning/a.md"), "a\n");
      fs.writeFileSync(path.join(work, "app.ts"), "export {};\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "F");
      sh(work, "remote", "add", "origin", origin);
      sh(work, "push", "-q", "origin", "feature/v2");
      sh(work, "checkout", "-q", "-b", "B");
      fs.writeFileSync(path.join(work, "app.ts"), "export const untested = 1;\n");
      sh(work, "commit", "-qam", "B: code");
      const b = sh(work, "rev-parse", "HEAD");
      sh(work, "checkout", "-q", "-b", "H");
      fs.writeFileSync(path.join(work, ".planning/b.md"), "b\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "H: docs");
      // The checkout's own origin/feature/v2 is stale on purpose: the classifier must fetch it.
      sh(work, "update-ref", "-d", "refs/remotes/origin/feature/v2");
      return { work, origin, b, sh };
    }

    it("a docs-only PR into a code branch is a full run (feature/v2 diff holds the code)", () => {
      const { work, b } = stacked();
      expect(run(work, ["--event", "pull_request", "--base", b]).output).toContain("docs_only=true\n");
      const r = run(work, ["--event", "pull_request", "--base", b, "--against-branch", "feature/v2"]);
      expect(r.output).toContain("docs_only=false\n");
      expect(r.stdout).toContain("differ from origin/feature/v2 and are not docs-only");
      expect(r.stdout).toContain("- `app.ts`");
    });

    it("a docs-only PR straight off feature/v2 stays docs-only", () => {
      const { work, sh } = stacked();
      sh(work, "checkout", "-q", "-b", "D", "feature/v2");
      fs.writeFileSync(path.join(work, "CLAUDE.md"), "c\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "D: docs");
      const f = sh(work, "rev-parse", "feature/v2");
      expect(run(work, ["--event", "pull_request", "--base", f, "--against-branch", "feature/v2"]).output).toContain("docs_only=true\n");
    });

    it("a fetch error is a full run", () => {
      const { work, b, sh } = stacked();
      sh(work, "remote", "set-url", "origin", path.join(work, "no-such-remote.git"));
      const r = run(work, ["--event", "pull_request", "--base", b, "--against-branch", "feature/v2"]);
      expect(r.output).toContain("docs_only=false\n");
      expect(r.stdout).toContain("could not be listed");
    });
  });
});

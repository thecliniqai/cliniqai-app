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

  it("writes the lanes: smoke for an ordinary change; full for the label, feature/v2 into main and a push", () => {
    const { dir, base } = repo({ "features/patients/list.ts": "export {};\n" });
    const pr = ["--event", "pull_request", "--base", base];
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "false"]).output).toBe("docs_only=false\ne2e_lane=smoke\ndb_job=false\nfull_pending=false\n");
    const full = "docs_only=false\ne2e_lane=full\ndb_job=true\nfull_pending=false\n";
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "true"]).output).toBe(full);
    // An ordinary PR into main, but origin cannot be asked about unreleased commits: every lane.
    expect(run(dir, [...pr, "--base-ref", "main", "--head-ref", "v2/fix-x", "--full-label", "false"]).output).toBe(full);
    expect(run(dir, [...pr, "--base-ref", "main", "--head-ref", "feature/v2", "--full-label", "false"]).output).toBe(full);
    // The head branch is unknown (no flag, or an empty value): every lane.
    expect(run(dir, [...pr, "--base-ref", "main", "--full-label", "false"]).output).toBe(full);
    expect(run(dir, [...pr, "--base-ref", "main", "--head-ref", "", "--full-label", "false"]).output).toBe(full);
    expect(run(dir, ["--event", "push", "--base", base]).output).toBe(full);
    expect(run(dir, [...pr, "--base-ref", "feature/v2", "--full-label", "true", "--draft", "true"]).output).toBe("docs_only=false\ne2e_lane=smoke\ndb_job=true\nfull_pending=true\n");
    expect(run(dir, [...pr, "--base-ref", "main", "--head-ref", "feature/v2", "--full-label", "false", "--draft", "true"]).output).toBe(full);
    expect(run(dir, ["--event", "schedule", "--base", ""]).output).toBe(full);
    expect(run(dir, ["--event", "pull_request", "--base", ""]).output).toBe(full);
  });

  it("writes docs_only=false when the base is missing or unknown", () => {
    const { dir } = repo({ ".planning/b.md": "b\n" });
    expect(run(dir, ["--event", "pull_request", "--base", ""]).output).toContain("docs_only=false\n");
    expect(run(dir, ["--event", "pull_request", "--base", "0123456789abcdef0123456789abcdef01234567"]).output).toContain("docs_only=false\n");
  });

  describe.each(["feature/v2", "main"])("against the fetched default branch %s (the base-switch bypass, review 2026-12-11)", (target) => {
    /**
     * origin (bare) holds the default branch = F. The PR branch H is B + a docs commit, where B = F + a code commit. A PR H → B
     * is docs-only against its base, but switching the base to it would merge B's code untested.
     */
    function stacked() {
      const root = tmp();
      const origin = path.join(root, "origin.git");
      const work = path.join(root, "work");
      const sh = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
      sh(root, "init", "-q", "--bare", origin);
      sh(root, "init", "-q", "-b", target, work);
      fs.mkdirSync(path.join(work, ".planning"));
      fs.writeFileSync(path.join(work, ".planning/a.md"), "a\n");
      fs.writeFileSync(path.join(work, "app.ts"), "export {};\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "F");
      sh(work, "remote", "add", "origin", origin);
      sh(work, "push", "-q", "origin", target);
      sh(work, "checkout", "-q", "-b", "B");
      fs.writeFileSync(path.join(work, "app.ts"), "export const untested = 1;\n");
      sh(work, "commit", "-qam", "B: code");
      const b = sh(work, "rev-parse", "HEAD");
      sh(work, "checkout", "-q", "-b", "H");
      fs.writeFileSync(path.join(work, ".planning/b.md"), "b\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "H: docs");
      // The checkout's own copy of it is stale on purpose: the classifier must fetch it.
      sh(work, "update-ref", "-d", `refs/remotes/origin/${target}`);
      return { work, origin, b, sh };
    }

    it("a docs-only PR into a code branch is a full run (the diff against the default branch holds the code)", () => {
      const { work, b } = stacked();
      expect(run(work, ["--event", "pull_request", "--base", b]).output).toContain("docs_only=true\n");
      const r = run(work, ["--event", "pull_request", "--base", b, "--against-branch", target]);
      expect(r.output).toContain("docs_only=false\n");
      expect(r.stdout).toContain(`differ from origin/${target} and are not docs-only`);
      expect(r.stdout).toContain("- `app.ts`");
    });

    it("a docs-only PR straight off the default branch stays docs-only", () => {
      const { work, sh } = stacked();
      sh(work, "checkout", "-q", "-b", "D", target);
      fs.writeFileSync(path.join(work, "CLAUDE.md"), "c\n");
      sh(work, "add", ".");
      sh(work, "commit", "-qm", "D: docs");
      const f = sh(work, "rev-parse", target);
      expect(run(work, ["--event", "pull_request", "--base", f, "--against-branch", target]).output).toContain("docs_only=true\n");
    });

    it("a deleted or unnamed default branch is a full run", () => {
      const { work, b } = stacked();
      for (const missing of ["no-such-branch", ""]) {
        const r = run(work, ["--event", "pull_request", "--base", b, "--against-branch", missing]);
        expect(r.output, missing).toBe("docs_only=false\ne2e_lane=full\ndb_job=true\nfull_pending=false\n");
      }
    });

    it("a fetch error is a full run", () => {
      const { work, b, sh } = stacked();
      sh(work, "remote", "set-url", "origin", path.join(work, "no-such-remote.git"));
      const r = run(work, ["--event", "pull_request", "--base", b, "--against-branch", target]);
      expect(r.output).toContain("docs_only=false\n");
      expect(r.stdout).toContain("could not be listed");
    });
  });

  describe("a pull request into main and the unreleased commits of feature/v2 (PR #111 review)", () => {
    const FULL = "docs_only=false\ne2e_lane=full\ndb_job=true\nfull_pending=false\n";
    const SMOKE = "docs_only=false\ne2e_lane=smoke\ndb_job=false\nfull_pending=false\n";

    /** origin: main = M; feature/v2 = M + one unreleased commit. The work tree is on main. */
    function release(unreleased: Record<string, string>) {
      const root = tmp();
      const origin = path.join(root, "origin.git");
      const work = path.join(root, "work");
      const sh = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
      const commit = (files: Record<string, string>, message: string) => {
        for (const [f, content] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
          fs.writeFileSync(path.join(work, f), content);
        }
        sh(work, "add", ".");
        sh(work, "commit", "-qm", message);
      };
      sh(root, "init", "-q", "--bare", origin);
      sh(root, "init", "-q", "-b", "main", work);
      commit({ ".planning/a.md": "a\n", "features/patients/list.ts": "export {};\n" }, "M");
      sh(work, "remote", "add", "origin", origin);
      sh(work, "checkout", "-q", "-b", "feature/v2");
      commit(unreleased, "unreleased");
      sh(work, "push", "-q", "origin", "main", "feature/v2");
      sh(work, "checkout", "-q", "main");
      const classify = (head: string, extra: string[] = []) => {
        sh(work, "checkout", "-q", head);
        return run(work, ["--event", "pull_request", "--base", sh(work, "rev-parse", "main"), "--base-ref", "main", "--head-ref", head, "--against-branch", "main", "--against-branch", "main", ...extra]);
      };
      return { work, sh, commit, classify };
    }

    it("runs everything when the head carries them under another name, docs-only or not", () => {
      const unreleased: Record<string, string>[] = [{ ".planning/b.md": "b\n" }, { "features/patients/list.ts": "export const x = 1;\n" }];
      for (const files of unreleased) {
        const { sh, work, commit, classify } = release(files);
        sh(work, "checkout", "-q", "-b", "v2/release-copy", "feature/v2");
        commit({ ".planning/c.md": "c\n" }, "on top");
        const r = classify("v2/release-copy");
        expect(r.output).toBe(FULL);
        expect(r.stdout).toContain("carries commits of `feature/v2` that are not on `main`");
      }
    });

    it("keeps the tiers for a branch from main, before and after the release merge, and after feature/v2 is deleted", () => {
      const { sh, work, commit, classify } = release({ "features/patients/list.ts": "export const x = 1;\n" });
      const branch = (name: string) => {
        sh(work, "checkout", "-q", "-b", name, "main");
        commit({ "features/patients/other.ts": `export const y = "${name}";\n` }, name);
        return classify(name).output;
      };
      expect(branch("v2/before")).toBe(SMOKE);
      sh(work, "checkout", "-q", "main");
      sh(work, "merge", "-q", "--no-ff", "-m", "release", "feature/v2");
      sh(work, "push", "-q", "origin", "main");
      expect(branch("v2/after")).toBe(SMOKE);
      sh(work, "push", "-q", "origin", "--delete", "feature/v2");
      expect(branch("v2/later")).toBe(SMOKE);
      // A stale local copy of the deleted branch does not matter either.
      sh(work, "update-ref", "refs/remotes/origin/feature/v2", "v2/later");
      expect(classify("v2/later").output).toBe(SMOKE);
    });

    it("a docs-only or smoke verdict into feature/v2 already counts the diff against main (the base can be switched)", () => {
      const { sh, work, commit } = release({ "supabase/migrations/000300_x.sql": "select 1;\n" });
      sh(work, "checkout", "-q", "-b", "v2/notes", "feature/v2");
      commit({ ".planning/c.md": "c\n" }, "notes");
      const base = ["--event", "pull_request", "--base", sh(work, "rev-parse", "feature/v2"), "--base-ref", "feature/v2", "--head-ref", "v2/notes", "--against-branch", "feature/v2"];
      expect(run(work, base).output).toContain("docs_only=true\n");
      const r = run(work, [...base, "--against-branch", "main"]);
      expect(r.output).toBe(FULL);
      expect(r.stdout).toContain("differ from origin/feature/v2 or origin/main and are not docs-only");
    });

    it("runs everything when origin does not answer", () => {
      const { sh, work, commit, classify } = release({ ".planning/b.md": "b\n" });
      sh(work, "checkout", "-q", "-b", "v2/x", "main");
      commit({ ".planning/c.md": "c\n" }, "notes");
      sh(work, "remote", "set-url", "origin", path.join(work, "no-such-remote.git"));
      expect(classify("v2/x").output).toBe(FULL);
    });
  });
});

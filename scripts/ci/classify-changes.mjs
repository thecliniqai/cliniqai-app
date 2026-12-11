#!/usr/bin/env node
/**
 * CI change classifier (CI speed-up R3, PO 2026-12-11). Runs in the `changes` job of ci.yml and decides whether a pull
 * request is DOCS-ONLY. On a docs-only change the heavy jobs (Vitest shards, the database job, the e2e shards, the
 * latency budgets, build, zap) are skipped and the `test`, `e2e` and `build` jobs pass with a "skipped: docs-only change"
 * line; `static` and `security` always run in full.
 *
 * Fail-closed by design: anything this script is not sure about is a FULL run.
 *   - only `pull_request` events can be docs-only; `push` and `workflow_dispatch` are always full;
 *   - the diff is `git diff --name-only --no-renames <merge-base(base, HEAD)> HEAD` (old and new names of a rename both
 *     count); a git error, a missing base or an empty diff is a full run;
 *   - every changed path must match the allow-list below; a single other path makes the whole run full.
 *
 * Allow-list (DOCS_ONLY):
 *   - `docs/**` and `.planning/**`, except the files a test reads (TEST_TREE_DOCS below);
 *   - any `*.md` file (CLAUDE.md, README.md, …) that is not under a code or tooling directory (CODE_DIRS below: a `.md` under
 *     app/, features/, lib/, components/, supabase/, tests/, scripts/, .github/ and the other listed trees is NOT docs-only).
 *
 * Usage: node scripts/ci/classify-changes.mjs --event <name> [--base <sha>] [--output <file>] [--summary <file>]
 *        node scripts/ci/classify-changes.mjs --paths <file>     (one path per line; prints the verdict, for local checks)
 * Writes `docs_only=true|false` to `--output` (GITHUB_OUTPUT). Exit 0 always for a verdict; 2 = usage error.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Top-level trees whose files are (or ship with) code, tests, schema or tooling: a `.md` there is not docs-only. */
export const CODE_DIRS = new Set([
  "app",
  "features",
  "lib",
  "components",
  "supabase",
  "tests",
  "scripts",
  ".github",
  ".claude",
  "public",
  "ops",
  "semgrep",
  "lint-fixtures",
  "types",
  "messages",
  "zap",
  "node_modules",
]);

/**
 * Files under docs/ or .planning/ that a test or a generator check reads, so a change there must run the tests:
 *   - tests/design/{approved-tokens,contrast}.spec.ts and tests/e2e/design/fonts.spec.ts read the 06-01b evidence;
 *   - tests/authz/generator-drift.spec.ts checks that AUTHZ-MATRIX.md is what `npm run authz:gen` generates.
 */
export const TEST_TREE_DOCS = [
  /^\.planning\/phases\/06-design-system-pwa-shell\/evidence\/06-01b\//,
  /^\.planning\/phases\/05-db-authorisation-entitlements\/AUTHZ-MATRIX\.md$/,
];

/** True when this one path is documentation only (see the allow-list above). */
export function isDocsPath(path) {
  if (typeof path !== "string" || path === "" || path.includes("\0")) return false;
  if (path.startsWith("/") || path.split("/").some((seg) => seg === ".." || seg === "")) return false;
  if (TEST_TREE_DOCS.some((re) => re.test(path))) return false;
  if (path.startsWith("docs/") || path.startsWith(".planning/")) return true;
  if (!path.endsWith(".md")) return false;
  const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : null;
  return top === null || !CODE_DIRS.has(top);
}

/**
 * The verdict for one run. `paths` is the changed-file list, or null when it could not be computed.
 * @returns {{ docsOnly: boolean, reason: string, offending: string[] }}
 */
export function classify({ event, paths }) {
  if (event !== "pull_request") return { docsOnly: false, reason: `event \`${event}\` always runs in full`, offending: [] };
  if (!Array.isArray(paths)) return { docsOnly: false, reason: "the changed files could not be listed: full run", offending: [] };
  if (paths.length === 0) return { docsOnly: false, reason: "no changed files found: full run", offending: [] };
  const offending = paths.filter((p) => !isDocsPath(p));
  if (offending.length > 0) {
    return { docsOnly: false, reason: `${offending.length} of ${paths.length} changed file(s) are not docs-only: full run`, offending };
  }
  return { docsOnly: true, reason: `all ${paths.length} changed file(s) are docs-only`, offending: [] };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Changed paths between the merge base of `base` and HEAD, or null on any git problem. */
function changedPaths(base) {
  if (!base || !/^[0-9a-f]{7,64}$/i.test(base)) return null;
  try {
    const mergeBase = git(["merge-base", base, "HEAD"]).trim();
    return git(["diff", "--name-only", "--no-renames", "-z", mergeBase, "HEAD"])
      .split("\0")
      .filter((p) => p !== "");
  } catch {
    return null;
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function main() {
  const pathsFile = arg("--paths");
  let verdict;
  if (pathsFile !== undefined) {
    const paths = readFileSync(pathsFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
    verdict = classify({ event: "pull_request", paths });
  } else {
    const event = arg("--event");
    if (!event) {
      console.error("usage: classify-changes.mjs --event <name> [--base <sha>] [--output <file>] [--summary <file>] | --paths <file>");
      process.exit(2);
    }
    verdict = classify({ event, paths: event === "pull_request" ? changedPaths(arg("--base")) : [] });
  }

  const lines = [
    "### Change classification",
    "",
    `**${verdict.docsOnly ? "DOCS-ONLY" : "FULL RUN"}**: ${verdict.reason}.`,
    ...(verdict.docsOnly ? ["", "Skipped: Vitest shards, database job, build, e2e shards, latency budgets, zap. static and security run in full."] : []),
    ...verdict.offending.slice(0, 20).map((p) => `- \`${p}\``),
    ...(verdict.offending.length > 20 ? [`- … and ${verdict.offending.length - 20} more`] : []),
  ];
  console.log(lines.join("\n"));
  const summary = arg("--summary");
  if (summary) appendFileSync(summary, `${lines.join("\n")}\n`);
  const output = arg("--output");
  if (output) appendFileSync(output, `docs_only=${verdict.docsOnly}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

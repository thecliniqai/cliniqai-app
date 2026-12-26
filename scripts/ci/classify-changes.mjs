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
 *   - files under `docs/` and `.planning/` with a non-code extension (DOC_EXTENSIONS: .md and images/video/PDF; any
 *     other extension, e.g. .json, .ts, .txt, .html, .css, is a full run), except the paths a test reads
 *     (TEST_TREE_DOCS below; tests/ci/ci-parallel-literals.spec.ts proves every path tests/ and scripts/ name is covered);
 *   - any `*.md` file (CLAUDE.md, README.md, …) that is not under a code or tooling directory (CODE_DIRS below: a `.md` under
 *     app/, features/, lib/, components/, supabase/, tests/, scripts/, .github/ and the other listed trees is NOT docs-only).
 *
 * Base switch (review 2026-12-11): a PR's base can be edited (B → the default branch) without a new run, so a docs-only verdict
 * against B alone would let B's untested code merge. With `--against-branch <default branch>` the classifier fetches that
 * branch and requires the diff from merge-base(origin/<default branch>, HEAD) to HEAD to be docs-only too; a fetch or git
 * error is a full run. The flag may be repeated: ci.yml also passes `main`, because GitHub keeps the old green checks of a
 * retargeted PR until the new run's gates finish, so the first verdict must already hold against `main` (PR #111 review).
 * While feature/v2 is ahead of main this makes every PR into feature/v2 a full run; it ends with the release merge.
 *
 * Unreleased commits (PR #111 review): a PR into `main` whose head holds commits that are on origin/feature/v2 but not on
 * origin/main is a release under any branch name and runs everything, docs-only or not. Once feature/v2 is deleted on
 * origin there is nothing to compare and the check is skipped; any other git error is a full run. SECURITY-SENSITIVE: changes to this file get the adversarial review (TEST_STRATEGY §8).
 *
 * Usage: node scripts/ci/classify-changes.mjs --event <name> [--base <sha>] [--against-branch <branch>]... [--output <file>]
 *        [--summary <file>]
 *        node scripts/ci/classify-changes.mjs --paths <file>     (one path per line; prints the verdict, for local checks)
 *        [--base-ref <branch>] [--head-ref <branch>] [--full-label true|false] [--draft true|false]
 * Writes `docs_only=true|false`, `e2e_lane=smoke|full` and `db_job=true|false` to `--output` (GITHUB_OUTPUT). Exit 0 always for a verdict; 2 = usage error.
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
  // tests/e2e/a11y/{amendment,clinical-split,lab-reports,sign-and-bill}-screens.spec.ts read the M0 axe allow-baseline.
  /^\.planning\/phases\/02-ci-e2e-foundations\/evidence\/m0-baseline\//,
  // The dev messaging sink's file (lib/messaging/dev-logger.ts; read by the messaging specs and the e2e global setup).
  /^\.planning\/dev-messages\.txt$/,
];

/** Extensions that can be docs-only under docs/ and .planning/ (lower case, exact). Anything else is a full run. */
export const DOC_EXTENSIONS = new Set([".md", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".webm", ".pdf"]);

/**
 * Tiered PR checks (PO 2026-12-25): a pull request runs the smoke browser lane unless one of these paths changes; then
 * it runs the full lane, as does the `full-e2e` label, the PR from `feature/v2` into `main`, and every event that is not a pull request
 * (the nightly run). Sign-in, sessions, permissions, tenancy, billing, platform admin, privacy, schema, the shared
 * shell, dependencies, and the test and CI machinery itself.
 */
export const FULL_E2E_PATHS = [
  /^supabase\//,
  /^\.github\//,
  /^scripts\/ci\//,
  /^(package|package-lock)\.json$/,
  /^\.nvmrc$/,
  /^[^/]+\.(ts|mjs|js|json)$/, // root config: next, playwright, proxy, instrumentation, tsconfig, vercel
  /^tests\/(e2e|helpers|setup|fixtures)\//, // a changed browser spec must run in its own PR
  /^lib\/(api|audit|auth|billing|commands|db|entitlements|env|files|jobs|live|messaging|money|nav|permissions|pwa|query|rate-limit|security|session|storage|supabase|webhooks)/,
  /^features\/(api-keys|auth|billing|clinics|dpdp|onboarding|platform|privacy|session|settings|sharing|signatures|staff|subscriptions|webhooks)\//,
  /^features\/patients\/consent/,
  /^components\/(auth|billing|legal|onboarding|privacy|profile\/security|public|security|settings|shell|signatures|staff|subscription|ui)\//,
  /^components\/(patients\/profile\/billing-tab|queue\/checkout-drawer|consultation\/sign-and-bill)/,
  /(^|\/)(layout|middleware|proxy)\.tsx?$/,
  /^app\/(api|auth|billing|legal|offline|r|reports|reschedule|s|sw\.js|\(auth\)|\(onboarding\)|\(platform\))\//,
  /^app\/\(dashboard\)\/(billing|settings|profile\/security|patients\/\[id\]\/(consent|billing))\//,
  /^app\/globals\.css$/,
  /^(zap|scripts\/security)\//,
];

/** Until it is deleted (PO 2026-12-25): a pull request from this branch into `main` is a whole release and runs every lane. */
export const RELEASE_HEAD = "feature/v2";

/** The database job (pgTAP, types, drift, lints, canary) runs when one of these changes, and always outside a PR. */
export const DB_PATHS = [
  /^supabase\//,
  /^types\/database\.ts$/,
  /^scripts\//,
  /^lint-fixtures\//,
  /^\.github\//,
  /^(package|package-lock)\.json$/,
  /^tests\/(security|setup|utils)\//,
  /^lib\/(auth|datetime|permissions|security|supabase)/,
  /^lib\/utils\/filter-values/,
  /^features\/(patients|visits)\/schema/, // read by the clinic-date spec that test-db runs in a non-UTC zone,
];

/**
 * Why a pull request must run everything whatever it changed (null = no such reason). `release`: the head holds commits of
 * feature/v2 that main does not have; null = could not be determined.
 * @param {{ baseRef?: string, headRef?: string, release?: boolean | null }} input
 */
export function releaseReason({ baseRef = "", headRef = "", release = false }) {
  if (baseRef !== "main") return null;
  if (headRef === "") return "the head branch of a pull request into `main` is not known";
  if (headRef === RELEASE_HEAD) return `a pull request from \`${RELEASE_HEAD}\` into \`main\` is a release`;
  if (release === null) return `the unreleased commits of \`${RELEASE_HEAD}\` could not be checked`;
  if (release) return `the pull request carries commits of \`${RELEASE_HEAD}\` that are not on \`main\``;
  return null;
}

/**
 * Which lanes a run needs. While a pull request is a DRAFT, a full-lane change runs the smoke lane and reports `pending`:
 * the `e2e` gate then fails, so the full lane runs once, when the pull request is marked ready, and never goes missing.
 * Fail-closed: an unknown or empty diff, a pull request into `main` whose head branch is not known, or any event but a
 * pull request, runs everything.
 * @param {{ event: string, paths: string[] | null, againstPaths?: string[] | null, label?: boolean, baseRef?: string, headRef?: string, draft?: boolean, release?: boolean | null }} input
 * @returns {{ e2e: "smoke" | "full", db: boolean, pending: boolean, reason: string }}
 */
export function lanes({ event, paths, againstPaths, label = false, baseRef = "", headRef = "", draft = false, release = false }) {
  const full = (reason) => ({ e2e: /** @type {const} */ ("full"), db: true, pending: false, reason });
  if (event !== "pull_request") return full(`event \`${event}\` runs every lane`);
  const whole = releaseReason({ baseRef, headRef, release });
  if (whole) return full(`${whole}: every lane`);
  if (!Array.isArray(paths) || paths.length === 0) return full("the changed files are not known: every lane");
  if (againstPaths === null) return full("the diff against the protected branch is not known: every lane");
  const all = [...new Set([...paths, ...(againstPaths ?? [])])];
  const hit = all.find((p) => FULL_E2E_PATHS.some((re) => re.test(p)));
  const db = label || all.some((p) => DB_PATHS.some((re) => re.test(p)));
  if (label || hit) {
    const why = label ? "the `full-e2e` label is set" : `\`${hit}\` is a full-lane path`;
    if (draft) return { e2e: "smoke", db, pending: true, reason: `${why}; draft: the full lane runs when the pull request is marked ready` };
    return { e2e: "full", db, pending: false, reason: why };
  }
  return { e2e: "smoke", db, pending: false, reason: "no full-lane path changed: smoke journeys (the full lane runs nightly)" };
}

function extensionOf(path) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

/** True when this one path is documentation only (see the allow-list above). */
export function isDocsPath(path) {
  if (typeof path !== "string" || path === "" || path.includes("\0")) return false;
  if (path.startsWith("/") || path.split("/").some((seg) => seg === ".." || seg === "")) return false;
  if (TEST_TREE_DOCS.some((re) => re.test(path))) return false;
  if (path.startsWith("docs/") || path.startsWith(".planning/")) return DOC_EXTENSIONS.has(extensionOf(path));
  if (!path.endsWith(".md")) return false;
  const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : null;
  return top === null || !CODE_DIRS.has(top);
}

/**
 * The verdict for one run. `paths` is the changed-file list, or null when it could not be computed; `againstPaths` (when
 * given) is the diff against the protected branch, or null when it could not be computed.
 * @param {{ event: string, paths: string[] | null, againstPaths?: string[] | null, againstLabel?: string, whole?: string | null }} input `whole`: {@link releaseReason}
 * @returns {{ docsOnly: boolean, reason: string, offending: string[] }}
 */
export function classify({ event, paths, againstPaths, againstLabel = "the protected branch", whole = null }) {
  if (event !== "pull_request") return { docsOnly: false, reason: `event \`${event}\` always runs in full`, offending: [] };
  if (whole) return { docsOnly: false, reason: `${whole}: full run`, offending: [] };
  if (!Array.isArray(paths)) return { docsOnly: false, reason: "the changed files could not be listed: full run", offending: [] };
  if (paths.length === 0) return { docsOnly: false, reason: "no changed files found: full run", offending: [] };
  const offending = paths.filter((p) => !isDocsPath(p));
  if (offending.length > 0) {
    return { docsOnly: false, reason: `${offending.length} of ${paths.length} changed file(s) are not docs-only: full run`, offending };
  }
  if (againstPaths !== undefined) {
    if (!Array.isArray(againstPaths)) {
      return { docsOnly: false, reason: `the diff against ${againstLabel} could not be listed: full run`, offending: [] };
    }
    const extra = againstPaths.filter((p) => !isDocsPath(p));
    if (extra.length > 0) {
      return {
        docsOnly: false,
        reason: `${extra.length} file(s) differ from ${againstLabel} and are not docs-only (a base switch would merge them untested): full run`,
        offending: extra,
      };
    }
  }
  return { docsOnly: true, reason: `all ${paths.length} changed file(s) are docs-only`, offending: [] };
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Fetches `branch` from origin into refs/remotes/origin/<branch> and returns the paths changed between the merge base
 * of that ref and HEAD, or null on any fetch or git problem.
 */
function pathsAgainstBranch(branch) {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") || branch.startsWith("-")) return null;
  try {
    git(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    const sha = git(["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`]).trim();
    return changedPaths(sha);
  } catch {
    return null;
  }
}

/** The union of the diffs against every branch, or null when one could not be computed. */
function pathsAgainstBranches(branches) {
  const all = new Set();
  for (const branch of new Set(branches)) {
    const paths = pathsAgainstBranch(branch);
    if (paths === null) return null;
    paths.forEach((p) => all.add(p));
  }
  return [...all];
}

/**
 * Whether HEAD holds commits that are on origin's feature/v2 but not on its main: true, false (also when feature/v2 no
 * longer exists there), or null when git could not tell. Common commits are the ancestors of the merge bases.
 */
function carriesRelease() {
  try {
    const remote = git(["ls-remote", "origin", `refs/heads/${RELEASE_HEAD}`]).trim();
    if (remote === "") return false; // git answered and the branch is gone; a failed request throws
    git(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${RELEASE_HEAD}:refs/remotes/origin/${RELEASE_HEAD}`, "+refs/heads/main:refs/remotes/origin/main"]);
    const bases = git(["merge-base", "--all", "HEAD", `refs/remotes/origin/${RELEASE_HEAD}`]).split("\n").filter(Boolean);
    return Number(git(["rev-list", "--count", ...bases, "^refs/remotes/origin/main"]).trim()) > 0;
  } catch {
    return null;
  }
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

function args(name) {
  return process.argv.flatMap((a, i) => (a === name ? [process.argv[i + 1] ?? ""] : []));
}

function main() {
  const pathsFile = arg("--paths");
  let verdict;
  let lane;
  const label = arg("--full-label") === "true";
  const baseRef = arg("--base-ref") ?? "";
  const headRef = arg("--head-ref") ?? "";
  const draft = arg("--draft") === "true";
  if (pathsFile !== undefined) {
    const paths = readFileSync(pathsFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
    verdict = classify({ event: "pull_request", paths, whole: releaseReason({ baseRef, headRef }) });
    lane = lanes({ event: "pull_request", paths, label, baseRef, headRef, draft });
  } else {
    const event = arg("--event");
    if (!event) {
      console.error("usage: classify-changes.mjs --event <name> [--base <sha>] [--against-branch <branch>] [--output <file>] [--summary <file>] | --paths <file>");
      process.exit(2);
    }
    const against = args("--against-branch");
    const isPr = event === "pull_request";
    const input = {
      event,
      paths: isPr ? changedPaths(arg("--base")) : [],
      ...(against.length > 0 ? { againstPaths: isPr ? pathsAgainstBranches(against) : [], againstLabel: [...new Set(against)].map((b) => `origin/${b}`).join(" or ") } : {}),
    };
    const release = isPr && baseRef === "main" ? carriesRelease() : false;
    verdict = classify({ ...input, whole: isPr ? releaseReason({ baseRef, headRef, release }) : null });
    lane = lanes({ ...input, label, baseRef, headRef, draft, release });
  }

  const lines = [
    "### Change classification",
    "",
    `**${verdict.docsOnly ? "DOCS-ONLY" : "FULL RUN"}**: ${verdict.reason}.`,
    ...(verdict.docsOnly ? ["", "Skipped: Vitest shards, database job, build, e2e shards, latency budgets, zap. static and security run in full."] : ["", `Browser lane: **${lane.e2e}** (${lane.reason}). Database job: **${lane.db ? "runs" : "skipped, no database path changed"}**.`]),
    ...verdict.offending.slice(0, 20).map((p) => `- \`${p}\``),
    ...(verdict.offending.length > 20 ? [`- … and ${verdict.offending.length - 20} more`] : []),
  ];
  console.log(lines.join("\n"));
  const summary = arg("--summary");
  if (summary) appendFileSync(summary, `${lines.join("\n")}\n`);
  const output = arg("--output");
  if (output) appendFileSync(output, `docs_only=${verdict.docsOnly}\ne2e_lane=${lane.e2e}\ndb_job=${lane.db}\nfull_pending=${lane.pending}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

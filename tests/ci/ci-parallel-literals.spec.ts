/**
 * CI speed-up R3 (review 2026-12-11): every repository path under `.planning/` or the docs tree that a file in tests/
 * or scripts/ names as a bare string literal (a fixture, a baseline, an evidence file a spec reads) must classify as NOT
 * docs-only in scripts/ci/classify-changes.mjs, so a PR that changes it runs the tests. A literal naming a directory
 * covers everything under it. Paths that are only written (a script's default output directory, screenshots a capture
 * spec produces) or named by tools that never run in the PR lane are exempt below, each with its reason; an exemption
 * that no longer matches a literal fails, so the list cannot go stale.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isDocsPath } from "../../scripts/ci/classify-changes.mjs";
import { ROOT } from "./run-checker";

/** Files whose literals are patterns or fixtures of a path classifier, not paths into the repository. */
const EXEMPT_FILES = new Map<string, string>([
  ["scripts/ci/classify-changes.mjs", "the classifier's own allow-list patterns"],
  ["scripts/ci/assert-no-doc-grep-tests.mjs", "the doc-grep gate's own patterns"],
  ["tests/ci/doc-grep-gate.spec.ts", "fixtures of the doc-grep gate (written to a temp tree)"],
  ["tests/ci/ci-parallel-gates.spec.ts", "classifier fixtures"],
  ["tests/ci/ci-parallel-classify-git.spec.ts", "classifier fixtures (a temp repository)"],
  ["scripts/prod/g6-checklist.mjs", "the PO's production checklist (V2-15), run by hand, never in CI; it names runbooks"],
  ["scripts/m0-baseline-report.mjs", "writes the M0 report and (--update-fmp) the plan's appendix; run by the nightly baseline lane, never the PR lane"],
]);

/** Literal paths that are outputs only (file + path → reason). */
const EXEMPT_PATHS = new Map<string, string>([
  ["scripts/db/diagnostics.mjs\t.planning/phases/05-db-authorisation-entitlements/evidence/05a/diagnostics", "default --out-dir (written)"],
  ["scripts/design/screenshot-index.mjs\t.planning/phases/06-design-system-pwa-shell/evidence/06-08/screens", "nightly design lane only (e2e:g3)"],
  ["scripts/dpdp/retention-report.mjs\t.planning/phases/13-dpdp-lifecycle/13-APPROVAL.md", "rendered by --approval (written)"],
  ["scripts/dpdp/retention-report.mjs\t.planning/phases/13-dpdp-lifecycle/evidence", "report output (written)"],
  ["scripts/drift/hosted-dump-diff.mjs\t.planning/phases/03-platform-hygiene/evidence/b1", "default --out (written; the spec passes its own)"],
  ["scripts/perf/db-top-queries.ts\t.planning/phases/09E-caching-speed/evidence", "report output (written)"],
  ["scripts/perf/staging-smoke.ts\t.planning/phases/09E-caching-speed/evidence", "report output (written)"],
  ["tests/e2e/consult/tablet-captures.spec.ts\t.planning/phases/09B-consult-workspace/evidence/screens", "captures written by the spec"],
  ["tests/e2e/consult/tablet-captures.spec.ts\t.planning/sketches/v2-dx-evidence/screens/consult", "named in the header comment only"],
  ["tests/e2e/design/screens/calendar.spec.ts\t.planning/phases/09F-calendar-views/evidence/screens", "captures written (design lane)"],
  ["tests/e2e/design/screens/schedule.spec.ts\t.planning/phases/08-front-desk/evidence/screens/schedule", "captures written (design lane)"],
  ["tests/e2e/design/screens/screenshot-set.spec.ts\t.planning/phases/06-design-system-pwa-shell/evidence/06-08/screens", "captures written (design lane)"],
  ["tests/e2e/design/screens/today-board.spec.ts\t.planning/phases/08-front-desk/evidence/screens/today", "captures written (design lane)"],
]);

const Q = "\\x27[^\\x27\\\\\\n]*(?:\\\\.[^\\x27\\\\\\n]*)*\\x27";
const DQ = "\\x22[^\\x22\\\\\\n]*(?:\\\\.[^\\x22\\\\\\n]*)*\\x22";
const BT = "\\x60[^\\x60\\\\]*(?:\\\\.[^\\x60\\\\]*)*\\x60";
const LITERAL = new RegExp(`${Q}|${DQ}|${BT}`, "g");
/** A bare repository path into .planning/ or the docs tree (optionally after ./ or ../ segments), no whitespace. */
const BARE_PATH = /^(?:\.{1,2}\/)*(?:\.planning|docs)\/\S*$/;

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
    return /\.(?:[cm]?[jt]sx?)$/.test(e.name) ? [p] : [];
  });
}

interface Named {
  file: string;
  repoPath: string;
  isFile: boolean;
}

function namedPaths(): Named[] {
  const out: Named[] = [];
  for (const abs of [...walk(path.join(ROOT, "tests")), ...walk(path.join(ROOT, "scripts"))]) {
    const file = path.relative(ROOT, abs).split(path.sep).join("/");
    if (EXEMPT_FILES.has(file)) continue;
    for (const m of fs.readFileSync(abs, "utf8").matchAll(LITERAL)) {
      const text = m[0].slice(1, -1);
      if (!BARE_PATH.test(text)) continue;
      // Up to the first placeholder (`${…}`, `<width>`, `{a,b}`, a glob or an anchor), without a trailing slash.
      const repoPath = text.replace(/^(?:\.{1,2}\/)+/, "").split(/\$\{|[<{*#?]/)[0].replace(/\/+$/, "");
      const last = repoPath.slice(repoPath.lastIndexOf("/") + 1);
      out.push({ file, repoPath, isFile: /\.[A-Za-z0-9]+$/.test(last) });
    }
  }
  return out;
}

describe("paths named in tests/ and scripts/ are never docs-only", () => {
  const named = namedPaths();

  it("finds the known test inputs (the scan works)", () => {
    const paths = new Set(named.map((n) => n.repoPath));
    expect(paths).toContain(".planning/phases/02-ci-e2e-foundations/evidence/m0-baseline/axe");
    expect(paths).toContain(".planning/phases/06-design-system-pwa-shell/evidence/06-01b");
    expect(paths).toContain(".planning/dev-messages.txt");
  });

  it("each named path (or anything under a named directory) classifies as a full run", () => {
    const docsOnly = named
      .filter((n) => !EXEMPT_PATHS.has(`${n.file}\t${n.repoPath}`))
      .filter((n) => (n.isFile ? isDocsPath(n.repoPath) : ["x.md", "x.png", "a/b.md"].some((f) => isDocsPath(`${n.repoPath}/${f}`))))
      .map((n) => `${n.file}: ${n.repoPath}${n.isFile ? "" : "/"}`);
    expect(docsOnly).toEqual([]);
  });

  it("every exemption still matches a literal", () => {
    const seen = new Set(named.map((n) => `${n.file}\t${n.repoPath}`));
    expect([...EXEMPT_PATHS.keys()].filter((k) => !seen.has(k))).toEqual([]);
    const files = new Set(walk(path.join(ROOT, "tests")).concat(walk(path.join(ROOT, "scripts"))).map((a) => path.relative(ROOT, a).split(path.sep).join("/")));
    expect([...EXEMPT_FILES.keys()].filter((f) => !files.has(f))).toEqual([]);
  });
});

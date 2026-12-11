/**
 * CI speed-up R1-R3 (PO 2026-12-11): the docs-only classifier (scripts/ci/classify-changes.mjs) and the required-check
 * gate verdict (scripts/ci/needs-gate.mjs), run as child processes the way ci.yml runs them. The classifier's git mode
 * is in ci-parallel-classify-git.spec.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify, isDocsPath } from "../../scripts/ci/classify-changes.mjs";
import { verdict } from "../../scripts/ci/needs-gate.mjs";
import { ROOT, runChecker } from "./run-checker";

const CLASSIFY = path.join(ROOT, "scripts/ci/classify-changes.mjs");
const GATE = path.join(ROOT, "scripts/ci/needs-gate.mjs");
const tmpDirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ci-parallel-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function classifyPaths(paths: string[]) {
  const dir = tmp();
  const list = path.join(dir, "paths.txt");
  fs.writeFileSync(list, paths.join("\n"));
  return runChecker(process.execPath, [CLASSIFY, "--paths", list]);
}

describe("docs-only classifier", () => {
  it("a docs/.planning/root-markdown change is docs-only", () => {
    const r = classifyPaths(["docs/v2/V2_MASTER_ROADMAP.md", ".planning/STATE.md", ".planning/phases/11-x/evidence/run.txt", "CLAUDE.md", "README.md"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("**DOCS-ONLY**: all 5 changed file(s) are docs-only");
  });

  it("a mixed change is a full run and names the code path", () => {
    const r = classifyPaths(["docs/v2/x.md", "features/patients/service.ts"]);
    expect(r.stdout).toContain("**FULL RUN**: 1 of 2 changed file(s) are not docs-only");
    expect(r.stdout).toContain("- `features/patients/service.ts`");
  });

  it("a migration, a workflow, package files and config are full runs", () => {
    for (const p of ["supabase/migrations/000300_x.sql", ".github/workflows/ci.yml", "package.json", "package-lock.json", "vitest.config.ts", "playwright.config.ts", "next.config.ts", ".gitleaks.toml", "scripts/ci/x.mjs", "tests/ci/x.spec.ts"]) {
      expect(classify({ event: "pull_request", paths: ["docs/a.md", p] }).docsOnly, p).toBe(false);
    }
  });

  it("a README under app code or tooling directories is not docs-only", () => {
    for (const p of ["app/README.md", "features/x/NOTES.md", "lib/pdf/fonts/PROVENANCE.md", "components/README.md", "supabase/README.md", "tests/README.md", "scripts/README.md", ".github/PULL_REQUEST_TEMPLATE.md", "public/terms.md"]) {
      expect(isDocsPath(p), p).toBe(false);
    }
    expect(isDocsPath("docs/runbooks/jobs.md")).toBe(true);
  });

  it("files under .planning that tests read are not docs-only", () => {
    expect(isDocsPath(".planning/phases/06-design-system-pwa-shell/evidence/06-01b/contrast.md")).toBe(false);
    expect(isDocsPath(".planning/phases/06-design-system-pwa-shell/evidence/06-01b/clinic-paper.approved.css")).toBe(false);
    expect(isDocsPath(".planning/phases/05-db-authorisation-entitlements/AUTHZ-MATRIX.md")).toBe(false);
    expect(isDocsPath(".planning/phases/05-db-authorisation-entitlements/05-SUMMARY.md")).toBe(true);
  });

  it("fails closed: push/dispatch, an unknown diff or an empty diff is a full run", () => {
    expect(classify({ event: "push", paths: ["docs/a.md"] }).docsOnly).toBe(false);
    expect(classify({ event: "workflow_dispatch", paths: ["docs/a.md"] }).docsOnly).toBe(false);
    expect(classify({ event: "pull_request", paths: null }).docsOnly).toBe(false);
    expect(classify({ event: "pull_request", paths: [] }).docsOnly).toBe(false);
    expect(isDocsPath("docs/../app/x.md")).toBe(false);
  });
});

describe("required-check gate verdict", () => {
  const ok = { result: "success", outputs: {} };
  const changes = (docsOnly: boolean) => ({ result: "success", outputs: { docs_only: String(docsOnly) } });
  function gate(needs: unknown) {
    return runChecker(process.execPath, [GATE, "--gate", "test"], ROOT, { NEEDS_JSON: JSON.stringify(needs) });
  }

  it("passes a full run only when every needed job succeeded", () => {
    expect(gate({ changes: changes(false), "test-shard": ok, "test-db": ok }).status).toBe(0);
    for (const bad of ["failure", "cancelled", "skipped"]) {
      const r = gate({ changes: changes(false), "test-shard": { result: bad }, "test-db": ok });
      expect(r.status, bad).toBe(1);
      expect(r.stdout).toContain("**1 needed job(s) did not pass:** `test-shard`");
    }
  });

  it("passes a docs-only run whose heavy jobs were skipped, with the skip line", () => {
    const r = gate({ changes: changes(true), "e2e-shard": { result: "skipped" }, "e2e-latency": { result: "skipped" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("**skipped: docs-only change**");
  });

  it("fails a docs-only run when a needed job failed or was cancelled", () => {
    expect(gate({ changes: changes(true), "e2e-shard": { result: "failure" }, "e2e-latency": { result: "skipped" } }).status).toBe(1);
    expect(gate({ changes: changes(true), "e2e-shard": { result: "cancelled" }, "e2e-latency": { result: "skipped" } }).status).toBe(1);
  });

  it("fails when the classifier did not succeed, even if everything else was skipped", () => {
    for (const result of ["failure", "cancelled", "skipped"]) {
      const r = gate({ changes: { result, outputs: {} }, "test-shard": { result: "skipped" }, "test-db": { result: "skipped" } });
      expect(r.status, result).toBe(1);
      expect(r.stdout).toContain("`changes` did not succeed");
    }
    expect(verdict({ "test-db": ok }).pass).toBe(false);
  });

  it("refuses unreadable input (exit 2)", () => {
    expect(runChecker(process.execPath, [GATE, "--gate", "test"], ROOT, { NEEDS_JSON: "not json" }).status).toBe(2);
  });
});

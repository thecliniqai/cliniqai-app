/**
 * CI speed-up R1-R3 (PO 2026-12-11): the docs-only classifier (scripts/ci/classify-changes.mjs) and the required-check
 * gate verdict (scripts/ci/needs-gate.mjs) and the merged e2e lane-size gate (scripts/ci/assert-playwright-report.mjs),
 * run as child processes the way ci.yml runs them. The classifier's git mode is in ci-parallel-classify-git.spec.ts; the
 * paths tests/ and scripts/ name are checked in ci-parallel-literals.spec.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify, isDocsPath, lanes } from "../../scripts/ci/classify-changes.mjs";
import { SMOKE_REQUIRED } from "../../scripts/ci/assert-playwright-report.mjs";
import { verdict } from "../../scripts/ci/needs-gate.mjs";
import { ROOT, runChecker } from "./run-checker";

const CLASSIFY = path.join(ROOT, "scripts/ci/classify-changes.mjs");
const GATE = path.join(ROOT, "scripts/ci/needs-gate.mjs");
const LANE = path.join(ROOT, "scripts/ci/assert-playwright-report.mjs");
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
    const r = classifyPaths(["docs/v2/V2_MASTER_ROADMAP.md", ".planning/STATE.md", ".planning/phases/11-x/evidence/screen.png", "CLAUDE.md", "README.md"]);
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

  it("under docs/ and .planning/ only non-code extensions are docs-only", () => {
    for (const p of ["docs/a.md", "docs/img/a.png", "docs/a.jpg", "docs/a.jpeg", "docs/a.gif", "docs/a.svg", "docs/a.webp", ".planning/x/a.webm", ".planning/x/a.pdf"]) {
      expect(isDocsPath(p), p).toBe(true);
    }
    for (const p of ["docs/a.json", "docs/a.ts", "docs/a.txt", "docs/a.html", "docs/a.css", ".planning/x/a.tap", ".planning/x/a.sql", ".planning/x/a.js", ".planning/x/Makefile", "docs/a.MD"]) {
      expect(isDocsPath(p), p).toBe(false);
    }
  });

  it("the M0 axe allow-baseline and the dev messaging sink are not docs-only", () => {
    expect(isDocsPath(".planning/phases/02-ci-e2e-foundations/evidence/m0-baseline/axe/desktop-chrome.md")).toBe(false);
    expect(isDocsPath(".planning/phases/02-ci-e2e-foundations/evidence/m0-baseline/README.md")).toBe(false);
    expect(isDocsPath(".planning/dev-messages.txt")).toBe(false);
  });

  it("a docs-only PR diff is a full run when the diff against the default branch holds code (base switch)", () => {
    const base = { event: "pull_request", paths: [".planning/STATE.md"] };
    expect(classify({ ...base, againstPaths: [".planning/STATE.md"] }).docsOnly).toBe(true);
    const switched = classify({ ...base, againstPaths: [".planning/STATE.md", "features/patients/service.ts"] });
    expect(switched.docsOnly).toBe(false);
    expect(switched.offending).toEqual(["features/patients/service.ts"]);
    expect(classify({ ...base, againstPaths: null }).docsOnly).toBe(false);
  });

  it("fails closed: push/dispatch, an unknown diff or an empty diff is a full run", () => {
    expect(classify({ event: "push", paths: ["docs/a.md"] }).docsOnly).toBe(false);
    expect(classify({ event: "workflow_dispatch", paths: ["docs/a.md"] }).docsOnly).toBe(false);
    expect(classify({ event: "pull_request", paths: null }).docsOnly).toBe(false);
    expect(classify({ event: "pull_request", paths: [] }).docsOnly).toBe(false);
    expect(isDocsPath("docs/../app/x.md")).toBe(false);
  });
});

// The same tiers on either base: feature/v2 until it is deleted, and main, where every pull request now goes.
describe.each(["feature/v2", "main"])("tiered lanes, base %s (PO 2026-12-25)", (baseRef) => {
  const pr = (paths: string[], extra = {}) => lanes({ event: "pull_request", baseRef, headRef: "v2/some-change", paths, ...extra });

  it("an ordinary screen change runs the smoke lane without the database job", () => {
    expect(pr(["features/patients/service.ts", "components/patients/list.tsx", "app/(dashboard)/patients/page.tsx"])).toMatchObject({ e2e: "smoke", db: false });
  });

  it("schema, sign-in, permissions, billing, platform, privacy, the shell, dependencies and CI run the full lane", () => {
    for (const p of [
      "supabase/migrations/000300_x.sql", "lib/auth/hard-sign-out.ts", "lib/permissions/x.ts", "lib/session/x.ts", "lib/env.ts", "lib/env-server.ts",
      "features/billing/x.ts", "features/platform/x.ts", "features/dpdp/x.ts", "features/subscriptions/x.ts", "features/staff/x.ts",
      "components/shell/x.tsx", "components/ui/button.tsx", "app/(auth)/login/page.tsx", "app/(platform)/x/page.tsx", "app/(dashboard)/billing/page.tsx",
      "app/(dashboard)/layout.tsx", "app/api/jobs/run/route.ts", "proxy.ts", "playwright.config.ts", "package-lock.json", ".github/workflows/ci.yml",
      "scripts/ci/needs-gate.mjs", "tests/e2e/auth.setup.ts", "tests/e2e/live/clinic-changed.spec.ts", "tests/e2e/perf/latency-ceilings.json", "tests/helpers/sql.ts",
      "features/clinics/switch.ts", "features/signatures/x.ts", "features/patients/consent-actions.ts", "lib/query/x.ts", "lib/live/x.ts", "lib/messaging/x.ts",
      "app/sw.js/route.ts", "app/s/[token]/page.tsx", "app/r/[token]/page.tsx", "app/reschedule/[token]/page.tsx", "app/(dashboard)/settings/team/page.tsx",
      "app/(dashboard)/patients/[id]/consent/page.tsx", "components/public/x.tsx", "components/settings/team/x.tsx", "components/queue/checkout-drawer.tsx", "zap/baseline.conf", "tests/e2e/support/serve.ts", "tests/setup/teardown.ts",
    ]) {
      expect(pr(["features/patients/service.ts", p]).e2e, p).toBe("full");
    }
  });

  it("a schema, permission or test-tooling change runs the database job", () => {
    for (const p of ["supabase/tests/database/x.test.sql", "types/database.ts", "scripts/drift/schema-snapshot.txt", "lib/permissions/x.ts", "tests/security/x.spec.ts", "lib/datetime/format.ts"]) {
      expect(pr([p]).db, p).toBe(true);
    }
  });

  it("a draft with a risky path runs smoke and stays pending; ready runs the full lane; an ordinary draft is not pending", () => {
    expect(pr(["lib/auth/x.ts"], { draft: true })).toMatchObject({ e2e: "smoke", pending: true });
    expect(pr(["lib/auth/x.ts"], { draft: false })).toMatchObject({ e2e: "full", pending: false });
    expect(pr(["features/patients/service.ts"], { draft: true })).toMatchObject({ e2e: "smoke", pending: false });
    expect(pr(["features/patients/service.ts"], { draft: true, baseRef: "main", headRef: "feature/v2" })).toMatchObject({ e2e: "full", pending: false });
    expect(lanes({ event: "pull_request", paths: null, draft: true })).toMatchObject({ e2e: "full", pending: false });
  });

  it("the diff against the protected branch counts too; an unknown one runs everything", () => {
    expect(pr(["features/patients/a.ts"], { againstPaths: ["features/patients/a.ts", "supabase/migrations/1.sql"] })).toMatchObject({ e2e: "full", db: true });
    expect(pr(["features/patients/a.ts"], { againstPaths: null })).toMatchObject({ e2e: "full", db: true });
    expect(lanes({ event: "pull_request", paths: null })).toMatchObject({ e2e: "full", db: true });
    expect(pr([])).toMatchObject({ e2e: "full", db: true });
  });
});

describe("a pull request into main (PO 2026-12-25)", () => {
  const ordinary = { event: "pull_request", baseRef: "main", paths: ["features/patients/service.ts"], againstPaths: ["features/patients/service.ts"] };

  it("runs every lane from feature/v2, draft or not, whatever changed", () => {
    for (const draft of [true, false]) {
      expect(lanes({ ...ordinary, headRef: "feature/v2", draft })).toMatchObject({ e2e: "full", db: true, pending: false });
    }
  });

  it("runs every lane when the head branch is not known (fail closed)", () => {
    expect(lanes(ordinary)).toMatchObject({ e2e: "full", db: true, pending: false });
    expect(lanes({ ...ordinary, headRef: "" })).toMatchObject({ e2e: "full", db: true, pending: false });
  });

  it("is tiered for any other branch, by name exactly; feature/v2's untested content still counts through the diff", () => {
    for (const headRef of ["v2/fix-x", "Feature/V2", "feature/v2-x", "main"]) expect(lanes({ ...ordinary, headRef }), headRef).toMatchObject({ e2e: "smoke", db: false });
    expect(lanes({ ...ordinary, headRef: "v2/copy-of-release", paths: [...ordinary.paths, "supabase/migrations/000300_x.sql"] })).toMatchObject({ e2e: "full", db: true });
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

  it("allows only the skips the classifier named", () => {
    const skipped = { result: "skipped" };
    const lane = (outputs: Record<string, string>) => ({ result: "success", outputs: { docs_only: "false", ...outputs } });
    const e2e = (outputs: Record<string, string>, smoke: unknown, shard: unknown) =>
      gate({ changes: lane(outputs), "e2e-smoke": smoke, "e2e-shard": shard, "e2e-latency": shard }).status;
    expect(e2e({ e2e_lane: "smoke" }, ok, skipped)).toBe(0);
    expect(e2e({ e2e_lane: "full" }, skipped, ok)).toBe(0);
    expect(e2e({ e2e_lane: "smoke" }, skipped, skipped)).toBe(1);
    expect(e2e({ e2e_lane: "full" }, ok, skipped)).toBe(1);
    expect(e2e({ e2e_lane: "smoke" }, { result: "failure" }, skipped)).toBe(1);
    expect(e2e({ e2e_lane: "smoke" }, ok, { result: "cancelled" })).toBe(1);
    expect(e2e({}, ok, skipped)).toBe(1);
    expect(e2e({ e2e_lane: "" }, skipped, ok)).toBe(1);
    expect(e2e({ e2e_lane: "smoke", full_pending: "true" }, ok, skipped)).toBe(1);
    expect(e2e({ e2e_lane: "smoke", full_pending: "false" }, ok, skipped)).toBe(0);
    const db = (outputs: Record<string, string>, shard: unknown) => gate({ changes: lane(outputs), "test-shard": shard, "test-db": skipped }).status;
    expect(db({ db_job: "false" }, ok)).toBe(0);
    expect(db({ db_job: "true" }, ok)).toBe(1);
    expect(db({}, ok)).toBe(1);
    expect(db({ db_job: "false" }, skipped)).toBe(1);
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

describe("e2e lane-size gate (merged report)", () => {
  const test = (projectName: string) => ({ projectName, status: "expected", results: [{}] });
  function report(counts: Record<string, number>) {
    const tests = Object.entries(counts).flatMap(([p, n]) => Array.from({ length: n }, () => test(p)));
    return { suites: [{ title: "a.spec.ts", specs: [{ title: "t", tests }], suites: [] }] };
  }
  function gate(r: unknown, args: string[] = []) {
    const dir = tmp();
    const file = path.join(dir, "results.json");
    fs.writeFileSync(file, JSON.stringify(r));
    return runChecker(process.execPath, [LANE, file, ...args]);
  }
  const full = { setup: 48, "desktop-chrome": 10, "pixel-7": 8, "iphone-15": 3, "pwa-ipados": 2 };

  it("passes when the PR-lane tests (setup excluded) reach the floor and every PR project has tests", () => {
    const r = gate(report(full), ["--min-total", "23"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("PASS tests=23 floor=23 desktop-chrome=10 pixel-7=8 iphone-15=3 pwa-ipados=2");
  });

  it("fails below the floor; setup tests do not count towards it", () => {
    const r = gate(report(full), ["--min-total", "24"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("PR-lane tests 23 < floor 24");
  });

  it("fails when a PR project is missing, and on the default floor for an emptied lane", () => {
    const r = gate(report({ ...full, "pwa-ipados": 0 }), ["--min-total", "1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("project pwa-ipados has no test");
    const empty = gate({ suites: [] });
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("PR-lane tests 0 < floor 1902");
  });

  it("smoke: fails when a required journey file has no test, whatever the count", () => {
    const suites = SMOKE_REQUIRED.map((file) => ({ file, specs: [{ title: "t", tests: ["desktop-chrome", "pixel-7", "iphone-15"].map(test) }], suites: [] }));
    expect(gate({ suites }, ["--smoke", "--min-total", "1"]).status).toBe(0);
    const r = gate({ suites: suites.filter((s) => !s.file.includes("clinic-isolation")) }, ["--smoke", "--min-total", "1"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("required file journeys/journey-09-clinic-isolation.spec.ts has no test");
    expect(gate({ suites }, ["--smoke"]).stderr).toContain("< floor 149");
  });

  it("fails when the merged report is missing", () => {
    const r = runChecker(process.execPath, [LANE, path.join(tmp(), "none.json")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot read");
  });
});

/**
 * Route-JS report (V2-06 06-07 steps 1-2; P2-02, PWA_STRATEGY §3.9; scripts/ci/route-js.mjs). Runs the script the way
 * the CI `build` job does, on the `.next`-shaped fixture in lint-fixtures/route-js/build (gzip -9 sizes listed in its
 * README): framework root counted once, per-route totals, budgets from a file, report-only exit 0, `--enforce` exit 1,
 * a missing or unreadable build input exit 2 naming the file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { measureRouteJs } from "../../scripts/ci/route-js.mjs";
import { routeJs as m0RouteJs } from "../../scripts/m0-baseline-report.mjs";
import { ROOT, runNodeChecker } from "./run-checker";

const FIXTURE = path.join(ROOT, "lint-fixtures/route-js/build");
const BUDGETS = path.join(ROOT, "lint-fixtures/route-js/budgets.json");
const GZ = {
  rootFramework: 2237,
  rootRuntime: 801,
  layout: 898,
  shared: 1135,
  today: 1020,
  login: 2835,
  consult: 1586,
};
const ROOT_BYTES = GZ.rootFramework + GZ.rootRuntime;

interface RouteRow {
  route: string;
  totalGzipBytes: number;
  routeSpecificGzipBytes: number;
  files: number;
  budgetKb: number;
  status: "ok" | "over";
}
interface Report {
  method: string;
  frameworkRoot: { files: string[]; gzipBytes: number };
  routes: RouteRow[];
}

const tmpDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function run(next: string, ...extra: string[]) {
  return runWith(BUDGETS, next, ...extra);
}

function runWith(budgets: string, next: string, ...extra: string[]) {
  const out = tmpDir("route-js-out-");
  const r = runNodeChecker("route-js.mjs", ["--next", next, "--budgets", budgets, "--out", out, ...extra]);
  const jsonFile = path.join(out, "route-js.json");
  const report = fs.existsSync(jsonFile) ? (JSON.parse(fs.readFileSync(jsonFile, "utf8")) as Report) : null;
  const md = fs.existsSync(path.join(out, "route-js.md")) ? fs.readFileSync(path.join(out, "route-js.md"), "utf8") : null;
  return { ...r, report, md };
}

/** A writable copy of the fixture build, for the broken-build cases. */
function fixtureCopy(): string {
  const dir = path.join(tmpDir("route-js-build-"), "build");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

describe("route-js report", () => {
  it("counts the framework root once and adds each route's entry files (gzip -9 of the fixture's chunks)", () => {
    const r = run(FIXTURE);
    expect(r.status).toBe(0);
    const report = r.report!;
    expect(report.frameworkRoot).toEqual({
      files: ["static/chunks/root-framework.js", "static/chunks/root-runtime.js"],
      gzipBytes: ROOT_BYTES,
    });
    const byRoute = Object.fromEntries(report.routes.map((row) => [row.route, row]));
    // /_not-found is excluded by the budgets file; route groups are dropped from the route name.
    expect(Object.keys(byRoute)).toEqual(["/", "/consultation/[id]", "/login"]);
    // root-runtime.js and layout.js are listed in several entries of `/`: each is counted once.
    expect(byRoute["/"]).toMatchObject({
      totalGzipBytes: ROOT_BYTES + GZ.layout + GZ.shared + GZ.today,
      routeSpecificGzipBytes: GZ.layout + GZ.shared + GZ.today,
      files: 5,
    });
    expect(byRoute["/login"]).toMatchObject({
      totalGzipBytes: ROOT_BYTES + GZ.layout + GZ.login,
      routeSpecificGzipBytes: GZ.layout + GZ.login,
      files: 4,
    });
    expect(byRoute["/consultation/[id]"]).toMatchObject({
      totalGzipBytes: ROOT_BYTES + GZ.layout + GZ.shared + GZ.consult,
      files: 5,
    });
  });

  it("marks a route over its budget as `over` and still exits 0 (report-only)", () => {
    const r = run(FIXTURE);
    expect(r.status).toBe(0);
    const statuses = Object.fromEntries(r.report!.routes.map((row) => [row.route, [row.budgetKb, row.status]]));
    expect(statuses).toEqual({
      "/": [6, "ok"], // 6091 B ≤ 6 kB
      "/login": [6, "over"], // 6771 B > 6 kB
      "/consultation/[id]": [7, "ok"], // per-route override
    });
    expect(r.stdout).toContain("route-js: 3 route(s), 1 over budget (report-only)");
    expect(r.md).toContain("not comparable 1:1 with the M0 webpack numbers");
    expect(r.md).toContain("| `/login` | 6.6 | 3.6 | 4 | 6 | over |");
  });

  it("--enforce exits 1 naming the route over budget", () => {
    const r = run(FIXTURE, "--enforce");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("route-js: OVER /login 6.6 kB > 6 kB");
  });

  it("--summary appends the markdown table to the given file (the CI job summary)", () => {
    const summary = path.join(tmpDir("route-js-summary-"), "summary.md");
    fs.writeFileSync(summary, "existing line\n");
    const r = run(FIXTURE, "--summary", summary);
    expect(r.status).toBe(0);
    const text = fs.readFileSync(summary, "utf8");
    expect(text.startsWith("existing line\n### Route JS")).toBe(true);
    expect(text).toContain("| `/` | 5.9 |");
  });

  it("a missing build-manifest.json exits 2 naming the file", () => {
    const build = fixtureCopy();
    fs.rmSync(path.join(build, "build-manifest.json"));
    const r = run(build);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`route-js: missing ${path.join(build, "build-manifest.json")}`);
    expect(r.report).toBeNull();
  });

  it("a chunk named by a manifest but absent from the build exits 2 instead of counting it as 0", () => {
    const build = fixtureCopy();
    fs.rmSync(path.join(build, "static/chunks/consult.js"));
    const r = run(build);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`route-js: missing ${path.join(build, "static/chunks/consult.js")}`);
  });

  it("evaluates a client-reference manifest without Node globals: a script that reaches for `process` exits 2", () => {
    const build = fixtureCopy();
    const file = path.join(build, "server/app/(auth)/login/page_client-reference-manifest.js");
    fs.writeFileSync(file, `process.exit(0);\n${fs.readFileSync(file, "utf8")}`);
    const r = run(build);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`route-js: cannot read ${file}: process is not defined`);
  });

  it("--enforce exits 0 when every route is within its budget, and the summary says the budgets are blocking", () => {
    const file = path.join(tmpDir("route-js-roomy-"), "budgets.json");
    const base = JSON.parse(fs.readFileSync(BUDGETS, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...base, routes: { "/login": 6.7, "/consultation/[id]": 7 } }));
    const r = runWith(file, FIXTURE, "--enforce");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("route-js: 3 route(s), 0 over budget (enforced)");
    expect(r.md).toContain("### Route JS (first load, gzip -9; budgets blocking)");
  });

  it("--propose writes each route's measured total + 2 %, rounded up to 0.1 kB, and leaves the budgets file alone", () => {
    const file = path.join(tmpDir("route-js-propose-"), "proposed.json");
    const before = fs.readFileSync(BUDGETS, "utf8");
    const r = run(FIXTURE, "--propose", file);
    expect(r.status).toBe(0);
    const proposal = JSON.parse(fs.readFileSync(file, "utf8")) as { margin: number; frameworkRootKb: number; routes: Record<string, number> };
    const up = (bytes: number) => Math.ceil((bytes / 1024) * 1.02 * 10 - 1e-9) / 10;
    expect(proposal).toEqual({
      margin: 0.02,
      frameworkRootKb: Number((ROOT_BYTES / 1024).toFixed(1)),
      routes: {
        "/": up(ROOT_BYTES + GZ.layout + GZ.shared + GZ.today), // 6091 B → 6.1
        "/consultation/[id]": up(ROOT_BYTES + GZ.layout + GZ.shared + GZ.consult),
        "/login": up(ROOT_BYTES + GZ.layout + GZ.login), // 6771 B → 6.8
      },
    });
    expect(proposal.routes["/"]).toBe(6.1);
    expect(proposal.routes["/login"]).toBe(6.8);
    expect(fs.readFileSync(BUDGETS, "utf8")).toBe(before);
  });

  it("the repository budgets (V2-15 D-5) are measured ceilings far above the fixture; unlisted routes get the 150 kB target; the consult keeps its ceiling", () => {
    const report = measureRouteJs(FIXTURE) as Report;
    const budgets = Object.fromEntries(report.routes.map((row) => [row.route, row.budgetKb]));
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/ci/route-js-budgets.json"), "utf8")) as {
      defaultKb: number;
      routes: Record<string, number>;
      ceilings: Record<string, number>;
    };
    expect(repo.defaultKb).toBe(150);
    expect(budgets).toEqual({ "/": repo.routes["/"], "/consultation/[id]": 480.5, "/login": repo.routes["/login"] });
    expect(repo.routes["/consultation/[id]"]).toBe(repo.ceilings["/consultation/[id]"]);
    // Every budget is at least the framework root (129.5 kB at 15-05): a budget below it could never pass.
    for (const [route, kb] of Object.entries(repo.routes)) expect(kb, route).toBeGreaterThan(129.5);
  });
});

/** The fixture budgets plus a `ceilings` map (kB). */
function budgetsWithCeilings(ceilings: Record<string, number>): string {
  const file = path.join(tmpDir("route-js-ceilings-"), "budgets.json");
  const base = JSON.parse(fs.readFileSync(BUDGETS, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify({ ...base, ceilings }));
  return file;
}

// /consultation/[id] in the fixture is 6657 B gz = 6.5 kB.
describe("route-js ceilings (V2-14 14-PLAN D-7: --enforce-ceilings)", () => {
  it("a route under its ceiling passes with --enforce-ceilings, while budgets stay report-only (/login over budget, exit 0)", () => {
    const r = runWith(budgetsWithCeilings({ "/consultation/[id]": 6.6 }), FIXTURE, "--enforce-ceilings");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("route-js: ceiling /consultation/[id] 6.5 kB gz (ceiling 6.6) ok");
    expect(r.stdout).toContain("route-js: 1 ceiling(s) held (enforced)");
    expect(r.stdout).toContain("1 over budget (report-only)");
    const row = r.report!.routes.find((x) => x.route === "/consultation/[id]") as RouteRow & { ceilingKb: number; ceilingStatus: string };
    expect([row.ceilingKb, row.ceilingStatus]).toEqual([6.6, "ok"]);
    expect(r.md).toContain("| `/consultation/[id]` | 6.5 | 6.6 | ok |");
  });

  it("a route over its ceiling exits 1 with --enforce-ceilings, naming route, size and ceiling", () => {
    const r = runWith(budgetsWithCeilings({ "/consultation/[id]": 6.4 }), FIXTURE, "--enforce-ceilings");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("route-js: CEILING /consultation/[id] 6.5 kB > 6.4 kB");
  });

  it("without --enforce-ceilings a route over its ceiling is reported and the run exits 0", () => {
    const r = runWith(budgetsWithCeilings({ "/consultation/[id]": 6.4 }), FIXTURE);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("route-js: ceiling /consultation/[id] 6.5 kB gz (ceiling 6.4) over");
    expect(r.stderr).not.toContain("CEILING");
  });

  it("a ceiling naming a route the build does not have exits 1 with --enforce-ceilings (a gate that matches nothing)", () => {
    const r = runWith(budgetsWithCeilings({ "/consultation/[visitId]": 480.5 }), FIXTURE, "--enforce-ceilings");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("route-js: CEILING /consultation/[visitId] is not a route of this build (broken gate)");
    expect(r.md).toContain("| `/consultation/[visitId]` | — | 480.5 | missing from the build |");
  });

  it("the repository ceiling is the consult route at 480.5 kB (471.1 kB measured + 2 %)", () => {
    const report = measureRouteJs(FIXTURE) as Report & { ceilings: Record<string, number> };
    expect(report.ceilings).toEqual({ "/consultation/[id]": 480.5 });
  });
});

describe("M0 baseline report: route JS on a Turbopack build", () => {
  it("returns available: true with every app route, read through the route-JS manifests", () => {
    const js = m0RouteJs(FIXTURE) as { available: boolean; routes: RouteRow[]; frameworkRoot: Report["frameworkRoot"] };
    expect(js.available).toBe(true);
    expect(js.frameworkRoot.gzipBytes).toBe(ROOT_BYTES);
    expect(js.routes.map((row) => [row.route, row.totalGzipBytes])).toEqual([
      ["/", ROOT_BYTES + GZ.layout + GZ.shared + GZ.today],
      ["/consultation/[id]", ROOT_BYTES + GZ.layout + GZ.shared + GZ.consult],
      ["/login", ROOT_BYTES + GZ.layout + GZ.login],
    ]);
  });

  it("returns available: false with the missing file when the build is absent", () => {
    const missing = path.join(tmpDir("route-js-none-"), "next");
    const js = m0RouteJs(missing) as { available: boolean; reason: string; routes: RouteRow[] };
    expect(js).toEqual({
      available: false,
      reason: expect.stringContaining(`missing ${path.join(missing, "build-manifest.json")}`),
      routes: [],
    });
  });
});

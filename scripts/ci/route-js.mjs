#!/usr/bin/env node
/**
 * First-load JS per app route from a Next 16 Turbopack build (V2-06 06-07; P2-02, PWA_STRATEGY §3.9; rulings R-5).
 *
 * Next 16 prints no Size / First Load JS column and Turbopack writes no `app-build-manifest.json`, so this reads the
 * manifests the build does write:
 *   - framework root = `rootMainFiles` of `<next>/build-manifest.json` (loaded on every app route);
 *   - per app route  = root ∪ every `entryJSFiles` list of the route's
 *     `<next>/server/app/<segments>/page_client-reference-manifest.js` (root layout, nested layouts, the page, the
 *     built-in error boundaries). That file is a script assigning `globalThis.__RSC_MANIFEST[...]`; it is evaluated in
 *     a `node:vm` sandbox with a fresh `__RSC_MANIFEST` object and no `require`, `process` or module scope.
 * Each distinct file is counted once; its size is gzip level 9 of the bytes under `<next>/`.
 *
 * Budgets come from `scripts/ci/route-js-budgets.json` (kB = 1024 bytes, gzip -9). Without `--enforce`: exit 0 whatever
 * the sizes. `--enforce` (blocking in CI since V2-15 15-05, D-5: the budgets are measured ceilings) exits 1 if any route
 * is `over`. Exit 2 if a manifest or a referenced chunk is missing, naming the file (a broken build never reports as small).
 * `--propose <file>` (the re-baseline, docs/runbooks/performance.md §1) writes each route's measured total + 2 %, rounded
 * up to 0.1 kB, for review; it never edits the budgets file.
 *
 * Ceilings (V2-14 14-PLAN D-7): the budgets file's `ceilings` map (route → kB) is a no-regression cap, separate from the
 * budget. `--enforce-ceilings` exits 1 when a route with a ceiling is over it, or when a ceiling names a route the build
 * does not have (a ceiling that matches nothing is a broken gate). Budgets stay report-only under this flag.
 *
 * Usage: node scripts/ci/route-js.mjs [--next <dir>] [--budgets <file>] [--out <dir>] [--summary <file>] [--enforce]
 *          [--enforce-ceilings] [--propose <file>]
 *   --out      writes <dir>/route-js.json and <dir>/route-js.md
 *   --summary  appends the markdown table to <file> (CI: "$GITHUB_STEP_SUMMARY")
 *
 * Plain Node, no dependency; reads only files under the build directory and the budgets file.
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_BUDGETS = path.join(ROOT, "scripts/ci/route-js-budgets.json");
export const METHOD =
  "Turbopack manifests (build-manifest.json rootMainFiles ∪ each page_client-reference-manifest.js entryJSFiles), " +
  "gzip -9 per distinct file, kB = 1024 bytes; not comparable 1:1 with the M0 webpack numbers " +
  "(app-build-manifest.json page + enclosing layouts)";

/** A manifest or chunk the build should have written is missing or unreadable (exit 2). */
export class BuildInputError extends Error {
  constructor(file, problem = "missing") {
    super(
      problem === "missing"
        ? `route-js: missing ${file} (run \`npm run build\` or \`npm run e2e:build\` first)`
        : `route-js: cannot read ${file}: ${problem}`,
    );
    this.file = file;
  }
}

/** `/(dashboard)/consultation/[id]/page` → `/consultation/[id]`; route groups and parallel slots dropped. */
export function routeOf(manifestKey) {
  const segments = manifestKey.split("/").filter(Boolean);
  if (segments.at(-1) === "page") segments.pop();
  const visible = segments.filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
  return `/${visible.join("/")}`;
}

function listClientManifests(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listClientManifests(abs));
    else if (entry.name === "page_client-reference-manifest.js") found.push(abs);
  }
  return found;
}

/** Evaluates one client-reference manifest script in an empty sandbox and returns its `__RSC_MANIFEST` entries. */
export function readClientManifest(file) {
  const sandbox = { __RSC_MANIFEST: {} };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  try {
    vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file, timeout: 1000 });
  } catch (err) {
    throw new BuildInputError(file, String(err?.message ?? err)); // vm errors come from another realm
  }
  return sandbox.__RSC_MANIFEST;
}

function loadBudgets(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return {
    defaultKb: raw.defaultKb,
    routes: raw.routes ?? {},
    exclude: new Set(raw.exclude ?? []),
    ceilings: raw.ceilings ?? {},
  };
}

/**
 * Measures every app route of the build at `nextDir`. Throws {@link BuildInputError} when `build-manifest.json`,
 * every client-reference manifest, or a referenced chunk is missing, or a manifest does not evaluate.
 */
export function measureRouteJs(nextDir, { budgetsFile = DEFAULT_BUDGETS } = {}) {
  const buildManifestFile = path.join(nextDir, "build-manifest.json");
  if (!fs.existsSync(buildManifestFile)) throw new BuildInputError(buildManifestFile);
  const rootFiles = JSON.parse(fs.readFileSync(buildManifestFile, "utf8")).rootMainFiles ?? [];

  const appDir = path.join(nextDir, "server/app");
  const manifests = listClientManifests(appDir);
  if (manifests.length === 0) throw new BuildInputError(path.join(appDir, "**/page_client-reference-manifest.js"));

  const gzipCache = new Map();
  const gz = (rel) => {
    if (!gzipCache.has(rel)) {
      const abs = path.join(nextDir, rel);
      if (!fs.existsSync(abs)) throw new BuildInputError(abs);
      gzipCache.set(rel, zlib.gzipSync(fs.readFileSync(abs), { level: 9 }).length);
    }
    return gzipCache.get(rel);
  };
  const sum = (files) => [...files].reduce((total, f) => total + gz(f), 0);

  const budgets = loadBudgets(budgetsFile);
  const rootSet = new Set(rootFiles.filter((f) => f.endsWith(".js")));
  const rootGzipBytes = sum(rootSet);

  const routes = [];
  for (const file of manifests) {
    for (const [key, manifest] of Object.entries(readClientManifest(file))) {
      const route = routeOf(key);
      if (budgets.exclude.has(route) || route.startsWith("/api/")) continue;
      const files = new Set(rootSet);
      for (const list of Object.values(manifest.entryJSFiles ?? {})) for (const f of list) if (f.endsWith(".js")) files.add(f);
      const totalGzipBytes = sum(files);
      const budgetKb = budgets.routes[route] ?? budgets.defaultKb;
      const ceilingKb = budgets.ceilings[route] ?? null;
      routes.push({
        route,
        entry: key,
        totalGzipBytes,
        routeSpecificGzipBytes: totalGzipBytes - rootGzipBytes,
        files: files.size,
        budgetKb,
        status: totalGzipBytes > budgetKb * 1024 ? "over" : "ok",
        ceilingKb,
        ceilingStatus: ceilingKb === null ? null : totalGzipBytes > ceilingKb * 1024 ? "over" : "ok",
      });
    }
  }
  routes.sort((a, b) => a.route.localeCompare(b.route));
  return {
    method: METHOD,
    budgetsFile: path.relative(ROOT, budgetsFile) || budgetsFile,
    frameworkRoot: { files: [...rootSet], gzipBytes: rootGzipBytes },
    routes,
    ceilings: budgets.ceilings,
  };
}

/**
 * The ceiling verdict of a report: each route over its ceiling, and each ceiling route absent from the build.
 * @returns {{ over: Array<{ route: string, totalGzipBytes: number, ceilingKb: number }>, missing: string[] }}
 */
export function checkCeilings(report) {
  const over = report.routes.filter((r) => r.ceilingStatus === "over");
  const present = new Set(report.routes.map((r) => r.route));
  const missing = Object.keys(report.ceilings ?? {}).filter((route) => !present.has(route));
  return { over, missing };
}

const kb = (bytes) => (bytes / 1024).toFixed(1);

/** The re-baseline margin: a measured ceiling is the route's total + this, rounded up to 0.1 kB. */
export const PROPOSE_MARGIN = 0.02;

/**
 * Proposed budgets from a report: each route's total + {@link PROPOSE_MARGIN}, rounded up to 0.1 kB (route → kB).
 * @returns {Record<string, number>}
 */
export function proposeBudgets(report) {
  return Object.fromEntries(
    report.routes.map((r) => [r.route, Math.ceil((r.totalGzipBytes / 1024) * (1 + PROPOSE_MARGIN) * 10 - 1e-9) / 10]),
  );
}

export function toMarkdown(report, { enforced = false } = {}) {
  const over = report.routes.filter((r) => r.status === "over").length;
  const lines = [
    `### Route JS (first load, gzip -9; budgets ${enforced ? "blocking" : "report-only"})`,
    "",
    `Method: ${report.method}. Budgets: \`${report.budgetsFile}\` (measured ceilings, blocking with \`--enforce\` since V2-15).`,
    "",
    `Framework root (\`rootMainFiles\`, every route): **${kb(report.frameworkRoot.gzipBytes)} kB** in ${report.frameworkRoot.files.length} file(s). Routes over budget: **${over}** of ${report.routes.length}.`,
    "",
    "| Route | Total (kB gz) | Route-specific (kB gz) | Files | Budget (kB) | Status |",
    "|---|---|---|---|---|---|",
    ...report.routes.map(
      (r) =>
        `| \`${r.route}\` | ${kb(r.totalGzipBytes)} | ${kb(r.routeSpecificGzipBytes)} | ${r.files} | ${r.budgetKb} | ${r.status} |`,
    ),
    ...(Object.keys(report.ceilings ?? {}).length > 0
      ? [
          "",
          "Ceilings (no-regression caps, blocking with `--enforce-ceilings`):",
          "",
          "| Route | Total (kB gz) | Ceiling (kB) | Status |",
          "|---|---|---|---|",
          ...Object.entries(report.ceilings).map(([route, ceilingKb]) => {
            const r = report.routes.find((row) => row.route === route);
            return r
              ? `| \`${route}\` | ${kb(r.totalGzipBytes)} | ${ceilingKb} | ${r.ceilingStatus} |`
              : `| \`${route}\` | — | ${ceilingKb} | missing from the build |`;
          }),
        ]
      : []),
    "",
  ];
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = {
    next: path.join(ROOT, ".next"),
    budgets: DEFAULT_BUDGETS,
    out: null,
    summary: null,
    enforce: false,
    enforceCeilings: false,
    propose: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--next") args.next = path.resolve(argv[++i]);
    else if (a === "--budgets") args.budgets = path.resolve(argv[++i]);
    else if (a === "--out") args.out = path.resolve(argv[++i]);
    else if (a === "--summary") args.summary = path.resolve(argv[++i]);
    else if (a === "--enforce") args.enforce = true;
    else if (a === "--enforce-ceilings") args.enforceCeilings = true;
    else if (a === "--propose") args.propose = path.resolve(argv[++i]);
    else throw new Error(`route-js: unknown argument ${a}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  let report;
  try {
    report = measureRouteJs(args.next, { budgetsFile: args.budgets });
  } catch (err) {
    if (err instanceof BuildInputError) {
      console.error(err.message);
      return 2;
    }
    throw err;
  }
  const md = toMarkdown(report, { enforced: args.enforce });
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    fs.writeFileSync(path.join(args.out, "route-js.json"), `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(path.join(args.out, "route-js.md"), md);
  }
  if (args.summary) fs.appendFileSync(args.summary, md);
  if (args.propose) {
    const proposal = { margin: PROPOSE_MARGIN, frameworkRootKb: Number(kb(report.frameworkRoot.gzipBytes)), routes: proposeBudgets(report) };
    fs.writeFileSync(args.propose, `${JSON.stringify(proposal, null, 2)}\n`);
    console.log(`route-js: proposed budgets (measured + ${PROPOSE_MARGIN * 100} %) written to ${args.propose}`);
  }

  const over = report.routes.filter((r) => r.status === "over");
  console.log(`route-js: framework root ${kb(report.frameworkRoot.gzipBytes)} kB gz (${report.frameworkRoot.files.length} files)`);
  for (const r of report.routes) {
    console.log(`route-js: ${r.route} ${kb(r.totalGzipBytes)} kB gz (route-specific ${kb(r.routeSpecificGzipBytes)}; budget ${r.budgetKb}) ${r.status}`);
  }
  console.log(`route-js: ${report.routes.length} route(s), ${over.length} over budget${args.enforce ? " (enforced)" : " (report-only)"}`);
  const ceilings = checkCeilings(report);
  for (const r of report.routes.filter((row) => row.ceilingKb !== null)) {
    console.log(`route-js: ceiling ${r.route} ${kb(r.totalGzipBytes)} kB gz (ceiling ${r.ceilingKb}) ${r.ceilingStatus}`);
  }
  let failed = false;
  if (args.enforceCeilings) {
    for (const r of ceilings.over) console.error(`route-js: CEILING ${r.route} ${kb(r.totalGzipBytes)} kB > ${r.ceilingKb} kB`);
    for (const route of ceilings.missing) console.error(`route-js: CEILING ${route} is not a route of this build (broken gate)`);
    if (ceilings.over.length > 0 || ceilings.missing.length > 0) failed = true;
    else console.log(`route-js: ${Object.keys(report.ceilings).length} ceiling(s) held (enforced)`);
  }
  if (args.enforce && over.length > 0) {
    for (const r of over) console.error(`route-js: OVER ${r.route} ${kb(r.totalGzipBytes)} kB > ${r.budgetKb} kB`);
    failed = true;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

#!/usr/bin/env node
/**
 * v1 orphan finder (V2-11 plan 11-06 step 3; FRONTEND_MIGRATION_PLAN M5 "delete v1 components").
 *
 * Builds the static import graph of the app's tracked source (app/, components/, features/, lib/, plus the root
 * entry files proxy.ts and instrumentation*.ts) with the TypeScript parser: `import`/`export ... from`, `import()`
 * (next/dynamic included) and `require()`. Specifiers resolve through the `@/` alias and relative paths with the
 * bundler rules (extension, `/index`). Roots are every file under app/ (routes, layouts, route handlers, metadata
 * files) and the root entry files. A file under components/ that no root reaches is an orphan; its importer counts
 * are printed (app-side importers and tests/ importers), so the list is reviewable before deletion.
 *
 * Usage: node scripts/ui/v1-orphans.mjs [--json <file>] [--check]
 *   --json   write { orphans: [{ file, appImporters, testImporters }] }
 *   --check  exit 1 when any orphan exists (the M5 guard: no unreachable component is left)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = /^(app|components|features|lib|types)\/.*\.(ts|tsx|js|jsx|mjs)$|^(proxy|instrumentation[\w.-]*)\.(ts|js)$/;
const TESTS = /^tests\/.*\.(ts|tsx|js|mjs)$/;
const EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".json"];

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter((f) => f && existsSync(join(REPO, f)));
const trackedSet = new Set(tracked);

function resolveSpec(from, spec) {
  let base;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith(".")) base = posix.normalize(posix.join(posix.dirname(from), spec));
  else return null;
  const candidates = [base, ...EXT.map((e) => base + e), ...EXT.map((e) => `${base}/index${e}`)];
  for (const c of candidates) if (trackedSet.has(c) && statSync(join(REPO, c)).isFile()) return c;
  return null;
}

function importsOf(file) {
  const text = readFileSync(join(REPO, file), "utf8");
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const specs = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const [a] = node.arguments;
      if ((isImport || isRequire) && a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) specs.push(a.text);
    } else if (ts.isImportTypeNode?.(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      specs.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs.map((s) => resolveSpec(file, s)).filter(Boolean);
}

const src = tracked.filter((f) => SRC.test(f));
const tests = tracked.filter((f) => TESTS.test(f));
const graph = new Map(src.map((f) => [f, importsOf(f)]));
const testGraph = new Map(tests.map((f) => [f, importsOf(f)]));

const roots = src.filter((f) => f.startsWith("app/") || !f.includes("/"));
const reached = new Set();
const stack = [...roots];
while (stack.length) {
  const f = stack.pop();
  if (reached.has(f)) continue;
  reached.add(f);
  for (const d of graph.get(f) ?? []) if (!reached.has(d)) stack.push(d);
}

const count = (g, target) => [...g].filter(([, deps]) => deps.includes(target)).length;
const orphans = src
  .filter((f) => f.startsWith("components/") && !reached.has(f))
  .map((file) => ({ file, appImporters: count(graph, file), testImporters: count(testGraph, file) }))
  .sort((a, b) => a.file.localeCompare(b.file));

const jsonIdx = process.argv.indexOf("--json");
if (jsonIdx !== -1) {
  const out = process.argv[jsonIdx + 1];
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ generatedBy: "scripts/ui/v1-orphans.mjs", roots: roots.length, reached: reached.size, orphans }, null, 2)}\n`);
}
for (const o of orphans) console.log(`orphan ${o.file} (app importers ${o.appImporters}, test importers ${o.testImporters})`);
console.log(`v1-orphans: ${orphans.length} orphan component file(s); ${roots.length} roots reach ${reached.size} of ${src.length} source files`);
if (process.argv.includes("--check") && orphans.length) process.exitCode = 1;

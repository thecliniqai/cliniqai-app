#!/usr/bin/env node
/**
 * Coverage summary and G2 coverage gate (V2-02 plan 02-05 report; V2-14 14-PLAN D-5 enforcement; P1-41; TEST_STRATEGY
 * §9.5 item 5).
 *
 * Reads Vitest's v8 `json-summary` output (`coverage/coverage-summary.json`) and prints a markdown report: overall
 * totals plus one row per domain module against the G2 floors (80% lines / 70% branches). The report is appended to
 * `$GITHUB_STEP_SUMMARY` when that variable is set, otherwise printed to stdout.
 *
 * Enforcement (V2-14): `--enforce` exits 1 when any domain module is under a floor, matched no file, or the summary is
 * missing or unreadable. CI runs it with `--enforce` in the `test` gate job on the MERGED report of the three Vitest
 * shards (vitest.merge.config.ts): a per-shard threshold would fail falsely, since each shard covers only part of a
 * module. Without `--enforce` the script is report-only and always exits 0 (local use). Never lower a floor.
 *
 * Summary keys are file paths as the coverage provider wrote them: absolute on the machine that ran the tests (a CI
 * runner's /home/runner/work/<repo>/<repo>/..., possibly not this checkout's cwd) or relative. A file belongs to a
 * domain when a domain directory occurs in its path at a segment boundary.
 *
 * Usage: node scripts/ci/coverage-summary.mjs [--enforce] [coverage/coverage-summary.json]
 */
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TARGET_LINES = 80;
export const TARGET_BRANCHES = 70;

// TEST_STRATEGY §9.5 domain modules (billing, scheduling, queue, prescriptions, permissions). Directory prefixes,
// relative to the repo root, POSIX separators.
export const DOMAINS = [
  { name: "billing", dirs: ["features/billing/"] },
  { name: "scheduling (appointments, waitlist)", dirs: ["features/appointments/", "features/waitlist/"] },
  { name: "queue", dirs: ["features/queue/"] },
  { name: "prescriptions", dirs: ["features/prescriptions/"] },
  { name: "permissions", dirs: ["lib/permissions/"] },
];

const METRICS = ["lines", "branches", "functions", "statements"];

/** True when `dir` (e.g. `features/billing/`) occurs in `file` at a path-segment boundary (leading or after a `/`). */
export function inDir(file, dir) {
  const posix = file.split("\\").join("/");
  return posix.startsWith(dir) || posix.includes(`/${dir}`);
}

const empty = () => Object.fromEntries(METRICS.map((m) => [m, { total: 0, covered: 0 }]));
const pct = ({ total, covered }) => (total === 0 ? null : (covered / total) * 100);
const fmt = (p) => (p === null ? "n/a" : `${p.toFixed(1)}%`);
const mark = (p, target) => (p === null ? "n/a" : p >= target ? "meets" : "below");

/**
 * Per-domain totals and the G2 verdict of a `json-summary` object.
 * @returns {{ domains: Array<{ name: string, dirs: string[], files: number, pct: Record<string, number|null>, failures: string[] }>, failures: string[] }}
 */
export function evaluateCoverage(summary) {
  const domains = DOMAINS.map((d) => ({ ...d, acc: empty(), files: 0 }));
  for (const [key, entry] of Object.entries(summary)) {
    if (key === "total") continue;
    for (const d of domains) {
      if (d.dirs.some((dir) => inDir(key, dir))) {
        for (const m of METRICS) {
          d.acc[m].total += entry?.[m]?.total ?? 0;
          d.acc[m].covered += entry?.[m]?.covered ?? 0;
        }
        d.files += 1;
      }
    }
  }
  const failures = [];
  const out = domains.map((d) => {
    const p = Object.fromEntries(METRICS.map((m) => [m, pct(d.acc[m])]));
    const own = [];
    if (d.files === 0) own.push(`coverage-gate: FAIL ${d.name} matched 0 files (${d.dirs.join(", ")})`);
    else {
      if (p.lines === null || p.lines < TARGET_LINES) own.push(`coverage-gate: FAIL ${d.name} lines ${fmt(p.lines)} < ${TARGET_LINES}%`);
      if (p.branches === null || p.branches < TARGET_BRANCHES) {
        own.push(`coverage-gate: FAIL ${d.name} branches ${fmt(p.branches)} < ${TARGET_BRANCHES}%`);
      }
    }
    failures.push(...own);
    return { name: d.name, dirs: d.dirs, files: d.files, pct: p, failures: own };
  });
  return { domains: out, failures };
}

export function toMarkdown(summary, result, enforce) {
  const total = summary.total ?? {};
  const lines = [
    enforce ? "## Coverage (G2 gate, enforced)" : "## Coverage (report only)",
    "",
    `Floors (G2): ${TARGET_LINES}% lines / ${TARGET_BRANCHES}% branches on each domain module. ` +
      (enforce ? "A domain under a floor, or matching no file, fails this job." : "Report only: this run never fails on coverage."),
    "",
    "| Scope | Files | Lines | Branches | Functions | Statements | G2 lines | G2 branches |",
    "|---|---:|---:|---:|---:|---:|---|---|",
    `| **All (app, features, lib, components)** | ${Object.keys(summary).filter((k) => k !== "total").length} | ${fmt(total.lines?.pct ?? null)} | ` +
      `${fmt(total.branches?.pct ?? null)} | ${fmt(total.functions?.pct ?? null)} | ${fmt(total.statements?.pct ?? null)} | — | — |`,
  ];
  for (const d of result.domains) {
    lines.push(
      `| ${d.name} (\`${d.dirs.join("`, `")}\`) | ${d.files} | ${fmt(d.pct.lines)} | ${fmt(d.pct.branches)} | ${fmt(d.pct.functions)} | ` +
        `${fmt(d.pct.statements)} | ${mark(d.pct.lines, TARGET_LINES)} | ${mark(d.pct.branches, TARGET_BRANCHES)} |`,
    );
  }
  lines.push(
    "",
    "`components/` is mostly exercised by the Playwright e2e lane, not Vitest, so its low figure pulls the overall total down.",
    "",
    "Full HTML report: the `coverage` artifact of this run.",
  );
  return lines.join("\n");
}

function main(argv) {
  const enforce = argv.includes("--enforce");
  const positional = argv.filter((a) => a !== "--enforce");
  const unknown = positional.filter((a) => a.startsWith("--"));
  if (unknown.length > 0) {
    console.error(`coverage-gate: unknown argument ${unknown[0]}`);
    return 2;
  }
  const file = path.resolve(positional[0] ?? "coverage/coverage-summary.json");
  const emit = (markdown) => {
    const out = process.env.GITHUB_STEP_SUMMARY;
    if (out) appendFileSync(out, markdown + "\n");
    else process.stdout.write(markdown + "\n");
  };

  let summary;
  try {
    summary = JSON.parse(readFileSync(file, "utf8"));
    if (summary === null || typeof summary !== "object" || Array.isArray(summary)) throw new Error("not a json-summary object");
  } catch (err) {
    const rel = path.relative(process.cwd(), file) || file;
    if (enforce) {
      console.error(`coverage-gate: FAIL ${rel} not readable (${err.code ?? err.message})`);
      emit("## Coverage (G2 gate, enforced)\n\nNo coverage summary was produced by this run: the gate fails.");
      return 1;
    }
    console.warn(`::warning title=coverage summary missing::${rel} not readable (${err.code ?? err.message})`);
    emit("## Coverage (report only)\n\nNo coverage summary was produced by this run.");
    return 0;
  }

  const result = evaluateCoverage(summary);
  emit(toMarkdown(summary, result, enforce));
  for (const d of result.domains) {
    console.log(`coverage-gate: ${d.name} files=${d.files} lines=${fmt(d.pct.lines)} branches=${fmt(d.pct.branches)}`);
  }
  for (const f of result.failures) console.error(f);
  if (result.failures.length === 0) {
    console.log(`coverage-gate: PASS (${result.domains.length} domain modules at or above ${TARGET_LINES}% lines / ${TARGET_BRANCHES}% branches)`);
    return 0;
  }
  console.log(`coverage-gate: FAIL (${result.failures.length} finding(s))${enforce ? "" : " (report only, exit 0)"}`);
  return enforce ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

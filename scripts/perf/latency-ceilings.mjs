#!/usr/bin/env node
/**
 * V2-09e 09E-01 (R-2): writes the blocking ceilings of the latency lane from a lane summary, so no number is typed by hand.
 *
 *   node scripts/perf/latency-ceilings.mjs <summary.json> [--write] [--allow-raise]
 *   node scripts/perf/latency-ceilings.mjs <summary.json> --only <row,row> [--reason "<why it rose>"] [--waited-only <row,row>] [--write]
 *
 * For every row of the summary (a `perf:latency` run at 300 ms): maxCalls = the largest call count of any of its samples, maxDepth = the
 * largest depth, `source` = the summary file and the row id they came from. Without --write it prints what it would change. A new ceiling
 * HIGHER than the one in the file is refused (a raise is a PO question: plan 09E, "Ceilings may be lowered within a plan; raising one is a PO
 * question"); --allow-raise is only for the first baseline of a row that had no ceiling.
 *
 * --only changes the named rows and keeps every other one. With it a ceiling may rise, but only with --reason, which is kept beside the numbers in
 * latency-ceilings.json; the PO approves each such row in the pull request.
 *
 * A summary that says what the person waited for (`waited`) also sets maxWaitedCalls and maxWaitedDepth of its rows, under the same rule. --waited-only names
 * rows whose work after the answer races with the screen's own reads (Finish visit), so their totals differ from run to run: only the waited ceilings are
 * set, the row's older totals stay, and a row that had none gets none.
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const args = process.argv.slice(2);
const valueOf = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = valueOf("--only")?.split(",");
const reason = valueOf("--reason");
const waitedOnly = valueOf("--waited-only")?.split(",") ?? [];
const summaryArg = args.find((a, i) => !a.startsWith("--") && !["--only", "--reason", "--waited-only"].includes(args[i - 1]));
if (!summaryArg) {
  console.error("usage: latency-ceilings.mjs <summary.json> [--write] [--allow-raise] [--only <row,row> [--reason <text>]]");
  process.exit(2);
}
if (args.includes("--reason") && (!only || !reason?.trim() || reason.startsWith("--"))) {
  console.error('latency-ceilings: --reason needs a text (and --only): why the ceiling rose, e.g. --reason "+1 call: ..."');
  process.exit(2);
}
if (args.includes("--only") && (!only?.[0] || only[0].startsWith("--"))) {
  console.error("latency-ceilings: --only needs row ids");
  process.exit(2);
}
const write = args.includes("--write");
const allowRaise = args.includes("--allow-raise");
const target = path.join(root, "tests/e2e/perf/latency-ceilings.json");
const summaryPath = path.resolve(summaryArg);
const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
if (!(summary.latencyMs > 0)) {
  console.error(`latency-ceilings: ${summaryArg} is a reference run (${summary.latencyMs} ms): ceilings come from a run with latency injected`);
  process.exit(1);
}
const source = path.relative(root, summaryPath).split(path.sep).join("/");
const current = JSON.parse(fs.readFileSync(target, "utf8"));
const next = only ? { ...current, rows: { ...current.rows } } : { baselineSource: source, latencyMs: summary.latencyMs, rows: {} };
const missing = (only ?? []).filter((id) => !summary.rows.some((r) => r.id === id));
if (missing.length || (only && summary.latencyMs !== current.latencyMs)) {
  console.error(`latency-ceilings: ${summaryArg} has no row ${missing.join(", ")} or another delay than the ceilings`);
  process.exit(1);
}
const problems = [];
for (const row of summary.rows) {
  if (only && !only.includes(row.id)) continue;
  const maxCalls = Math.max(...row.samples.map((s) => s.calls));
  const maxDepth = Math.max(...row.samples.map((s) => s.depth ?? 0));
  const waited = row.samples.map((s) => s.waited).filter(Boolean);
  const wait = waited.length === row.samples.length && waited.length > 0
    ? { maxWaitedCalls: Math.max(...waited.map((w) => w.calls)), maxWaitedDepth: Math.max(...waited.map((w) => w.depth)) }
    : {};
  const before = current.rows[row.id];
  const totals = waitedOnly.includes(row.id) ? {} : { maxCalls, maxDepth };
  const measured = { ...totals, ...wait };
  const higher = Object.keys(measured).filter((k) => before?.[k] !== undefined && measured[k] > before[k]);
  if (higher.length > 0 && (only ? !reason : !allowRaise)) {
    problems.push(`${row.id}: ${higher.map((k) => `${k} ${before[k]} -> ${measured[k]}`).join(", ")} (a raise)`);
    continue;
  }
  const kept = waitedOnly.includes(row.id) && before?.maxCalls !== undefined ? { maxCalls: before.maxCalls, maxDepth: before.maxDepth } : {};
  next.rows[row.id] = { ...kept, ...measured, source: `${source}#${row.id}`, ...(higher.length > 0 && reason ? { reason } : {}) };
}
if (problems.length) {
  console.error(`latency-ceilings: refused, a ceiling would rise:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
const sorted = only ? next.rows : Object.fromEntries(Object.entries(next.rows).sort(([a], [b]) => a.localeCompare(b)));
const out = `${JSON.stringify({ ...next, rows: sorted }, null, 2)}\n`;
if (write) {
  fs.writeFileSync(target, out);
  console.log(`latency-ceilings: wrote ${Object.keys(sorted).length} rows to ${path.relative(root, target)} from ${source}`);
} else {
  console.log(out);
}

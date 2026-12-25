#!/usr/bin/env node
/**
 * Playwright PR-lane size gate (CI speed-up R1, review 2026-12-11). Runs in the `e2e` gate job on the report merged from
 * the six shards. Playwright passes a shard that finds no test ("No tests found" is not an error with --shard), so an
 * emptied or mis-filtered lane would be green; this gate fails when
 *   - the report is missing or unreadable;
 *   - the number of PR-lane tests (every project except the `setup` dependency, which runs once per shard) is below the
 *     floor;
 *   - any PR-lane project (desktop-chrome, pixel-7, iphone-15, pwa-ipados) has no test.
 * Outcomes (failed, flaky) are not judged here: Playwright's exit code in each shard is the gate for those.
 *
 * FLOOR rule (as for the Vitest report gate, IR-F5): at least 95% of the measured lane.
 * FLOOR history (update in the same commit that legitimately removes tests, with the arithmetic):
 *   1902 — CI speed-up (2026-12-11): `npm run e2e:pr -- --list` at feature/v2 5fc35921 listed 2010 tests, 8 of them in
 *          the setup project, so 2002 PR-lane tests; 2002 × 0.95 = 1901.9 → 1902.
 *
 * Usage: node scripts/ci/assert-playwright-report.mjs <results.json> [--smoke | --nightly] [--min-total <n>]
 * Exit 0 = pass, 1 = gate failed, 2 = usage error.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FLOOR = 1902;
export const PR_PROJECTS = ["desktop-chrome", "pixel-7", "iphone-15", "pwa-ipados"];
/** Smoke lane (`npm run e2e:smoke`, tiered PR checks): its own floor and projects. */
export const SMOKE_FLOOR = 149; // 2026-12-25: `npm run e2e:smoke -- --list` = 157 tests besides setup; 157 x 0.95 = 149.2
export const SMOKE_PROJECTS = ["desktop-chrome", "pixel-7", "iphone-15"];
/** Files the smoke lane must always hold, whatever the floor allows. */
export const SMOKE_REQUIRED = [
  "auth/signout.spec.ts",
  "journeys/journey-01-password-login.spec.ts",
  "journeys/journey-03-register-patient.spec.ts",
  "journeys/journey-04-book-appointment.spec.ts",
  "journeys/journey-06-consult.spec.ts",
  "journeys/journey-07-billing.spec.ts",
  "journeys/journey-08-role-restrictions.spec.ts",
  "journeys/journey-09-clinic-isolation.spec.ts",
];
/** Nightly device lane (`npm run e2e:nightly`, merged from its six shards): its own floor and projects. */
export const NIGHTLY_FLOOR = 1211; // 2026-12-25: `npm run e2e:nightly -- --list` = 1274 tests besides setup; 1274 x 0.95 = 1210.3
export const NIGHTLY_PROJECTS = ["iphone-se-3", "galaxy-tab-s4", "galaxy-tab-s4-landscape", "android-tablet-800", "ipad-gen7", "ipad-gen7-landscape", "ipad-mini-744"];
const SETUP_PROJECT = "setup";

function* collectTests(suite) {
  for (const spec of suite.specs ?? []) yield* spec.tests ?? [];
  for (const child of suite.suites ?? []) yield* collectTests(child);
}

/** @returns {{ pass: boolean, total: number, perProject: Record<string, number>, problems: string[] }} */
export function checkReport(report, floor = FLOOR, projects = PR_PROJECTS, required = []) {
  const perProject = Object.fromEntries(projects.map((p) => [p, 0]));
  let total = 0;
  for (const suite of report?.suites ?? []) {
    for (const test of collectTests(suite)) {
      const project = test.projectName ?? "";
      if (project === SETUP_PROJECT) continue;
      total += 1;
      perProject[project] = (perProject[project] ?? 0) + 1;
    }
  }
  const problems = [];
  if (total < floor) problems.push(`PR-lane tests ${total} < floor ${floor}`);
  for (const p of projects) if (!perProject[p]) problems.push(`project ${p} has no test`);
  const ran = (report?.suites ?? []).filter((s) => !collectTests(s).next().done).map((s) => String(s.file ?? s.title ?? ""));
  for (const file of required) if (!ran.some((f) => f.endsWith(file))) problems.push(`required file ${file} has no test`);
  return { pass: problems.length === 0, total, perProject, problems };
}

function main() {
  const file = process.argv[2];
  if (!file || file.startsWith("--")) {
    console.error("usage: node scripts/ci/assert-playwright-report.mjs <results.json> [--smoke | --nightly] [--min-total <n>]");
    process.exit(2);
  }
  const mi = process.argv.indexOf("--min-total");
  const [laneFloor, laneProjects, laneRequired] = process.argv.includes("--smoke")
    ? [SMOKE_FLOOR, SMOKE_PROJECTS, SMOKE_REQUIRED]
    : process.argv.includes("--nightly")
      ? [NIGHTLY_FLOOR, NIGHTLY_PROJECTS, []]
      : [FLOOR, PR_PROJECTS, []];
  const floor = mi > -1 ? Number(process.argv[mi + 1]) : laneFloor;
  if (!Number.isInteger(floor) || floor < 0) {
    console.error("playwright-report-gate: --min-total must be a non-negative integer");
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`FAIL cannot read ${file}: ${error.message}`);
    process.exit(1);
  }
  const r = checkReport(report, floor, laneProjects, laneRequired);
  for (const p of r.problems) console.error(`FAIL ${p}`);
  const counts = Object.entries(r.perProject).map(([p, n]) => `${p}=${n}`).join(" ");
  console.log(`playwright-report-gate: ${r.pass ? "PASS" : "FAIL"} tests=${r.total} floor=${floor} ${counts}`);
  process.exit(r.pass ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();

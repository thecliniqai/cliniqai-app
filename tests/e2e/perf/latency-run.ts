/**
 * V2-09e 09E-01: the latency lane's engine. One row = one measure of the budget table (`latency-budgets.ts`): a warm-up, then N samples, each
 * counted between two Kong markers (calls, server and browser), timed inside the page, and given its round-trip depth from the call intervals
 * the injection recorded (`support/latency.ts`). Calls and depth block against the row's ceiling (`ceilingOf`); milliseconds are reported only.
 *
 * Calibration (always enforced, every sample, at any N above 0): every recorded interval lasted at least the injected delay (less a 2 ms timer
 * allowance), and the recorded count equals Kong's, for the server and for the browser. Realtime socket upgrades are Kong lines that are not
 * request-response calls and are not delayed (the injection is HTTP only): they are counted apart (`realtime`), not in `calls`.
 *
 * Background requests are held while a window measures (the 09D-01a method): the `/api/health` liveness probe that gates every live refresh, and,
 * once the device holds its session-context cookie, the shell's `/api/session-status` check (its own row, `bg.session-status`) and the reference
 * catalogue sync (`/api/reference/**`, 09E-09).
 */
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { expect } from "../fixtures";
import { ROOT } from "../support/app-env";
import { countKongCalls } from "../support/kong-calls";
import { accessTokenSecondsLeft } from "../support/reauth";
import { readRunData } from "../support/run-data";
import { callIntervals, depthOf, setSupabaseLatency, clearSupabaseLatency, resetLatencyRecords, timerEpoch, waitForQuiet } from "../support/latency";
import { budgetRow, ceilingOf, type BudgetRow, type CeilingSource } from "./latency-budgets";

export const LATENCY_MS = Number(process.env.PERF_LATENCY_MS ?? 300);
export const SAMPLES = Number(process.env.PERF_LATENCY_SAMPLES ?? 5);
const OUT_DIR = path.join(ROOT, "test-results/perf-latency");
/** The timer allowance of the calibration (a Node timer can fire a millisecond early). */
const TIMER_ALLOWANCE_MS = 2;
const CONTEXT_COOKIE = "clinic_ctx";

export interface Sample {
  /** Supabase calls of the window, server and browser (Realtime socket upgrades apart). */
  calls: number;
  server: number;
  browser: number;
  realtime: number;
  /**
   * Requests the server makes on a clock of its own, counted apart from the step and left out of `calls` and `depth`: the JWKS refresh of the
   * session verifier (the cached key set expires; it shows in a sample or not by the time). `METHOD path` → count.
   */
  background: Record<string, number>;
  /** Longest chain of calls that waited for one another; null on the reference run (no delay, no intervals). */
  depth: number | null;
  /**
   * What the person waited for: the calls that ended before the row's main mark was on screen, and their depth. The rest of `calls` is work the server
   * did after its answer (`after()`) or a read the answer caused. Null when nothing is delayed or the page holds no armed timer (a full load).
   */
  waited: { calls: number; depth: number } | null;
  recordedServer: number;
  recordedBrowser: number;
  recordedBackground: number;
  debugEdges?: string[];
  /** With PERF_LATENCY_DEBUG: every counted call as `from method path start-end` (ms from the step's start), the evidence for a depth that is over its ceiling. */
  chain?: string[];
  /** `METHOD path` → count, of the recorded server calls (a calibration failure names the paths that differ from Kong's). */
  recordedServerByPath: Record<string, number>;
  shortestMs: number | null;
  marks: Record<string, number | null>;
  /** RSC render requests the step caused (link prefetches excluded). */
  rsc: number;
  serverByPath: Record<string, number>;
  browserByPath: Record<string, number>;
}

export interface RowResult {
  id: string;
  kind: BudgetRow["kind"];
  budget: string;
  label: string;
  owner: string;
  /** The mark whose median is the row's time. */
  main: string;
  latencyMs: number;
  samples: Sample[];
  /** From the samples, never typed. */
  calls: { median: number; max: number };
  depth: { median: number; max: number } | null;
  /** From {@link Sample.waited}, over the samples; null when no sample has it. */
  waited: { calls: { median: number; max: number }; depth: { median: number; max: number } } | null;
  ms: { median: number | null; max: number | null };
  targetMs: number | null;
  verdict: "within target" | "over target" | "no target";
  ceiling: CeilingSource | null;
}

/** A server that has made no call for this long (twice the injected wait, and a margin) is done with a step. */
const QUIET_MS = Math.max(1_000, LATENCY_MS * 2 + 400);

/** Server requests that follow a timer, not the step (see {@link Sample.background}). */
const BACKGROUND_PATHS = ["/auth/v1/.well-known/jwks.json"];
const isBackgroundKey = (key: string) => BACKGROUND_PATHS.some((p) => key.endsWith(p));

const results: RowResult[] = [];
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// --- background requests ---------------------------------------------------------------------------------------------------------

export interface Holds {
  /** Refuse the shell's `/api/session-status` check while true. */
  status: boolean;
}

/**
 * Refuses the live-refresh probe for the whole test (unless `health` is false: the live row needs the refresh to run) and the status check
 * while `holds.status` is true.
 */
export async function holdBackground(page: Page, opts: { health?: boolean } = {}): Promise<Holds> {
  const holds: Holds = { status: false };
  if (opts.health !== false) await page.route("**/api/health", (route) => route.fulfill({ status: 503, body: "" }));
  await page.route("**/api/session-status", (route) => (holds.status ? route.fulfill({ status: 503, body: "" }) : route.fallback()));
  // V2-09e 09E-09 (R-5): the reference catalogue sync (after first paint, on resume) is the shell's own background work, not the step's: refused while a
  // window measures, like the status check (the device then answers from what it already holds, or the search route).
  await page.route("**/api/reference/**", (route) => (holds.status ? route.fulfill({ status: 503, body: "" }) : route.fallback()));
  // V2-09e 09E-12 (R-10): the Schedule's prefetch of the adjacent weeks (marked `x-clinicos-prefetch: 1`) starts once the visible week has settled; it is the
  // screen's read-ahead, not the step's cost: refused while a window measures (the week is then read when it is shown). The visible week's reads pass.
  await page.route("**/api/schedule/range**", (route) =>
    holds.status && route.request().headers()["x-clinicos-prefetch"] === "1" ? route.fulfill({ status: 503, body: "" }) : route.fallback(),
  );
  return holds;
}

/** Seconds the device's session-context cookie is still good for (0 when it has none). */
export async function contextSecondsLeft(context: BrowserContext): Promise<number> {
  const cookie = (await context.cookies()).find((c) => c.name === CONTEXT_COOKIE && c.value !== "");
  if (!cookie) return 0;
  try {
    const payload = JSON.parse(Buffer.from(cookie.value.split(".")[0], "base64url").toString("utf8")) as { exp?: number };
    return Math.max(0, (payload.exp ?? 0) - Date.now() / 1000);
  } catch {
    return 0;
  }
}

/**
 * Makes sure the device holds a session-context cookie with time left (the zero-call fast paths hold only with one; only the shell's status
 * check issues it). Starts over without the cookie when it is close to its end.
 */
export async function ensureSessionContext(page: Page, context: BrowserContext, minSeconds = 150): Promise<void> {
  await ensureAccessToken(page, context);
  if ((await contextSecondsLeft(context)) >= minSeconds) return;
  await context.clearCookies({ name: CONTEXT_COOKIE });
  await page.goto("/today");
  await page.waitForLoadState("networkidle");
  await expect
    .poll(() => contextSecondsLeft(context), {
      message: "the shell's /api/session-status never issued the session-context cookie",
      intervals: [250, 500, 1_000],
      timeout: 45_000,
    })
    .toBeGreaterThan(minSeconds);
}

/** @supabase/auth-js refreshes a session that has this long or less to live (EXPIRY_MARGIN_MS). */
const REFRESH_MARGIN_S = 90;
/** Longer than any sample takes from here to the end of its window. */
const SAMPLE_S = 45;

/**
 * The access token lives 15 minutes and the lane runs longer, so once in a while a refresh fell inside a window: its token calls, and the reads made
 * again after it, counted as the step's (nightly run 51769282642: full.R.patients, 11 calls against 4). A token that would reach the refresh margin
 * during the sample is refreshed here first, by a page load, as the app does it.
 */
async function ensureAccessToken(page: Page, context: BrowserContext): Promise<void> {
  const left = await accessTokenSecondsLeft(context);
  if (left > REFRESH_MARGIN_S + SAMPLE_S) return;
  if (left > REFRESH_MARGIN_S) await page.waitForTimeout((left - REFRESH_MARGIN_S + 1) * 1_000);
  await page.goto("/today");
  await expect
    .poll(() => accessTokenSecondsLeft(context), { message: "the access token was refreshed before the sample", timeout: 30_000 })
    .toBeGreaterThan(REFRESH_MARGIN_S + SAMPLE_S);
}

// --- one sample ------------------------------------------------------------------------------------------------------------------

/** Runs `body` between two Kong markers; returns its calls, its depth and the marks it returned. */
export async function measure(
  page: Page,
  holds: Holds,
  body: () => Promise<Record<string, number | null>>,
  idle: "network" | "quiet" = "network",
  main?: string,
): Promise<Sample> {
  let rsc = 0;
  const onRequest = (request: { headers(): Record<string, string> }) => {
    const headers = request.headers();
    if (headers["rsc"] === "1" && headers["next-router-prefetch"] !== "1") rsc += 1;
  };
  page.on("request", onRequest);
  holds.status = true;
  let from = 0;
  const timing: { endAt?: number } = {};
  let marks: Record<string, number | null> = {};
  let zero = 0;
  try {
    const kong = await countKongCalls(async () => {
      from = Date.now();
      marks = await body();
      zero = await timerEpoch(page).catch(() => 0);
      if (idle === "network") await page.waitForLoadState("networkidle");
      // The server's own tail (work queued with after(), a refresh the response caused) is part of the step.
      if (LATENCY_MS > 0) await waitForQuiet(QUIET_MS);
    }, 1_200, timing);
    // The window closed when the end marker went out: a call that completed after it belongs to the next window (Kong's count stops there too).
    const to = timing.endAt ?? Date.now();
    const realtimeOf = (byPath: Record<string, number>) =>
      Object.entries(byPath).reduce((n, [key, count]) => (key.includes("/realtime/v1/websocket") ? n + count : n), 0);
    const realtime = realtimeOf(kong.browserByPath);
    const everyInterval = LATENCY_MS > 0 ? callIntervals({ from, to }) : [];
    const intervals = everyInterval.filter((c) => !BACKGROUND_PATHS.includes(c.path));
    // The runner, the server and the browser share one machine's clock, and an injected call lasts far longer than the marks' rounding.
    const mainMs = main === undefined ? null : (marks[main] ?? null);
    const before = LATENCY_MS > 0 && mainMs !== null && zero >= from ? intervals.filter((c) => c.t1 <= zero + mainMs) : null;
    const background = Object.fromEntries(Object.entries(kong.serverByPath).filter(([key]) => isBackgroundKey(key)));
    const backgroundKong = Object.values(background).reduce((n, count) => n + count, 0);
    const serverByPath = Object.fromEntries(Object.entries(kong.serverByPath).filter(([key]) => !isBackgroundKey(key)));
    return {
      calls: kong.server - backgroundKong + kong.browser - realtime,
      server: kong.server - backgroundKong,
      browser: kong.browser - realtime,
      realtime,
      background,
      depth: LATENCY_MS > 0 ? depthOf(intervals) : null,
      waited: before ? { calls: before.length, depth: depthOf(before) } : null,
      recordedServer: intervals.filter((c) => c.from === "server").length,
      recordedBrowser: intervals.filter((c) => c.from === "browser").length,
      recordedBackground: everyInterval.length - intervals.length,
      chain: process.env.PERF_LATENCY_DEBUG ? [...intervals].sort((a, b) => a.t0 - b.t0).map((c) => `${c.from} ${c.method} ${c.path} ${c.t0 - from}-${c.t1 - from}`) : undefined,
      debugEdges: process.env.PERF_LATENCY_DEBUG ? callIntervals({ from: from - 5000, to: to + 5000 }).filter((c) => c.t1 < from + 200 || c.t1 > to - 200).map((c) => `${c.from} ${c.method} ${c.path} t1-from=${c.t1 - from} t1-to=${c.t1 - to}`) : undefined,
      recordedServerByPath: intervals
        .filter((c) => c.from === "server")
        .reduce<Record<string, number>>((acc, c) => {
          const key = `${c.method} ${c.path}`;
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
      shortestMs: everyInterval.length ? Math.min(...everyInterval.map((c) => c.t1 - c.t0)) : null,
      marks,
      rsc,
      serverByPath,
      browserByPath: Object.fromEntries(Object.entries(kong.browserByPath).filter(([key]) => !key.includes("/realtime/v1/websocket"))),
    };
  } finally {
    holds.status = false;
    page.off("request", onRequest);
  }
}

/** The calibration of one sample (empty = good). */
export function calibrationProblems(s: Sample): string[] {
  if (LATENCY_MS === 0) return [];
  const problems: string[] = [];
  if (s.recordedServer !== s.server) {
    const keys = new Set([...Object.keys(s.recordedServerByPath), ...Object.keys(s.serverByPath)]);
    const differ = [...keys].filter((k) => (s.recordedServerByPath[k] ?? 0) !== (s.serverByPath[k] ?? 0)).map((k) => `${k} recorded ${s.recordedServerByPath[k] ?? 0}, Kong ${s.serverByPath[k] ?? 0}`);
    problems.push(`recorded ${s.recordedServer} server calls, Kong counted ${s.server} (${differ.join("; ")})${s.debugEdges ? ` EDGES ${JSON.stringify(s.debugEdges)}` : ""}`);
  }
  const backgroundKong = Object.values(s.background).reduce((n, count) => n + count, 0);
  if (s.recordedBackground !== backgroundKong) problems.push(`recorded ${s.recordedBackground} background calls, Kong counted ${backgroundKong}`);
  if (s.recordedBrowser !== s.browser) problems.push(`recorded ${s.recordedBrowser} browser calls, Kong counted ${s.browser}`);
  if (s.shortestMs !== null && s.shortestMs < LATENCY_MS - TIMER_ALLOWANCE_MS) problems.push(`a call lasted ${s.shortestMs} ms, under the injected ${LATENCY_MS} ms`);
  return problems;
}

// --- one row ---------------------------------------------------------------------------------------------------------------------

export interface RowRun<S> {
  id: string;
  /** The mark whose median is the row's time (`data`, `option`, `confirmed`, `visible`). */
  main: string;
  page: Page;
  context: BrowserContext;
  holds: Holds;
  /** Not measured: put the page where the step starts (and seed the sample's own data). */
  prepare: () => Promise<S>;
  /** Measured: the click or the key, and the waits that end the measure; returns the marks (ms inside the page). */
  act: (state: S) => Promise<Record<string, number | null>>;
  /** Samples after the warm-up (default {@link SAMPLES}). */
  samples?: number;
  /** A per-sample step before `prepare`, e.g. a signed-in role change. */
  sessionContext?: boolean;
  /**
   * What "the page is idle" means. "network" (default): Playwright's network idle. "quiet": no Supabase call finished for a while (a live screen keeps a
   * channel and a liveness probe going, so the network is never idle for as long as Playwright wants).
   */
  idle?: "network" | "quiet";
}

/**
 * A live screen (Today, Schedule: the ones with the live badge) is settled once its badge says Live: the channel joined and its join check
 * (`GET /api/live/state`, one `clinic_live_state` call) answered. The join runs on the WebSocket, which `networkidle` does not wait for: in CI run
 * 51545361101 one sample's join came 4.7 s after the load, after the click, and its check counted in the next screen's window (`in-app.R.schedule-day`:
 * 2 calls against a ceiling of 1). A page without the badge has no join check to wait for.
 */
async function liveSettled(page: Page): Promise<void> {
  const badge = page.locator("[data-live-status]");
  if ((await badge.count()) === 0) return;
  await expect(badge.first(), "the live screen's join check answered before the window opens").toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
}

/** Warm-up, then N measured samples; records the row for the report and enforces calibration and the ceilings. */
export async function runRow<S>(run: RowRun<S>): Promise<RowResult> {
  const row = budgetRow(run.id);
  const count = run.samples ?? SAMPLES;
  await setSupabaseLatency(run.context, LATENCY_MS);
  const samples: Sample[] = [];
  for (let i = -1; i < count; i++) {
    if (run.sessionContext !== false) await ensureSessionContext(run.page, run.context);
    const state = await run.prepare();
    // Nothing from the preparation may still be on its way: Kong logs a call when it completes, so one still running at the start marker would count in the window.
    if (run.idle !== "quiet") await run.page.waitForLoadState("networkidle");
    await liveSettled(run.page);
    // waitForQuiet sees a call only when it has ended: one that the preparation has just started (the page's RUM beacon as it is left for about:blank,
    // `ops_ingest_rum` in nightly run 51769282642) must end first, or it counts in the window.
    await run.page.waitForTimeout(LATENCY_MS + 250);
    if (LATENCY_MS > 0) await waitForQuiet(QUIET_MS);
    const sample = await measure(run.page, run.holds, () => run.act(state), run.idle, run.main);
    if (i < 0) continue; // the warm-up: first-hit costs (JWKS, a cold route) are not a per-step cost
    const problems = calibrationProblems(sample);
    expect(problems, `${run.id} sample ${i + 1}: the latency calibration failed`).toEqual([]);
    samples.push(sample);
  }
  const result = summarise(row, run.main, samples);
  results.push(result);
  enforce(result);
  return result;
}

function summarise(row: BudgetRow, main: string, samples: Sample[]): RowResult {
  const times = samples.map((s) => s.marks[main]).filter((m): m is number => typeof m === "number");
  const medianMs = times.length ? median(times) : null;
  const waited = samples.map((s) => s.waited).filter((w): w is { calls: number; depth: number } => w !== null);
  const over = (xs: number[]) => ({ median: median(xs), max: Math.max(...xs) });
  const ceil = ceilingOf(row.id);
  return {
    id: row.id,
    kind: row.kind,
    budget: row.budget,
    label: row.label,
    owner: row.owner,
    main,
    latencyMs: LATENCY_MS,
    samples,
    calls: { median: median(samples.map((s) => s.calls)), max: Math.max(...samples.map((s) => s.calls)) },
    depth: LATENCY_MS > 0 ? { median: median(samples.map((s) => s.depth ?? 0)), max: Math.max(...samples.map((s) => s.depth ?? 0)) } : null,
    waited: waited.length ? { calls: over(waited.map((w) => w.calls)), depth: over(waited.map((w) => w.depth)) } : null,
    ms: { median: medianMs, max: times.length ? Math.max(...times) : null },
    targetMs: row.targetMs ?? null,
    verdict: row.targetMs === undefined || medianMs === null ? "no target" : medianMs <= row.targetMs ? "within target" : "over target",
    ceiling: ceil,
  };
}

/** Calls and depth block (R-4); only at an injected delay above 0 (the reference run reports calls only). */
function enforce(result: RowResult): void {
  // 09E-08 (R-11, B-7): a save causes no RSC page request (blocking, any delay): `maxRsc` of the row, 0 by default.
  const row = budgetRow(result.id);
  if (row.kind === "save" || row.kind === "open") {
    result.samples.forEach((s, i) => expect(s.rsc, `${result.id} sample ${i + 1}: RSC page requests the save caused (max ${row.maxRsc ?? 0})`).toBeLessThanOrEqual(row.maxRsc ?? 0));
  }
  if (!result.ceiling || LATENCY_MS === 0) return;
  const { maxCalls, maxDepth, maxWaitedCalls, maxWaitedDepth, source } = result.ceiling;
  result.samples.forEach((s, i) => {
    const where = `${result.id} sample ${i + 1} (ceiling from ${source})`;
    if (maxCalls !== undefined) expect(s.calls, `${where}: Supabase calls ${JSON.stringify({ server: s.serverByPath, browser: s.browserByPath })}`).toBeLessThanOrEqual(maxCalls);
    if (maxDepth !== undefined) expect(s.depth ?? 0, `${where}: round-trip depth${s.chain ? ` CHAIN ${JSON.stringify(s.chain)}` : ""}`).toBeLessThanOrEqual(maxDepth);
    if (maxWaitedCalls !== undefined) expect(s.waited?.calls ?? Infinity, `${where}: calls that ended before "${result.main}" was on screen`).toBeLessThanOrEqual(maxWaitedCalls);
    if (maxWaitedDepth !== undefined) expect(s.waited?.depth ?? Infinity, `${where}: depth of the calls that ended before "${result.main}" was on screen`).toBeLessThanOrEqual(maxWaitedDepth);
  });
}

// --- the report ------------------------------------------------------------------------------------------------------------------

export function resetLane(): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  resetLatencyRecords();
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "n/a" : String(Math.round(n)));
const byPathText = (byPath: Record<string, number>) =>
  Object.entries(byPath)
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${key} x${n}`)
    .join("; ");

/** `summary.json` and `summary.md` of the lane (what ran in this process), and the step summary table on stdout. */
export function writeReport(): void {
  if (!results.length) return;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  // PERF_LATENCY_MERGE=<summary.json of an earlier run at the same delay and samples>: this run's rows replace theirs by id, so one row that had to
  // be measured again (after its cause was fixed) joins the others without typing or re-running them. Anything else is refused.
  let merged: RowResult[] = [...results];
  const mergeFrom = process.env.PERF_LATENCY_MERGE;
  if (mergeFrom) {
    const prior = JSON.parse(fs.readFileSync(mergeFrom, "utf8")) as { latencyMs: number; samples: number; rows: RowResult[] };
    if (prior.latencyMs !== LATENCY_MS || prior.samples !== SAMPLES) {
      throw new Error(`PERF_LATENCY_MERGE: ${mergeFrom} was taken at ${prior.latencyMs} ms with ${prior.samples} samples, not ${LATENCY_MS} ms with ${SAMPLES}`);
    }
    const mine = new Set(results.map((r) => r.id));
    merged = [...prior.rows.filter((r) => !mine.has(r.id)), ...results];
  }
  // A failed row ends the worker, and the next one starts with no results: the rows this run has already reported stay in the report, so a red lane
  // still shows every row it measured.
  const file = path.join(OUT_DIR, "summary.json");
  const runTag = readRunData().runTag;
  if (fs.existsSync(file)) {
    const prior = JSON.parse(fs.readFileSync(file, "utf8")) as { runTag?: string; rows: RowResult[] };
    const mine = new Set(merged.map((r) => r.id));
    if (prior.runTag === runTag) merged = [...prior.rows.filter((r) => !mine.has(r.id)), ...merged];
  }
  const ordered = merged.sort((a, b) => a.id.localeCompare(b.id));
  const header = [
    `| Row | Budget | Calls (median / max) | Depth (median / max) | Waited: calls / depth (max) | ms (median / max) | Target ms | Verdict | Skeleton ms | RSC | Owner | Server calls by path (last sample) |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const lines = ordered.map((r) => {
    const last = r.samples[r.samples.length - 1];
    return [
      `| ${r.id}`,
      r.budget,
      `${r.calls.median} / ${r.calls.max}`,
      r.depth ? `${r.depth.median} / ${r.depth.max}` : "n/a",
      r.waited ? `${r.waited.calls.max} / ${r.waited.depth.max}` : "n/a",
      `${fmt(r.ms.median)} / ${fmt(r.ms.max)}`,
      fmt(r.targetMs),
      r.verdict,
      fmt(median(r.samples.map((s) => s.marks.skeleton).filter((m): m is number => typeof m === "number")) ?? null),
      String(median(r.samples.map((s) => s.rsc))),
      r.owner,
      `${byPathText(last.serverByPath)}${Object.keys(last.browserByPath).length ? ` | browser: ${byPathText(last.browserByPath)}` : ""} |`,
    ].join(" | ");
  });
  const md = [
    `Latency lane: ${LATENCY_MS} ms added to every Supabase call, ${SAMPLES} samples after one warm-up (desktop-chrome).`,
    "Calls and depth block on a rise over the row's ceiling; milliseconds are medians, reported only. The Realtime socket is not delayed (HTTP only).",
    "",
    ...header,
    ...lines,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "summary.md"), md);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ runTag, latencyMs: LATENCY_MS, samples: SAMPLES, note: "Realtime socket upgrades are not delayed and are counted apart (realtime), not in calls", rows: ordered }, null, 2)}\n`,
  );
  console.log(`\n${md}`);
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary) fs.appendFileSync(stepSummary, `\n### Latency budgets (${LATENCY_MS} ms)\n\n${md}\n`);
}

export function endLane(): void {
  clearSupabaseLatency();
}

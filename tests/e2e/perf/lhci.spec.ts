/**
 * Lighthouse CI (V2-06 06-07 step 5; PWA-09, PWA_STRATEGY §3.9; ruling R-6; threats T-06-12, T-06-13; V2-15 15-05 D-5).
 * Project `perf-lhci` only (`npm run perf:lhci`; nightly job `lhci`), never the PR lane.
 *
 * Runs inside the e2e run, so the guarded server on 127.0.0.1:3100, the run's seeded tenant and the signed-in storage
 * states exist and are torn down as usual. Four routes: Login (signed out), Today `/` and Patients `/patients` (owner),
 * Consult `/consultation/<run visit>` (doctor, as in the M0 baseline). For each group the config is built by
 * scripts/perf/lhci-config.mjs, written under this test's output directory and deleted afterwards; `lhci collect`,
 * `assert` and `upload` run with an explicit minimal environment. Chrome resolves only loopback names, so Turnstile
 * on /login loads nothing (its score is recorded with that note). A signed-in group runs in a Chrome the spec starts with the
 * role's session in its cookie jar (`sessionChrome`; Lighthouse attaches on its loopback DevTools port), so the page's
 * workers and service worker are signed in as a real browser is; the signed-out group uses LHCI's own Chrome.
 *
 * Three runs per URL (D-5); every assertion is on the median. Login and Patients carry the §3.9 targets at `warn`
 * (report-only). Today and the consult are BLOCKING (V2-15 D-5): their measured budgets (`assert.blocking` in
 * lighthouserc.base.json) are at `error`, and the test fails when the median of either is over a budget, after the
 * reports, the scrub and the summary are written. It also fails on a tool error or a broken measurement (missing report, a
 * Lighthouse runtime error, a signed-in route that landed elsewhere, a request that left the machine, a session value in a
 * report).
 *
 * `LHCI_BASELINE=1` (local re-baseline only; refused when `CI` is set): every route report-only, the placeholders are not
 * read, and `proposed-budgets.json` holds the budgets the medians give (`proposeBudgets`), for review and for
 * lighthouserc.base.json. Every run writes `proposed-budgets.json`, so a re-baseline starts from tool output.
 * Output: test-results/lhci/ (scrubbed reports, manifest.json, assertion-results.json, summary.json, summary.md,
 * proposed-budgets.json).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { chromium } from "@playwright/test";
import { expect, test } from "../fixtures";
import { E2E_BASE_URL, ROOT } from "../support/app-env";
import { readRunData, storageStatePath, type E2eRole } from "../support/run-data";
import {
  BASE_CONFIG_REL,
  BLOCKING_AUDITS,
  HOST_RESOLVER_RULES,
  blockingRoutes,
  buildLhciConfig,
  proposeBudgets,
  cookieHeaderFor,
  readBaseConfig,
  scrubReportDir,
  secretsOf,
  lhciFailureMessage,
  redactToolOutput,
} from "../../../scripts/perf/lhci-config.mjs";

const { isLoopbackHost } = createRequire(__filename)("../../setup/loopback.cjs") as {
  isLoopbackHost: (host: unknown) => boolean;
};

const OUT_DIR = path.join(ROOT, "test-results/lhci");
const LHCI_CLI = path.join(ROOT, "node_modules/@lhci/cli/src/cli.js");
/** The blocking routes, by route pattern (the summary's names). */
const BLOCKING_ROUTE_OF: Record<string, string> = { "/today": "today", "/consultation/[id]": "consult" };

interface Group {
  name: string;
  role: E2eRole | null;
  paths: string[];
}

interface Lhr {
  requestedUrl: string;
  finalDisplayedUrl: string;
  lighthouseVersion: string;
  runtimeError?: { code: string; message: string };
  runWarnings: string[];
  categories: Record<string, { score: number | null }>;
  audits: Record<string, { numericValue?: number; details?: { items?: Array<Record<string, unknown>> } }>;
}

/** Only what Lighthouse and Chrome need; no Supabase keys, run password, proxies or tokens reach the tools. */
function minimalEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "en_US.UTF-8" };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  if (process.env.CI) env.CI = process.env.CI;
  return env as NodeJS.ProcessEnv;
}

/**
 * Runs `lhci`; its output (returned or thrown) never carries a secret (06-09a C L-3). `allowStatus` lists the extra exit
 * statuses the caller handles itself (`assert` exits 1 when a blocking budget fails, after writing its results).
 */
function lhci(args: string[], cwd: string, secrets: readonly string[], allowStatus: number[] = []): { output: string; status: number | null } {
  const r = spawnSync(process.execPath, [LHCI_CLI, ...args], {
    cwd,
    env: minimalEnv(),
    encoding: "utf8",
    timeout: 15 * 60_000, // a group of two URLs is six Lighthouse runs (D-5)
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.error || (r.status !== 0 && !allowStatus.includes(r.status ?? -1))) {
    throw new Error(lhciFailureMessage(args[0], r.status, output, [...secrets], r.error?.message ?? null));
  }
  return { output: redactToolOutput(output, [...secrets]), status: r.status };
}

/** `lhci` without blocking the event loop (a collect runs while the spec's own Chrome is up). Same output rules as {@link lhci}. */
async function lhciAsync(args: string[], cwd: string, secrets: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LHCI_CLI, ...args], { cwd, env: minimalEnv() });
    let output = "";
    child.stdout.on("data", (d) => (output += String(d)));
    child.stderr.on("data", (d) => (output += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15 * 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(lhciFailureMessage(args[0], null, output, [...secrets], err.message)));
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status === 0) resolve(redactToolOutput(output, [...secrets]));
      else reject(new Error(lhciFailureMessage(args[0], status, output, [...secrets], null)));
    });
  });
}

/** The median of the finite values (NaN when there are none). */
function median(values: number[]): number {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length === 0) return Number.NaN;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** One run's value for each blocking audit (the same values LHCI asserts on). */
function auditValues(lhr: Lhr): Record<string, number> {
  const summary = (lhr.audits["resource-summary"]?.details?.items ?? []) as Array<{ resourceType?: string; transferSize?: number; requestCount?: number }>;
  const of = (type: string) => summary.find((i) => i.resourceType === type);
  return {
    "largest-contentful-paint": lhr.audits["largest-contentful-paint"]?.numericValue ?? Number.NaN,
    "total-blocking-time": lhr.audits["total-blocking-time"]?.numericValue ?? Number.NaN,
    "cumulative-layout-shift": lhr.audits["cumulative-layout-shift"]?.numericValue ?? Number.NaN,
    "resource-summary:script:size": of("script")?.transferSize ?? Number.NaN,
    "resource-summary:font:count": of("font")?.requestCount ?? 0,
  };
}

interface StateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

function roleCookies(role: E2eRole): StateCookie[] {
  const state = JSON.parse(fs.readFileSync(storageStatePath(role), "utf8")) as { cookies: StateCookie[] };
  const host = new URL(E2E_BASE_URL).hostname;
  const cookies = state.cookies.filter((c) => c.domain.replace(/^\./, "") === host);
  if (cookies.length === 0) throw new Error(`no cookies for ${E2E_BASE_URL} in the ${role} storage state`);
  return cookies;
}

/** A free loopback TCP port for Chrome's DevTools endpoint. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * V2-15 phase 2: a signed-in group's Chrome, with the role's session in the browser's own cookie jar. With only a Cookie
 * header (`extraHeaders`, page requests only) the app's workers fetched without the session, got 401 and the shell signed
 * the page out mid-run (baseline run 3: /patients and the consult ended on /login). Same binary and the same loopback-only
 * resolver lockdown as LHCI's own launch; DevTools on a loopback port; its profile lives in the work dir and is deleted.
 */
async function sessionChrome(chromePath: string, profileDir: string, role: E2eRole, noSandbox: boolean): Promise<{ port: number; stop: () => void }> {
  const port = await freePort();
  const args = [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profileDir}`,
    `--host-resolver-rules=${HOST_RESOLVER_RULES}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    ...(noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child: ChildProcess = spawn(chromePath, args, { stdio: "ignore", env: minimalEnv() });
  const stop = () => {
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  try {
    let wsUrl = "";
    for (let i = 0; i < 100 && !wsUrl; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`); // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- Chrome's loopback DevTools endpoint
        wsUrl = ((await res.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!wsUrl) throw new Error("the session Chrome did not open its DevTools port");
    const cookies = roleCookies(role).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain.replace(/^\./, ""),
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    }));
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error("Storage.setCookies timed out")), 10_000);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.setCookies", params: { cookies } }));
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as { id?: number; error?: { message: string } };
        if (msg.id !== 1) return;
        clearTimeout(timer);
        ws.close();
        if (msg.error) reject(new Error(`Storage.setCookies failed: ${msg.error.message}`));
        else resolve();
      };
      ws.onerror = () => reject(new Error("DevTools websocket error"));
    });
    return { port, stop };
  } catch (err) {
    stop();
    throw err;
  }
}

function roleCookieHeader(role: E2eRole): string {
  const state = JSON.parse(fs.readFileSync(storageStatePath(role), "utf8")) as {
    cookies: Array<{ name: string; value: string; domain: string }>;
  };
  const header = cookieHeaderFor(state.cookies, E2E_BASE_URL);
  if (!header) throw new Error(`no cookies for ${E2E_BASE_URL} in the ${role} storage state`);
  return header;
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const abs = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(abs) : [abs];
  });
}

test("Lighthouse CI on Login, Today, Patients and Consult (Today and Consult blocking)", async ({}, testInfo) => {
  test.setTimeout(45 * 60_000);
  const baseline = process.env.LHCI_BASELINE === "1";
  // The re-baseline is a local, reviewed step: CI always runs the blocking budgets.
  expect(baseline && !!process.env.CI, "LHCI_BASELINE is refused in CI").toBe(false);
  const run = readRunData();
  const groups: Group[] = [
    { name: "signed-out", role: null, paths: ["/login"] },
    { name: "owner", role: "owner", paths: ["/today", "/patients"] },
    { name: "doctor", role: "doctor", paths: [`/consultation/${run.tenantA.visitId}`] },
  ];
  const expectedPaths = groups.flatMap((g) => g.paths);
  const chromePath = chromium.executablePath();
  const base = readBaseConfig(path.join(ROOT, BASE_CONFIG_REL));
  // Blocking budgets as configured (empty in baseline mode); a placeholder throws here, before any run.
  const budgets = baseline ? [] : blockingRoutes(base);
  const workDir = testInfo.outputPath("lhci-work");
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const secrets: string[] = [];
  let configFile = "";
  try {
    // GitHub's ubuntu-24.04 runners (and the dev VM, Ubuntu 23.10+ AppArmor) restrict the user namespaces Chrome's sandbox
    // needs; LHCI_NO_SANDBOX=1 is the local equivalent of CI. Chrome only ever loads the loopback e2e server here.
    const noSandbox = !!process.env.CI || process.env.LHCI_NO_SANDBOX === "1";
    for (const [i, group] of groups.entries()) {
      // The session values are still secrets of the scrub (a page could echo one into a report).
      if (group.role) secrets.push(...secretsOf(roleCookieHeader(group.role)));
      const chrome = group.role ? await sessionChrome(chromePath, path.join(workDir, `chrome-${group.name}`), group.role, noSandbox) : null;
      try {
        const config = buildLhciConfig({
          urls: group.paths.map((p) => `${E2E_BASE_URL}${p}`),
          chromePath,
          outputDir: OUT_DIR,
          base,
          noSandbox,
          baseline,
          ...(chrome ? { port: chrome.port } : {}),
        });
        configFile = path.join(workDir, `lighthouserc.${group.name}.json`);
        fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
        // The first collect clears .lighthouseci/; the next ones add to it.
        await lhciAsync(["collect", `--config=${configFile}`, ...(i > 0 ? ["--additive"] : [])], workDir, secrets);
      } finally {
        chrome?.stop();
      }
    }
    // Exit 1 is a failed `error` assertion (a blocking budget) only when assert wrote its results; checked below, after
    // the reports and the summary exist. Any other non-zero exit is a tool error.
    const asserted = lhci(["assert", `--config=${configFile}`], workDir, secrets, [1]);
    if (asserted.status === 1 && !fs.existsSync(path.join(workDir, ".lighthouseci/assertion-results.json"))) {
      throw new Error(`lhci assert exited 1 without assertion results:\n${asserted.output}`);
    }
    const assertOutput = asserted.output;
    lhci(["upload", `--config=${configFile}`], workDir, secrets);
    fs.copyFileSync(path.join(workDir, ".lighthouseci/assertion-results.json"), path.join(OUT_DIR, "assertion-results.json"));
    await testInfo.attach("lhci-assert.txt", { body: assertOutput, contentType: "text/plain" });
  } finally {
    // The Chrome profiles (cookie jars) and .lighthouseci/ (unscrubbed results) hold session values.
    fs.rmSync(workDir, { recursive: true, force: true });
    if (fs.existsSync(OUT_DIR)) scrubReportDir(OUT_DIR, secrets);
  }

  // No session value survives anywhere in the published output.
  const files = listFiles(OUT_DIR);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const secret of secrets) expect(text.includes(secret), `session value in ${path.relative(ROOT, file)}`).toBe(false);
    expect(text, `extraHeaders in ${path.relative(ROOT, file)}`).not.toMatch(/"extraHeaders"\s*:/);
  }

  // Three runs per route (D-5), each a real measurement of the requested page; the manifest marks one representative
  // (median) run per route.
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT_DIR, "manifest.json"), "utf8")) as Array<{
    url: string;
    isRepresentativeRun: boolean;
    jsonPath: string;
  }>;
  const runs = manifest.map((m) => ({ ...m, lhr: JSON.parse(fs.readFileSync(m.jsonPath, "utf8")) as Lhr }));
  const numberOfRuns = base.ci.collect.numberOfRuns as number;
  for (const p of expectedPaths) {
    expect(runs.filter((r) => new URL(r.url).pathname === p), `runs of ${pattern(p)}`).toHaveLength(numberOfRuns);
  }
  for (const r of runs) expect(r.lhr.runtimeError, `Lighthouse runtime error on ${pattern(new URL(r.url).pathname)}`).toBeUndefined();
  const lhrs = runs.filter((r) => r.isRepresentativeRun).map((r) => r.lhr);
  expect(lhrs.map((l) => new URL(l.requestedUrl).pathname).sort()).toEqual([...expectedPaths].sort());
  const assertions = JSON.parse(fs.readFileSync(path.join(OUT_DIR, "assertion-results.json"), "utf8")) as Array<{
    url: string;
    auditId: string;
    auditProperty?: string[];
    level: string;
    actual: number;
    expected: number;
  }>;
  const auditKey = (a: { auditId: string; auditProperty?: string[] }) => [a.auditId, ...(a.auditProperty ?? [])].join(":");

  const rows = lhrs.map((lhr) => {
    const requested = new URL(lhr.requestedUrl).pathname;
    expect(lhr.runtimeError, `Lighthouse runtime error on ${requested}`).toBeUndefined();
    // A signed-in route that ends on /login measured the login page: the session did not hold.
    expect(new URL(lhr.finalDisplayedUrl).pathname, `final URL of ${requested}`).toBe(requested);
    const requests = (lhr.audits["network-requests"]?.details?.items ?? []) as Array<{ url: string; statusCode: number }>;
    expect(requests.length, `network requests recorded for ${requested}`).toBeGreaterThan(0);
    const offMachine = requests.filter((r) => /^(https?|wss?):/.test(r.url) && !isLoopbackHost(new URL(r.url).hostname));
    // Chrome's resolver maps every other host to NOTFOUND: such a request may be attempted, never answered.
    expect(offMachine.filter((r) => r.statusCode > 0).map((r) => r.url), `answered off-machine requests on ${requested}`).toEqual([]);
    const all = runs.filter((r) => new URL(r.url).pathname === requested).map((r) => auditValues(r.lhr));
    const medians = Object.fromEntries(Object.keys(BLOCKING_AUDITS).map((id) => [id, median(all.map((v) => v[id]))]));
    const failures = assertions.filter((a) => new URL(a.url).pathname === requested);
    return {
      // The visit id is per-run seed data; the summary names the route pattern.
      route: pattern(requested),
      role: groups.find((g) => g.paths.includes(requested))!.role ?? "signed out",
      performanceScore: lhr.categories.performance?.score ?? null,
      accessibilityScore: lhr.categories.accessibility?.score ?? null,
      blocking: !baseline && pattern(requested) in BLOCKING_ROUTE_OF,
      // Medians of the runs: the values every assertion is checked on.
      lcpMs: Math.round(medians["largest-contentful-paint"]),
      tbtMs: Math.round(medians["total-blocking-time"]),
      cls: Number(medians["cumulative-layout-shift"].toFixed(3)),
      scriptBytes: Math.round(medians["resource-summary:script:size"]),
      fontFiles: medians["resource-summary:font:count"],
      medians,
      blockedOffMachineRequests: offMachine.map((r) => new URL(r.url).host),
      failures: failures.filter((a) => a.level === "error").map((a) => `${auditKey(a)}: ${a.actual} > ${a.expected}`),
      warnings: failures.filter((a) => a.level !== "error").map((a) => `${auditKey(a)}: ${a.actual} > ${a.expected}`),
    };
  });
  const order = expectedPaths.map(pattern);
  rows.sort((a, b) => order.indexOf(a.route) - order.indexOf(b.route));

  // The budgets the medians give, for every blocking route (written every run; the re-baseline starts from this file).
  const proposed = Object.fromEntries(
    rows
      .filter((r) => r.route in BLOCKING_ROUTE_OF)
      .map((r) => [BLOCKING_ROUTE_OF[r.route], { medians: r.medians, budgets: proposeBudgets(r.medians) }]),
  );
  fs.writeFileSync(
    path.join(OUT_DIR, "proposed-budgets.json"),
    `${JSON.stringify({ numberOfRuns, rules: BLOCKING_AUDITS, routes: proposed }, null, 2)}\n`,
  );

  const summary = {
    tool: `@lhci/cli ${lhciVersion()} / lighthouse ${lhrs[0].lighthouseVersion}`,
    chromium: /chromium[-_][\w-]+/.exec(chromePath)?.[0] ?? "unknown",
    settings: `Lighthouse mobile defaults (simulated slow 4G, 4x CPU), ${numberOfRuns} runs per route, medians; ${
      baseline ? "BASELINE run: every route report-only" : "Today and Consult blocking (error), Login and Patients report-only (warn)"
    }`,
    budgets: "Targets (warn, every route): PWA_STRATEGY §3.9, LCP ≤ 2500 ms, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font files",
    blockingBudgets: Object.fromEntries(
      budgets.map((b) => [b.name, Object.fromEntries(Object.entries(b.assertions).map(([id, [, o]]) => [id, o.maxNumericValue]))]),
    ),
    notes: [
      "Chrome runs with --host-resolver-rules mapping every non-loopback host to NOTFOUND: Turnstile on /login loads nothing.",
      "Signed-in routes run in a Chrome holding the role's session in its cookie jar (page, workers and service worker send it); every report is scrubbed of session values before upload.",
    ],
    routes: rows,
  };
  fs.writeFileSync(path.join(OUT_DIR, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(path.join(OUT_DIR, "summary.md"), summaryMarkdown(summary));
  await testInfo.attach("lhci-summary.json", { body: JSON.stringify(summary, null, 2), contentType: "application/json" });

  // D-5: a blocking route over a budget fails the run (after everything above is written and uploadable).
  if (!baseline) {
    for (const b of budgets) expect(rows.some((r) => BLOCKING_ROUTE_OF[r.route] === b.name), `blocking route ${b.name} measured`).toBe(true);
  }
  expect(rows.flatMap((r) => r.failures.map((f) => `${r.route} ${f}`)), "blocking budgets (median of the runs)").toEqual([]);
});

/** The visit id is per-run seed data; summaries name the route pattern. */
function pattern(p: string): string {
  return p.startsWith("/consultation/") ? "/consultation/[id]" : p;
}

function lhciVersion(): string {
  return (JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/@lhci/cli/package.json"), "utf8")) as { version: string })
    .version;
}

function summaryMarkdown(summary: {
  tool: string;
  settings: string;
  budgets: string;
  blockingBudgets: Record<string, Record<string, number>>;
  notes: string[];
  routes: Array<Record<string, unknown> & { warnings: string[]; failures: string[]; blocking: boolean }>;
}): string {
  const pct = (v: unknown) => (typeof v === "number" ? String(Math.round(v * 100)) : "n/a");
  const kb = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? (v / 1024).toFixed(1) : "n/a");
  return [
    "### Lighthouse CI (Today and Consult blocking)",
    "",
    `${summary.tool}. ${summary.settings}. ${summary.budgets}.`,
    "",
    ...Object.entries(summary.blockingBudgets).map(
      ([name, b]) =>
        `- Budgets ${name} (error): ${Object.entries(b)
          .map(([id, v]) => `${id} ≤ ${v}`)
          .join(", ")}`,
    ),
    "",
    "| Route | Role | Blocking | Perf | A11y | LCP (ms) | TBT (ms) | CLS | Script (kB) | Fonts | Over budget | Warnings |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...summary.routes.map(
      (r) =>
        `| \`${r.route}\` | ${r.role} | ${r.blocking ? "yes" : "no"} | ${pct(r.performanceScore)} | ${pct(r.accessibilityScore)} | ${r.lcpMs} | ${r.tbtMs} | ${r.cls} | ${kb(r.scriptBytes)} | ${r.fontFiles} | ${r.failures.join("; ") || "none"} | ${r.warnings.join("; ") || "none"} |`,
    ),
    "",
    ...summary.notes.map((n) => `- ${n}`),
    "",
  ].join("\n");
}

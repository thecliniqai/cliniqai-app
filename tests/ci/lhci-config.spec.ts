/**
 * Lighthouse CI config builder and report scrub (V2-06 06-07 step 5; PWA-09; threats T-06-12, T-06-13;
 * scripts/perf/lhci-config.mjs). The run itself is the `perf-lhci` Playwright project; this proves the parts that keep
 * it local and public-safe: loopback URLs only, Chrome's resolver locked to loopback, filesystem upload, and no session
 * value left in a JSON or HTML report; and (V2-15 15-05, D-5) the assertion matrix: the §3.9 targets report-only on every
 * route, Today and the consult blocking at their measured budgets, an unset (placeholder) budget refused.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASE_CONFIG_REL,
  BLOCKING_AUDITS,
  HOST_RESOLVER_RULES,
  REDACTED,
  blockingRoutes,
  buildLhciConfig,
  cookieHeaderFor,
  nonBlockingPattern,
  proposeBudgets,
  readBaseConfig,
  scrubLhr,
  scrubReportDir,
  secretsOf,
  lhciFailureMessage,
  redactToolOutput,
} from "../../scripts/perf/lhci-config.mjs";

const ROOT = path.resolve(__dirname, "../..");
const CHROME = "/opt/playwright/chromium/chrome";
const OUT = "test-results/lhci";
// Built at run time: shaped like a chunked Supabase session cookie, synthetic, never a real token.
const SESSION_VALUE = `base64-${Buffer.from(`synthetic-session-${process.pid}-${"x".repeat(40)}`).toString("base64")}`;
const COOKIE = `sb-127-auth-token.0=${SESSION_VALUE}; lane=a`;

/** A minimal Lighthouse result carrying the header where Lighthouse 12 puts it, plus a request echo. */
function fixtureLhr() {
  return {
    lighthouseVersion: "12.6.1",
    requestedUrl: "http://127.0.0.1:3100/patients",
    finalDisplayedUrl: "http://127.0.0.1:3100/patients",
    configSettings: { formFactor: "mobile", extraHeaders: { Cookie: COOKIE } },
    audits: {
      "network-requests": {
        details: {
          items: [{ url: "http://127.0.0.1:3100/patients", requestHeaders: [{ name: "Cookie", value: COOKIE }] }],
        },
      },
      "largest-contentful-paint": { numericValue: 1800, displayValue: "1.8 s" },
    },
    runWarnings: [`header was ${COOKIE}`],
    headers: { Authorization: "Bearer synthetic-run-time-value-0123456789" },
  };
}

/** Synthetic budgets for the tests (the repository's own come from the baseline runs). */
const TEST_BUDGETS: Record<string, number> = {
  "largest-contentful-paint": 3000,
  "total-blocking-time": 400,
  "cumulative-layout-shift": 0.1,
  "resource-summary:script:size": 450 * 1024,
  "resource-summary:font:count": 2,
};

/** The repository base config with every blocking budget set to {@link TEST_BUDGETS}. */
function withBudgets(base: ReturnType<typeof readBaseConfig>) {
  const filled = structuredClone(base);
  for (const route of filled.ci.assert.blocking.routes) {
    for (const id of Object.keys(route.assertions)) route.assertions[id] = ["error", { maxNumericValue: TEST_BUDGETS[id] }];
  }
  return filled;
}

type MatrixEntry = { matchingUrlPattern: string; aggregationMethod: string; assertions: Record<string, [string, Record<string, number>?]> };

/** The matrix entries that apply to `url` (LHCI tests each pattern against the run's final URL). */
function entriesFor(matrix: MatrixEntry[], url: string): MatrixEntry[] {
  return matrix.filter((e) => new RegExp(e.matchingUrlPattern).test(url));
}

describe("buildLhciConfig", () => {
  const base = withBudgets(readBaseConfig(path.join(ROOT, BASE_CONFIG_REL)));
  const urls = ["http://127.0.0.1:3100/", "http://127.0.0.1:3100/patients"];

  it("uses filesystem upload, the given loopback URLs, Playwright's Chromium and the loopback-only resolver rule", () => {
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base });
    expect(ci.upload).toEqual({ target: "filesystem", outputDir: OUT });
    expect(ci.collect.url).toEqual(urls);
    expect(ci.collect.chromePath).toBe(CHROME);
    expect(ci.collect.settings.chromeFlags).toBe(`--host-resolver-rules="${HOST_RESOLVER_RULES}"`);
    expect(HOST_RESOLVER_RULES).toBe("MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1");
    expect(ci.collect.settings).not.toHaveProperty("extraHeaders");
    expect(ci.collect.settings).toMatchObject({ formFactor: "mobile", throttlingMethod: "simulate" });
    // D-5: three runs per URL, assertions on the median.
    expect(ci.collect.numberOfRuns).toBe(3);
  });

  it("puts the role's Cookie header in extraHeaders for a signed-in group, and --no-sandbox only when asked", () => {
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, cookieHeader: COOKIE, noSandbox: true, base });
    expect(ci.collect.settings.extraHeaders).toEqual({ Cookie: COOKIE });
    expect(ci.collect.settings.chromeFlags).toBe(`--host-resolver-rules="${HOST_RESOLVER_RULES}" --no-sandbox`);
  });

  it("port mode attaches Lighthouse to the spec's Chrome (session in its cookie jar) and puts no Cookie header in the config", () => {
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base, port: 9333 });
    expect(ci.collect.settings.port).toBe(9333);
    expect(ci.collect.settings).not.toHaveProperty("extraHeaders");
    expect(() => buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base, port: 9333, cookieHeader: COOKIE })).toThrow(
      "no Cookie header too",
    );
    expect(() => buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base, port: 80 })).toThrow("bad DevTools port 80");
  });

  it("Login and Patients get only the §3.9 targets at warn (report-only), on the median", () => {
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base });
    expect(ci.assert).not.toHaveProperty("assertions");
    for (const url of ["http://127.0.0.1:3100/login", "http://127.0.0.1:3100/patients", "http://127.0.0.1:3100/today/extra"]) {
      const entries = entriesFor(ci.assert.assertMatrix as MatrixEntry[], url);
      expect(entries, url).toHaveLength(1);
      expect(entries[0].aggregationMethod).toBe("median");
      expect(entries[0].assertions).toEqual({
        "largest-contentful-paint": ["warn", { maxNumericValue: 2500 }],
        "total-blocking-time": ["warn", { maxNumericValue: 300 }],
        "cumulative-layout-shift": ["warn", { maxNumericValue: 0.1 }],
        "resource-summary:font:count": ["warn", { maxNumericValue: 2 }],
      });
    }
  });

  it("Today and the consult get their budgets at error (blocking) next to the warn rows, on the median", () => {
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base });
    for (const url of ["http://127.0.0.1:3100/today", "http://127.0.0.1:3100/consultation/7d3c2a10-0000-4000-8000-000000000001"]) {
      const entries = entriesFor(ci.assert.assertMatrix as MatrixEntry[], url);
      expect(entries, url).toHaveLength(1);
      expect(entries[0].aggregationMethod).toBe("median");
      expect(entries[0].assertions).toEqual({
        "largest-contentful-paint": ["error", { maxNumericValue: 3000 }],
        "total-blocking-time": ["error", { maxNumericValue: 400 }],
        "cumulative-layout-shift": ["error", { maxNumericValue: 0.1 }],
        "resource-summary:script:size": ["error", { maxNumericValue: 450 * 1024 }],
        "resource-summary:font:count": ["error", { maxNumericValue: 2 }],
      });
    }
  });

  it("refuses a config while a blocking budget is a placeholder (null), naming the route and audit", () => {
    const placeholder = structuredClone(base);
    placeholder.ci.assert.blocking.routes[1].assertions["total-blocking-time"] = ["error", { maxNumericValue: null }];
    expect(() => buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base: placeholder })).toThrow(
      "blocking budget consult total-blocking-time is not set (placeholder)",
    );
  });

  it("baseline mode measures every route report-only and does not read the (placeholder) budgets", () => {
    const repo = readBaseConfig(path.join(ROOT, BASE_CONFIG_REL));
    const placeholder = structuredClone(repo);
    placeholder.ci.assert.blocking.routes[0].assertions["largest-contentful-paint"] = ["error", { maxNumericValue: null }];
    const { ci } = buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base: placeholder, baseline: true });
    const matrix = ci.assert.assertMatrix as MatrixEntry[];
    expect(matrix).toHaveLength(1);
    expect(entriesFor(matrix, "http://127.0.0.1:3100/today")[0].assertions["largest-contentful-paint"]).toEqual(["warn", { maxNumericValue: 2500 }]);
  });

  it("refuses a §3.9 target at error and a blocking budget at warn (a level slip never changes what blocks)", () => {
    const targetAtError = structuredClone(base);
    targetAtError.ci.assert.assertions["total-blocking-time"] = ["error", { maxNumericValue: 300 }];
    expect(() => buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base: targetAtError })).toThrow(
      'assertion total-blocking-time is "error"',
    );
    const budgetAtWarn = structuredClone(base);
    budgetAtWarn.ci.assert.blocking.routes[0].assertions["largest-contentful-paint"] = ["warn", { maxNumericValue: 3000 }];
    expect(() => buildLhciConfig({ urls, chromePath: CHROME, outputDir: OUT, base: budgetAtWarn })).toThrow(
      'blocking route today: largest-contentful-paint is "warn", not "error"',
    );
  });

  it("the repository's blocking routes are Today and the consult, each with every blocking audit", () => {
    const routes = blockingRoutes(base);
    expect(routes.map((r) => r.name)).toEqual(["today", "consult"]);
    for (const r of routes) expect(Object.keys(r.assertions).sort()).toEqual(Object.keys(BLOCKING_AUDITS).sort());
    const pattern = new RegExp(nonBlockingPattern(routes));
    expect(pattern.test("http://127.0.0.1:3100/today")).toBe(false);
    expect(pattern.test("http://127.0.0.1:3100/consultation/abc")).toBe(false);
    expect(pattern.test("http://127.0.0.1:3100/consultation/abc/print")).toBe(true);
    expect(pattern.test("http://127.0.0.1:3100/login")).toBe(true);
  });
});

describe("the repository config (V2-15 D-5, phase 2)", () => {
  it("builds as it is: no placeholder budget left, every blocking budget a measured number with its baseline recorded", () => {
    const repo = readBaseConfig(path.join(ROOT, BASE_CONFIG_REL));
    const { ci } = buildLhciConfig({ urls: ["http://127.0.0.1:3100/today"], chromePath: CHROME, outputDir: OUT, base: repo });
    expect(ci.assert.assertMatrix).toHaveLength(3);
    for (const route of repo.ci.assert.blocking.routes) {
      expect(route.baseline, `${route.name} baseline`).toEqual(expect.any(Object));
      for (const [id, [, options]] of Object.entries(route.assertions) as Array<[string, [string, { maxNumericValue: number }]]>) {
        expect(options.maxNumericValue, `${route.name} ${id}`).toEqual(expect.any(Number));
      }
    }
  });
});

describe("proposeBudgets (D-5 margins from the baseline medians)", () => {
  it("applies the documented margins and rounding", () => {
    expect(
      proposeBudgets({
        "largest-contentful-paint": 2412.4,
        "total-blocking-time": 187.2,
        "cumulative-layout-shift": 0.012,
        "resource-summary:script:size": 409_600,
        "resource-summary:font:count": 2,
      }),
    ).toEqual({
      "largest-contentful-paint": 2700, // 2653.6 → next 50
      "total-blocking-time": 240, // 234 → next 10 (x 1.25)
      "cumulative-layout-shift": 0.1, // max(0.1, 0.032)
      "resource-summary:script:size": 430_080, // 430 080 = 420 kB exactly (1.05 × 400 kB)
      "resource-summary:font:count": 2,
    });
    expect(proposeBudgets({ ...TEST_BUDGETS, "cumulative-layout-shift": 0.093 })["cumulative-layout-shift"]).toBe(0.12);
  });

  it("never invents a budget: a missing or non-finite median throws", () => {
    const missing: Record<string, number> = { ...TEST_BUDGETS };
    delete missing["total-blocking-time"];
    expect(() => proposeBudgets(missing)).toThrow("no median for total-blocking-time");
    expect(() => proposeBudgets({ ...TEST_BUDGETS, "largest-contentful-paint": Number.NaN })).toThrow(
      "no median for largest-contentful-paint",
    );
  });
});

describe("buildLhciConfig URL guard", () => {
  const base = withBudgets(readBaseConfig(path.join(ROOT, BASE_CONFIG_REL)));
  const urls = ["http://127.0.0.1:3100/", "http://127.0.0.1:3100/patients"];

  it.each([
    "https://example.com/",
    "http://10.0.0.5:3100/",
    "http://127.0.0.1.nip.io:3100/",
    "file:///etc/hosts",
  ])("throws on a non-loopback URL %s", (bad) => {
    expect(() => buildLhciConfig({ urls: [urls[0], bad], chromePath: CHROME, outputDir: OUT, base })).toThrow(
      "only loopback http(s) URLs may be measured",
    );
  });
});

describe("cookie header and secrets", () => {
  it("joins the storage-state cookies of the measured host only", () => {
    const cookies = [
      { name: "sb-127-auth-token.0", value: SESSION_VALUE, domain: "127.0.0.1" },
      { name: "lane", value: "a", domain: "127.0.0.1" },
      { name: "other", value: "elsewhere-cookie-value-000000", domain: "example.com" },
    ];
    expect(cookieHeaderFor(cookies, "http://127.0.0.1:3100/")).toBe(COOKIE);
    expect(secretsOf(COOKIE)).toEqual([COOKIE, SESSION_VALUE]);
  });

  it("V2-14 (06-09a I-2): a chunked base64- Supabase session is joined and decoded; its tokens are secrets and get scrubbed", () => {
    const b64url = (v: string) => Buffer.from(v).toString("base64url");
    // Synthetic, JWT-shaped, built at run time; never a real token.
    const access = [b64url('{"alg":"HS256"}'), b64url(`{"sub":"synthetic-${process.pid}","role":"authenticated"}`), b64url(`sig-${"s".repeat(30)}`)].join(".");
    const refresh = `synthetic-refresh-${process.pid}-${"r".repeat(20)}`;
    const value = `base64-${b64url(JSON.stringify({ access_token: access, refresh_token: refresh, token_type: "bearer", expires_in: 3600 }))}`;
    const cut = Math.floor(value.length / 2);
    // Chunks out of order in the header (the browser keeps no order); the second chunk alone decodes to nothing.
    const header = `sb-127-auth-token.1=${value.slice(cut)}; lane=a; sb-127-auth-token.0=${value.slice(0, cut)}`;
    const secrets = secretsOf(header);
    for (const s of [access, refresh, ...access.split("."), value.slice(0, cut), value.slice(cut)]) expect(secrets).toContain(s);

    const lhr = {
      requests: [
        { url: `http://127.0.0.1:3100/rest/v1/x`, headers: { "x-echo": `Bearer ${access}` } },
        { url: `ws://127.0.0.1:3100/realtime/v1/websocket?access_token=${access}` },
        { note: `refresh ${refresh}`, payload: access.split(".")[1] },
      ],
    };
    const text = JSON.stringify(scrubLhr(lhr, secrets));
    expect(text).not.toContain(access);
    expect(text).not.toContain(refresh);
    expect(text).not.toContain(access.split(".")[1]);
  });
});

describe("report scrub", () => {
  it("removes extraHeaders and redacts Cookie/Authorization values and free-text copies in a fixture LHR", () => {
    const scrubbed = scrubLhr(fixtureLhr(), secretsOf(COOKIE));
    expect(scrubbed.configSettings).toEqual({ formFactor: "mobile" });
    expect(scrubbed.audits["network-requests"].details.items[0].requestHeaders).toEqual([
      { name: "Cookie", value: REDACTED },
    ]);
    expect(scrubbed.headers.Authorization).toBe(REDACTED);
    expect(scrubbed.runWarnings).toEqual([`header was ${REDACTED}`]);
    expect(scrubbed.audits["largest-contentful-paint"]).toEqual({ numericValue: 1800, displayValue: "1.8 s" });
    expect(JSON.stringify(scrubbed)).not.toContain(SESSION_VALUE);
  });

  it("rewrites .json and .html reports on disk so no session value or extraHeaders key remains", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lhci-scrub-"));
    const lhr = fixtureLhr();
    fs.writeFileSync(path.join(dir, "127_0_0_1-_patients.report.json"), JSON.stringify(lhr));
    const embedded = JSON.stringify(lhr).replace(/</g, "\\u003c");
    fs.writeFileSync(
      path.join(dir, "127_0_0_1-_patients.report.html"),
      `<!doctype html><html><body><script>window.__LIGHTHOUSE_JSON__ = ${embedded};</script>` +
        `<p>${SESSION_VALUE}</p></body></html>`,
    );
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "nested", "manifest.json"), JSON.stringify([{ url: lhr.requestedUrl, note: COOKIE }]));

    const files = scrubReportDir(dir, secretsOf(COOKIE));

    expect(files.map((f) => path.relative(dir, f)).sort()).toEqual([
      "127_0_0_1-_patients.report.html",
      "127_0_0_1-_patients.report.json",
      path.join("nested", "manifest.json"),
    ]);
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      expect(text).not.toContain(SESSION_VALUE);
      expect(text).not.toMatch(/"extraHeaders"\s*:/);
    }
    const html = fs.readFileSync(path.join(dir, "127_0_0_1-_patients.report.html"), "utf8");
    const json = /window\.__LIGHTHOUSE_JSON__ = ([\s\S]*?);<\/script>/.exec(html)![1];
    expect(JSON.parse(json).configSettings).toEqual({ formFactor: "mobile" });
    expect(html).toContain(`<p>${REDACTED}</p>`);
  });
});

describe("tool output scrub (06-09a C L-3)", () => {
  const header = "sb-127-auth-token=base64-eyJzeW50aGV0aWMiOiJ0b2tlbi12YWx1ZSJ9; clinic_active_tenant=00000000-0000-4000-8000-000000000000";
  const secrets = secretsOf(header);

  it("a failed lhci run's message carries no cookie value, the whole header or a value copied by Lighthouse", () => {
    const output = `Runtime error: the page at /patients sent ${header}\nlhr head: {"cookie":"${secrets[1]}"}\n`;
    const message = lhciFailureMessage("collect", 1, output, secrets, `spawn failed near ${secrets[2]}`);
    for (const secret of secrets) expect(message).not.toContain(secret);
    expect(message).toContain(REDACTED);
    expect(message).toMatch(/^lhci collect failed \(status 1, spawn failed near /);
  });

  it("returned output (the lhci-assert.txt attachment) is redacted too; text without secrets is unchanged", () => {
    expect(redactToolOutput(`ok ${secrets[1]} done`, secrets)).toBe(`ok ${REDACTED} done`);
    expect(redactToolOutput("Done running Lighthouse!", secrets)).toBe("Done running Lighthouse!");
    expect(redactToolOutput(undefined, secrets)).toBe("");
  });
});

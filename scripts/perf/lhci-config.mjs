/**
 * Lighthouse CI run config and report scrub (V2-06 06-07 step 5; PWA-09; threats T-06-12, T-06-13; ruling R-6).
 *
 * Pure functions, no I/O except `scrubReportFile` / `scrubReportDir` (which rewrite the files they are given). Used by
 * tests/e2e/perf/lhci.spec.ts (the `perf-lhci` Playwright project) and proven by tests/ci/lhci-config.spec.ts.
 *
 * - `buildLhciConfig` merges `lighthouserc.base.json` with one run group: loopback URLs only (anything else throws),
 *   Playwright's Chromium, Chrome's host resolver mapping every name except localhost/127.0.0.1 to NOTFOUND (nothing
 *   leaves the machine, Chrome's own background requests included), filesystem upload only, and for a signed-in group
 *   the role's `Cookie` header in `settings.extraHeaders`. The assertions become an `assertMatrix` (V2-15 15-05, D-5):
 *   the §3.9 targets at `warn` on every route that is not blocking (report-only), and each `assert.blocking` route
 *   (Today, the consult) with the same rows plus its measured budgets at `error`, all on the median of the runs. A
 *   blocking budget left `null` (placeholder) throws: a config with an unset budget never runs.
 * - `proposeBudgets` turns the medians of a baseline run into budgets with the documented margins (the numbers the PO
 *   reviews and that go into `lighthouserc.base.json`; never hand-typed).
 * - The repository and its CI artifacts are public. Lighthouse copies `extraHeaders` into every report
 *   (`configSettings.extraHeaders`, also inside the HTML report's embedded JSON). `scrubReport*` removes that key,
 *   replaces every `Cookie` / `Set-Cookie` / `Authorization` value with `[REDACTED]`, replaces any remaining occurrence
 *   of a session value anywhere in the text, and throws if one survives.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * The base config, relative to the repository root. No `import.meta` in this module: Playwright's loader compiles the
 * spec's imports to CommonJS, where `import.meta` is a syntax error; callers pass the absolute path.
 */
export const BASE_CONFIG_REL = "scripts/perf/lighthouserc.base.json";
export const REDACTED = "[REDACTED]";
/** Chrome resolves only loopback names; every other host fails DNS inside the browser. */
export const HOST_RESOLVER_RULES = "MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SECRET_HEADERS = new Set(["cookie", "set-cookie", "authorization"]);
/** Session values shorter than this are not treated as secrets for the free-text replacement (avoids mangling). */
const MIN_SECRET_LENGTH = 16;

/** @param {string} file absolute path of the base config (`path.join(<repo root>, BASE_CONFIG_REL)`) */
export function readBaseConfig(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Throws unless `url` is http(s) on a loopback host. */
export function assertLoopbackUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`lhci-config: not a URL: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`lhci-config: only loopback http(s) URLs may be measured, got ${parsed.protocol}//${parsed.host}`);
  }
  return parsed.href;
}

/** `name=value; name2=value2` from Playwright storage-state cookies for `url`'s host (no attributes). */
export function cookieHeaderFor(cookies, url) {
  const host = new URL(url).hostname;
  return cookies
    .filter((c) => c.domain.replace(/^\./, "") === host)
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** `sb-<ref>-auth-token` and its chunks `sb-<ref>-auth-token.0`, `.1`, … (@supabase/ssr). */
const SUPABASE_AUTH_COOKIE = /^(sb-[A-Za-z0-9_-]+-auth-token)(?:\.(\d+))?$/;
const JWT_SHAPED = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * V2-14 (06-09a C Info I-2): the tokens inside a Supabase session cookie. @supabase/ssr stores the session as
 * `base64-<base64url(JSON)>`, split into chunks `name.0`, `name.1`, … when long; the chunks are joined in order before
 * decoding (a single chunk decodes to nothing). The access and refresh tokens (and the access token's three parts, which
 * a report could carry apart, e.g. a decoded JWT payload) are secrets in their own right: a page can echo the access
 * token in a request header or URL that no longer contains the cookie text.
 * @param {Array<[string, string]>} pairs cookie name/value pairs
 * @returns {string[]}
 */
function sessionTokensOf(pairs) {
  /** @type {Map<string, Array<[number, string]>>} */
  const sessions = new Map();
  for (const [name, value] of pairs) {
    const m = SUPABASE_AUTH_COOKIE.exec(name);
    if (!m) continue;
    const parts = sessions.get(m[1]) ?? [];
    parts.push([m[2] === undefined ? -1 : Number(m[2]), value]);
    sessions.set(m[1], parts);
  }
  /** @type {string[]} */
  const out = [];
  for (const parts of sessions.values()) {
    const joined = parts.sort((a, b) => a[0] - b[0]).map(([, v]) => v).join("");
    const raw = joined.startsWith("base64-") ? Buffer.from(joined.slice(7), "base64url").toString("utf8") : joined;
    let session;
    try {
      session = JSON.parse(raw);
    } catch {
      continue;
    }
    if (joined !== raw) out.push(joined, raw);
    for (const key of ["access_token", "refresh_token", "provider_token", "provider_refresh_token"]) {
      const token = session?.[key];
      if (typeof token !== "string" || token.length === 0) continue;
      out.push(token);
      if (JWT_SHAPED.test(token)) out.push(...token.split("."));
    }
  }
  return out;
}

/** The cookie values (and the whole header, and the decoded session tokens) that must never appear in a report. */
export function secretsOf(cookieHeader) {
  if (!cookieHeader) return [];
  /** @type {Array<[string, string]>} */
  const pairs = cookieHeader
    .split(";")
    .filter((pair) => pair.includes("="))
    .map((pair) => [pair.slice(0, pair.indexOf("=")).trim(), pair.slice(pair.indexOf("=") + 1).trim()]);
  const values = pairs.map(([, v]) => v);
  const all = [cookieHeader, ...values, ...sessionTokensOf(pairs)].filter((v) => v.length >= MIN_SECRET_LENGTH);
  // Longest first, so a whole value is replaced before any part of it.
  return [...new Set(all)].sort((a, b) => b.length - a.length);
}

/** Audits a blocking route may carry, and the margin rule for each (docs/runbooks/performance.md §3). */
export const BLOCKING_AUDITS = {
  "largest-contentful-paint": { unit: "ms", rule: "median x 1.10, rounded up to 50 ms" },
  // TBT is the noisiest audit (main-thread time on a shared CPU): the medians of the three V2-15 baseline runs on Today were
  // 2269, 822 and 1093 ms, so it gets a wider margin than the timings that held within about 15 %.
  "total-blocking-time": { unit: "ms", rule: "median x 1.25, rounded up to 10 ms" },
  "cumulative-layout-shift": { unit: "score", rule: "max(0.1, median + 0.02), rounded up to 0.01" },
  "resource-summary:script:size": { unit: "bytes", rule: "median x 1.05, rounded up to 1 kB (1024 bytes)" },
  "resource-summary:font:count": { unit: "count", rule: "the measured count" },
};

const roundUp = (value, step) => Math.ceil(value / step - 1e-9) * step;

/**
 * Budgets for one blocking route from the medians of its baseline runs (V2-15 D-5). Keys are the audit ids of
 * {@link BLOCKING_AUDITS}; a missing or non-finite median throws (a budget is never invented).
 * @param {Record<string, number>} medians
 * @returns {Record<string, number>}
 */
export function proposeBudgets(medians) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const id of Object.keys(BLOCKING_AUDITS)) {
    const m = medians?.[id];
    if (typeof m !== "number" || !Number.isFinite(m) || m < 0) throw new Error(`lhci-config: no median for ${id}`);
    if (id === "largest-contentful-paint") out[id] = roundUp(m * 1.1, 50);
    else if (id === "total-blocking-time") out[id] = roundUp(m * 1.25, 10);
    else if (id === "cumulative-layout-shift") out[id] = Number(roundUp(Math.max(0.1, m + 0.02), 0.01).toFixed(2));
    else if (id === "resource-summary:script:size") out[id] = roundUp(m * 1.05, 1024);
    else out[id] = Math.round(m);
  }
  return out;
}

/** `[level, options]` of a base assertion value. */
function splitAssertion(value) {
  return Array.isArray(value) ? value : [value, undefined];
}

/**
 * The blocking routes of the base config, checked: a `^…$` pattern, only {@link BLOCKING_AUDITS} at `error`, and every
 * budget a finite number (a `null` placeholder throws, naming the route and audit).
 * @returns {Array<{ name: string, matchingUrlPattern: string, assertions: Record<string, [string, { maxNumericValue: number }]> }>}
 */
export function blockingRoutes(base) {
  const routes = base?.ci?.assert?.blocking?.routes ?? [];
  if (!Array.isArray(routes)) throw new Error("lhci-config: assert.blocking.routes must be a list");
  return routes.map((route) => {
    const { name, matchingUrlPattern: pattern } = route ?? {};
    if (typeof name !== "string" || !name) throw new Error("lhci-config: a blocking route has no name");
    if (typeof pattern !== "string" || !pattern.startsWith("^") || !pattern.endsWith("$")) {
      throw new Error(`lhci-config: blocking route ${name} needs a ^…$ matchingUrlPattern`);
    }
    new RegExp(pattern); // throws on a broken pattern
    /** @type {Record<string, [string, { maxNumericValue: number }]>} */
    const assertions = {};
    for (const [id, value] of Object.entries(route.assertions ?? {})) {
      const [level, options] = splitAssertion(value);
      if (!(id in BLOCKING_AUDITS)) throw new Error(`lhci-config: blocking route ${name}: ${id} is not a blocking audit`);
      if (level !== "error") throw new Error(`lhci-config: blocking route ${name}: ${id} is "${level}", not "error"`);
      const budget = options?.maxNumericValue;
      if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
        throw new Error(
          `lhci-config: blocking budget ${name} ${id} is not set (placeholder); run the three baseline runs (docs/runbooks/performance.md §3)`,
        );
      }
      assertions[id] = [level, { maxNumericValue: budget }];
    }
    if (Object.keys(assertions).length === 0) throw new Error(`lhci-config: blocking route ${name} has no assertions`);
    return { name, matchingUrlPattern: pattern, assertions };
  });
}

/**
 * The pattern of every URL that is not a blocking route: a negative lookahead over the blocking patterns.
 * @param {Array<{ matchingUrlPattern: string }>} routes
 */
export function nonBlockingPattern(routes) {
  if (routes.length === 0) return "^.*$";
  return `^(?!(?:${routes.map((r) => r.matchingUrlPattern.slice(1, -1)).join("|")})$).*$`;
}

/**
 * One LHCI config for a run group.
 * `baseline: true` (the re-baseline run, docs/runbooks/performance.md §3; never in CI, the spec refuses it there) measures
 * the blocking routes report-only: their budgets are not read, so the first baseline can run while they are placeholders.
 * `port` (V2-15 phase 2): Lighthouse attaches to a Chrome already listening on that loopback DevTools port (the spec launches
 * it with the role's session in the browser's cookie jar, so the page's workers and service worker send it too) instead of
 * launching its own; no Cookie header is put in the config then (passing both throws).
 * @param {{ urls: string[], chromePath: string, outputDir: string, base: any, cookieHeader?: string,
 *   noSandbox?: boolean, baseline?: boolean, port?: number }} group
 */
export function buildLhciConfig({ urls, chromePath, outputDir, base, cookieHeader = "", noSandbox = false, baseline = false, port }) {
  if (!base?.ci) throw new Error("lhci-config: base config (lighthouserc.base.json) is required");
  if (!Array.isArray(urls) || urls.length === 0) throw new Error("lhci-config: no URLs");
  if (!chromePath) throw new Error("lhci-config: chromePath is required (Playwright's Chromium)");
  const url = urls.map(assertLoopbackUrl);
  const baseCi = base.ci ?? {};

  /** The §3.9 targets: report-only on every route. */
  const report = {};
  for (const [id, value] of Object.entries(baseCi.assert?.assertions ?? {})) {
    const [level, options] = splitAssertion(value);
    if (level !== "warn") {
      throw new Error(`lhci-config: assertion ${id} is "${level}"; the §3.9 targets are report-only (warn), budgets go in assert.blocking`);
    }
    report[id] = options ? [level, options] : [level];
  }
  const blocking = baseline ? [] : blockingRoutes(base);
  const aggregationMethod = baseCi.assert?.aggregationMethod ?? "median";
  const assertMatrix = [
    { matchingUrlPattern: nonBlockingPattern(blocking), aggregationMethod, assertions: report },
    ...blocking.map((route) => ({
      matchingUrlPattern: route.matchingUrlPattern,
      aggregationMethod,
      assertions: { ...report, ...route.assertions },
    })),
  ];

  const chromeFlags = [`--host-resolver-rules="${HOST_RESOLVER_RULES}"`];
  if (noSandbox) chromeFlags.push("--no-sandbox");
  const settings = { ...(baseCi.collect?.settings ?? {}), chromeFlags: chromeFlags.join(" ") };
  delete settings.extraHeaders;
  delete settings.port;
  if (port !== undefined) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`lhci-config: bad DevTools port ${port}`);
    if (cookieHeader) throw new Error("lhci-config: a Chrome on a port carries the session in its cookie jar; no Cookie header too");
    settings.port = port;
  }
  if (cookieHeader) settings.extraHeaders = { Cookie: cookieHeader };

  return {
    ci: {
      collect: { ...(baseCi.collect ?? {}), url, chromePath, settings },
      assert: { assertMatrix },
      upload: { target: "filesystem", outputDir },
    },
  };
}

function redactValue(value, secrets) {
  let out = value;
  for (const s of secrets) if (s && out.includes(s)) out = out.split(s).join(REDACTED);
  return out;
}

/**
 * The text of an `lhci` command's stdout/stderr with every secret replaced (V2-06 06-09a C L-3). On a Lighthouse failure
 * `@lhci/cli` prints the head of the LHR and Lighthouse's stderr; that text goes into the thrown error, the job log and
 * the Playwright report, none of which pass through `scrubReportFile`, so it is redacted before it leaves `lhci()`.
 */
/**
 * @param {unknown} text
 * @param {string[]} [secrets]
 */
export function redactToolOutput(text, secrets = []) {
  return redactValue(String(text ?? ""), secrets);
}

/**
 * The error message for a failed `lhci <command>` run: status and the redacted output, nothing else.
 * @param {string} command
 * @param {number | null} status
 * @param {string} output
 * @param {string[]} [secrets]
 * @param {string | null} [spawnError]
 */
export function lhciFailureMessage(command, status, output, secrets = [], spawnError = null) {
  const detail = spawnError ? `, ${redactToolOutput(spawnError, secrets)}` : "";
  return `lhci ${command} failed (status ${status}${detail}):\n${redactToolOutput(output, secrets)}`;
}

/** Returns a scrubbed deep copy of a Lighthouse result (or any JSON value). */
export function scrubLhr(value, secrets = []) {
  if (typeof value === "string") return redactValue(value, secrets);
  if (Array.isArray(value)) return value.map((v) => scrubLhr(v, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "extraHeaders") continue;
      if (SECRET_HEADERS.has(key.toLowerCase()) && typeof v === "string") out[key] = REDACTED;
      else if (isHeaderPair(v)) out[key] = { ...v, value: REDACTED };
      else out[key] = scrubLhr(v, secrets);
    }
    return out;
  }
  return value;
}

/** `{ name: "Cookie", value: "…" }` shaped header entries (DevTools-protocol style). */
function isHeaderPair(v) {
  return (
    v && typeof v === "object" && typeof v.name === "string" && typeof v.value === "string" &&
    SECRET_HEADERS.has(v.name.toLowerCase())
  );
}

const HTML_JSON = /(window\.__LIGHTHOUSE_JSON__\s*=\s*)([\s\S]*?)(;\s*<\/script>)/;

/** JSON for an inline `<script>`, as Lighthouse writes it (`<` and the JS line separators escaped). */
function inlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Rewrites one report file in place (`.json` or `.html`). Throws if a secret is still present afterwards. */
export function scrubReportFile(file, secrets = []) {
  const text = fs.readFileSync(file, "utf8");
  let out = text;
  if (file.endsWith(".json")) {
    out = `${JSON.stringify(scrubLhr(JSON.parse(text), secrets), null, 2)}\n`;
  } else if (file.endsWith(".html")) {
    const m = HTML_JSON.exec(text);
    if (m) out = text.slice(0, m.index) + m[1] + inlineJson(scrubLhr(JSON.parse(m[2]), secrets)) + m[3] + text.slice(m.index + m[0].length);
    out = redactValue(out, secrets);
  }
  if (secrets.some((s) => s && out.includes(s))) throw new Error(`lhci-config: a session value survived the scrub in ${file}`);
  if (/"extraHeaders"\s*:/.test(out)) throw new Error(`lhci-config: extraHeaders survived the scrub in ${file}`);
  fs.writeFileSync(file, out);
  return file;
}

/**
 * Scrubs every `.json` / `.html` file under `dir`; returns the files rewritten.
 * @param {string} dir
 * @param {string[]} [secrets]
 * @returns {string[]}
 */
export function scrubReportDir(dir, secrets = []) {
  /** @type {string[]} */
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...scrubReportDir(abs, secrets));
    else if (/\.(json|html)$/.test(entry.name)) files.push(scrubReportFile(abs, secrets));
  }
  return files;
}

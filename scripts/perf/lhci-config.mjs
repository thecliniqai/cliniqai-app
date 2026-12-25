/**
 * Lighthouse CI run config and report scrub (V2-06 06-07 step 5; PWA-09; threats T-06-12, T-06-13; ruling R-6).
 *
 * Pure functions, no I/O except `scrubReportFile` / `scrubReportDir` (which rewrite the files they are given). Used by
 * tests/e2e/perf/lhci.spec.ts (the `perf-lhci` Playwright project) and proven by tests/ci/lhci-config.spec.ts.
 *
 * - `buildLhciConfig` merges `lighthouserc.base.json` with one run group: loopback URLs only (anything else throws),
 *   Playwright's Chromium, Chrome's host resolver mapping every name except localhost/127.0.0.1 to NOTFOUND (nothing
 *   leaves the machine, Chrome's own background requests included), filesystem upload only, every assertion `warn`
 *   (report-only). `port` is the debugging port of the Chromium the spec started ({@link chromeArgs}) with the role's
 *   cookies in its cookie store; Lighthouse attaches to it. The session never goes through `settings.extraHeaders`:
 *   Chrome sends such a `Cookie` header only while the cookie store is empty for the host, so the app's own Set-Cookie
 *   (`/api/session-status` issues the `clinic_ctx` cookie on load) replaced the whole header, every later request was
 *   signed out, and the page left for /login before or after the measurement ended, by timing (nightly `lhci`).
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

/**
 * The command line of the Chromium the spec starts for one measured page (a fresh profile each): chrome-launcher's
 * defaults that keep the browser quiet, the loopback-only resolver, and a debugging port of Chrome's own choice
 * (written to `<userDataDir>/DevToolsActivePort`).
 * @param {{ userDataDir: string, noSandbox?: boolean }} options
 * @returns {string[]}
 */
export function chromeArgs({ userDataDir, noSandbox = false }) {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    `--host-resolver-rules=${HOST_RESOLVER_RULES}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-component-extensions-with-background-pages",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-hang-monitor",
    "--password-store=basic",
    "--use-mock-keychain",
    ...(noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

/**
 * One LHCI config for a run group.
 * @param {{ urls: string[], chromePath: string, outputDir: string, base: any, port?: number, noSandbox?: boolean }} group
 */
export function buildLhciConfig({ urls, chromePath, outputDir, base, port, noSandbox = false }) {
  if (!base?.ci) throw new Error("lhci-config: base config (lighthouserc.base.json) is required");
  if (!Array.isArray(urls) || urls.length === 0) throw new Error("lhci-config: no URLs");
  if (!chromePath) throw new Error("lhci-config: chromePath is required (Playwright's Chromium)");
  const url = urls.map(assertLoopbackUrl);
  const baseCi = base.ci ?? {};

  const assertions = {};
  for (const [id, value] of Object.entries(baseCi.assert?.assertions ?? {})) {
    const [level, options] = Array.isArray(value) ? value : [value, undefined];
    if (level !== "warn") throw new Error(`lhci-config: assertion ${id} is "${level}"; V2-06 is report-only (warn)`);
    assertions[id] = options ? [level, options] : [level];
  }

  const chromeFlags = [`--host-resolver-rules="${HOST_RESOLVER_RULES}"`];
  if (noSandbox) chromeFlags.push("--no-sandbox");
  const settings = { ...(baseCi.collect?.settings ?? {}), chromeFlags: chromeFlags.join(" ") };
  delete settings.extraHeaders;
  if (port !== undefined) settings.port = port;

  return {
    ci: {
      collect: { ...(baseCi.collect ?? {}), url, chromePath, settings },
      assert: { assertions },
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

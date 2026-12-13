/**
 * Pure helpers of the k6 load test (V2-15 15-05, P1-41, 15-PLAN D-4). No k6 and no Node import: the same file is loaded
 * by k6 (perf/k6/journeys.js) and by Vitest (tests/perf/k6-thresholds.spec.ts). k6's runtime has no `URL`, so URLs are
 * checked with an anchored pattern.
 */

/**
 * http(s) on a loopback host, with an optional port and path; nothing between `//` and the host (no userinfo), nothing
 * after the host but a port or a path. `http://127.0.0.1@example.com` and `http://127.0.0.1.nip.io` do not match.
 */
const LOOPBACK_BASE = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(\/[^\s?#]*)?$/;

/**
 * The base URL the test may load, normalised (no trailing slash). Throws for anything that is not loopback: the load
 * test never targets staging, production or any hosted service (D-4).
 * @param {unknown} raw
 * @returns {string}
 */
export function assertLoopbackBaseUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("k6: BASE_URL is required (the loopback e2e server)");
  const m = LOOPBACK_BASE.exec(raw.trim());
  if (!m) throw new Error(`k6: only a loopback http(s) base URL may be loaded (127.0.0.1, localhost, [::1]); refused ${raw.trim()}`);
  if (m[3] !== undefined && (Number(m[3]) < 1 || Number(m[3]) > 65535)) throw new Error(`k6: bad port in ${raw.trim()}`);
  return raw.trim().replace(/\/+$/, "");
}

/**
 * Every IPv4 address except 127.0.0.0/8, as CIDR blocks: k6's `blacklistIPs` (defence in depth: the script builds every
 * URL from the checked base URL and follows no redirect, and k6 itself refuses any other address).
 */
export const NON_LOOPBACK_IPV4 = [
  "0.0.0.0/2",
  "64.0.0.0/3",
  "96.0.0.0/4",
  "112.0.0.0/5",
  "120.0.0.0/6",
  "124.0.0.0/7",
  "126.0.0.0/8",
  "128.0.0.0/1",
];

/** The journeys every threshold is keyed by (the `journey` tag of each request). */
export const JOURNEYS = ["board", "heartbeat", "check_in", "consult_save", "rx_add", "payment"];

/**
 * k6 `thresholds` from perf/k6/thresholds.json: a p95 per journey on `http_req_duration{journey:<j>}` and at least one
 * request per journey, the failed-request and check rates, and no exhausted data pool. Throws when the file does not have that shape (a load test with a missing
 * threshold would pass vacuously).
 * @param {any} config
 * @returns {Record<string, string[]>}
 */
export function k6Thresholds(config) {
  const p95 = config?.p95Ms;
  if (!p95 || typeof p95 !== "object") throw new Error("k6: thresholds.json has no p95Ms");
  const keys = Object.keys(p95).sort();
  if (keys.join(",") !== [...JOURNEYS].sort().join(",")) {
    throw new Error(`k6: thresholds.json p95Ms must name exactly ${JOURNEYS.join(", ")}`);
  }
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const j of JOURNEYS) {
    const ms = p95[j];
    if (!Number.isInteger(ms) || ms <= 0) throw new Error(`k6: p95Ms.${j} must be a positive integer (ms)`);
    out[`http_req_duration{journey:${j}}`] = [`p(95)<${ms}`];
    // A journey that never ran has an empty p95, which passes; at least one request per journey is required.
    out[`http_reqs{journey:${j}}`] = ["count>0"];
  }
  const failed = config.maxFailedRate;
  const checks = config.minCheckRate;
  if (typeof failed !== "number" || failed < 0 || failed >= 1) throw new Error("k6: maxFailedRate must be in [0, 1)");
  if (typeof checks !== "number" || checks <= 0 || checks > 1) throw new Error("k6: minCheckRate must be in (0, 1]");
  out.http_req_failed = [`rate<${failed}`];
  out.checks = [`rate>${checks}`];
  out.pool_exhausted = ["count==0"];
  return out;
}

/**
 * The value a server action returned, from its React Flight (`text/x-component`) response: rows `<id>:<json>`; row 0 is
 * `{ "a": "$@<n>", … }` naming the row that holds the action's result (or the result inline). Returns `undefined` when the
 * body is not such a response.
 * @param {string} body
 * @returns {unknown}
 */
export function parseActionResult(body) {
  if (typeof body !== "string" || body.length === 0) return undefined;
  /** @type {Map<string, string>} */
  const rows = new Map();
  for (const line of body.split("\n")) {
    const m = /^([0-9a-f]+):(.*)$/.exec(line);
    if (m) rows.set(m[1], m[2]);
  }
  const head = rows.get("0");
  if (head === undefined) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(head);
  } catch {
    return undefined;
  }
  const a = parsed && typeof parsed === "object" ? parsed.a : undefined;
  if (typeof a === "string" && /^\$@[0-9a-f]+$/.test(a)) {
    const ref = rows.get(a.slice(2));
    if (ref === undefined) return undefined;
    try {
      return JSON.parse(ref);
    } catch {
      return undefined;
    }
  }
  return a;
}

/**
 * The body of a server action call: the arguments as JSON, the way React's `encodeReply` sends plain values (a string
 * that starts with `$` is escaped as `$$`).
 * @param {unknown[]} args
 */
export function encodeActionArgs(args) {
  return JSON.stringify(args, (_key, value) => (typeof value === "string" && value.startsWith("$") ? `$${value}` : value));
}

/**
 * A v4 UUID from a random source (k6 has `crypto.randomUUID` only in recent builds; the caller passes a byte source).
 * @param {() => number} randomByte returns an integer 0-255
 */
export function uuidV4(randomByte) {
  const b = Array.from({ length: 16 }, () => randomByte() & 0xff);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A think time in seconds: uniform in [min, max] (the model in thresholds.json). */
export function thinkSeconds(range, random = Math.random) {
  const [min, max] = range;
  return min + (max - min) * random();
}

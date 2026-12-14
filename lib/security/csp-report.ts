/**
 * V2-14 F-1 (P1-18, plan D-4; 14-NOTES D-14a-4): the CSP violation reports the browser posts to `/api/csp-report`, turned
 * into error-sink events (`ops.error_events`, through the same `public.ops_ingest_error` path as server errors).
 *
 * The caller is anonymous and every field of a report is attacker-controlled, so nothing in it is stored as sent. Each
 * violation becomes an event from a closed vocabulary:
 * - `error_name` `csp.<directive>`: the effective (or violated) directive, when it is one of {@link CSP_DIRECTIVES}, else
 *   `csp.other`;
 * - `route_path`: the route PATTERN of the document's path (`/r/<token>` → `/r/[token]`, `/patients/<id>` →
 *   `/patients/[id]`), never the path itself, its query or its fragment; an unparseable document URL stores no route;
 * - `message` `blocked <class>`: a keyword (`inline`, `eval`, `data`, …), `self` for the document's own origin, the origin
 *   of one of the hosts the policy itself names (Supabase, Razorpay, Turnstile), else `cross-origin`: no path, no query;
 * - `error_code` `CSP_VIOLATION`; no frames, no method, no request id; the referrer, the sample, the source file and the
 *   original policy are never read.
 *
 * Pure (no environment, no I/O): the route passes the tier, release and the policy's known origins.
 * tests/security/csp-report.spec.ts, tests/security/csp-report-route.spec.ts.
 */
import type { AppEnv } from "@/lib/env";
import type { ErrorEvent } from "@/lib/observability/error-event";
import { routePatternOfPath } from "@/lib/observability/route-patterns";

/** The most a report request may carry (a Reporting API batch of a few violations is ~2-4 kB with the policy text). */
export const CSP_REPORT_MAX_BYTES = 16 * 1024;
/**
 * The limiter key of a report: its own key space inside `public.token_ip` (30 a minute per address, fail closed), so a
 * page's violation reports never spend the token pages' budget of the same address. HMAC'd by the limiter like any address.
 */
export const CSP_REPORT_RATE_KEY_PREFIX = "csp-report:";
export function cspReportRateKey(address: string): string {
  return `${CSP_REPORT_RATE_KEY_PREFIX}${address}`;
}

/** The most violations taken from one request (a batch beyond is ignored, not refused). */
export const CSP_REPORT_MAX_VIOLATIONS = 10;

/** `report-uri` (`application/csp-report`), the Reporting API (`application/reports+json`) and plain JSON (some browsers). */
export const CSP_REPORT_CONTENT_TYPES = ["application/csp-report", "application/reports+json", "application/json"] as const;

/** The directive names a stored event may carry (CSP3; anything else is `csp.other`). */
export const CSP_DIRECTIVES = [
  "default-src",
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "frame-src",
  "child-src",
  "worker-src",
  "manifest-src",
  "media-src",
  "object-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
  "trusted-types",
  "require-trusted-types-for",
] as const;

/** Keywords a browser reports instead of a URL. */
const BLOCKED_KEYWORDS = new Set(["inline", "eval", "wasm-eval", "trusted-types-policy", "trusted-types-sink", "data", "blob", "self"]);
const DIRECTIVES: ReadonlySet<string> = new Set(CSP_DIRECTIVES);

export const CSP_EVENT_PREFIX = "csp.";
export const CSP_ERROR_CODE = "CSP_VIOLATION";

/** One violation as read from either report format (raw, untrusted strings). */
export interface RawViolation {
  documentUrl: unknown;
  blockedUrl: unknown;
  directive: unknown;
}

/** The content type without parameters, if it is one a report may use. */
export function reportContentType(header: string | null): (typeof CSP_REPORT_CONTENT_TYPES)[number] | null {
  const type = (header ?? "").split(";")[0]!.trim().toLowerCase();
  return (CSP_REPORT_CONTENT_TYPES as readonly string[]).includes(type) ? (type as (typeof CSP_REPORT_CONTENT_TYPES)[number]) : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * The violations of a parsed report body, or `null` when it is neither format. `report-uri`: `{ "csp-report": { … } }`.
 * Reporting API: an array of `{ type: "csp-violation", body: { … } }` (other report types are skipped). At most
 * {@link CSP_REPORT_MAX_VIOLATIONS}.
 */
export function violationsOf(json: unknown): RawViolation[] | null {
  const legacy = record(record(json)?.["csp-report"]);
  if (legacy) {
    return [
      {
        documentUrl: legacy["document-uri"],
        blockedUrl: legacy["blocked-uri"],
        directive: legacy["effective-directive"] ?? legacy["violated-directive"],
      },
    ];
  }
  if (!Array.isArray(json)) return null;
  const out: RawViolation[] = [];
  for (const entry of json) {
    const report = record(entry);
    if (!report) return null;
    if (report.type !== "csp-violation") continue;
    const body = record(report.body);
    if (!body) return null;
    out.push({ documentUrl: body.documentURL ?? report.url, blockedUrl: body.blockedURL, directive: body.effectiveDirective });
    if (out.length >= CSP_REPORT_MAX_VIOLATIONS) break;
  }
  return out;
}

/** `csp.<directive>` for a listed directive (the first word of a violated-directive value), else `csp.other`. */
export function cspEventName(directive: unknown): string {
  const word = typeof directive === "string" ? directive.trim().split(/\s+/)[0]!.toLowerCase() : "";
  return `${CSP_EVENT_PREFIX}${DIRECTIVES.has(word) ? word : "other"}`;
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** The stored route: the pattern of the document's path (never the path, query or fragment); null when unparseable. */
export function cspRoutePattern(documentUrl: unknown): `/${string}` | null {
  const url = parseUrl(documentUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  return routePatternOfPath(url.pathname) as `/${string}`;
}

/**
 * The stored class of the blocked resource: a reported keyword, `self` (the document's origin), one of `knownOrigins`
 * (the hosts the policy names), `cross-origin` for any other URL, `other` for anything else. Never a path or a query.
 */
export function blockedClass(blockedUrl: unknown, documentUrl: unknown, knownOrigins: readonly string[]): string {
  if (typeof blockedUrl !== "string" || blockedUrl.length === 0) return "other";
  const keyword = blockedUrl.trim().toLowerCase();
  if (BLOCKED_KEYWORDS.has(keyword)) return keyword;
  const url = parseUrl(blockedUrl);
  if (!url) return "other";
  if (url.protocol === "data:") return "data";
  if (url.protocol === "blob:") return "blob";
  if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "wss:" && url.protocol !== "ws:") return "other";
  const doc = parseUrl(documentUrl);
  if (doc && doc.origin === url.origin) return "self";
  return knownOrigins.includes(url.origin) ? url.origin : "cross-origin";
}

export interface CspEventMeta {
  environment: AppEnv;
  release: string | null;
  /** Origins the policy itself names (stored as themselves; every other cross-origin URL is `cross-origin`). */
  knownOrigins: readonly string[];
}

/** The stored event for one violation. Never throws. */
export function buildCspViolationEvent(violation: RawViolation, meta: CspEventMeta): ErrorEvent {
  return {
    environment: meta.environment,
    release: meta.release && /^[0-9a-f]{7,40}$/.test(meta.release) ? meta.release : null,
    route_path: cspRoutePattern(violation.documentUrl),
    route_type: "render",
    method: null,
    error_name: cspEventName(violation.directive),
    error_code: CSP_ERROR_CODE,
    digest: null,
    message: `blocked ${blockedClass(violation.blockedUrl, violation.documentUrl, meta.knownOrigins)}`,
    frames: [],
    request_id: null,
  };
}

/**
 * Per server instance and UTC day: at most {@link CSP_KEYS_PER_DAY} distinct events go to the sink, and a key sent within
 * {@link CSP_REPEAT_WINDOW_MS} is not sent again (the sink counts repeats by the day anyway). Anonymous reports can then
 * use at most this many of the database's shared daily new-fingerprint cap (500) per instance; the per-address limiter
 * (`public.token_ip`) bounds the request rate.
 */
export const CSP_KEYS_PER_DAY = 50;
export const CSP_REPEAT_WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;
let cspDay = -1;
const cspKeys = new Map<string, number>();

/** Clears the per-instance state (tests). */
export function resetCspReportState(): void {
  cspDay = -1;
  cspKeys.clear();
}

/** Whether to send `event` to the sink now (and records it). */
export function admitCspEvent(event: ErrorEvent, now: number = Date.now()): boolean {
  const day = Math.floor(now / DAY_MS);
  if (day !== cspDay) {
    cspDay = day;
    cspKeys.clear();
  }
  const key = `${event.route_path ?? "-"}|${event.error_name}|${event.message}`;
  const last = cspKeys.get(key);
  if (last !== undefined) {
    if (now - last < CSP_REPEAT_WINDOW_MS) return false;
    cspKeys.set(key, now);
    return true;
  }
  if (cspKeys.size >= CSP_KEYS_PER_DAY) return false;
  cspKeys.set(key, now);
  return true;
}

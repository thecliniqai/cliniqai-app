/**
 * V2-14 F-1 (P1-18, plan D-4): `POST /api/csp-report` against the live local stack's error sink and limiter.
 *
 * - A report (either format) is one `ops.error_events` row in the closed vocabulary: `csp.<directive>`, the route PATTERN
 *   of the document, `blocked <class>`, `CSP_VIOLATION`; the document's path segment, its query, the blocked URL's path
 *   and query and the referrer appear in no column of any row.
 * - Limiter: `public.token_ip` per address in its own key space; 30 reports a minute pass, the 31st in the window is 429
 *   with the fixed body and stores nothing; the same address's token-page bucket is not touched.
 * - Wrong content type, malformed JSON, an unknown shape and an oversize body are refused and store nothing.
 * Synthetic URLs and documentation addresses only. Rows written: `csp.%` of the `test` tier, deleted before and after.
 */
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { RATE_LIMITED_BODY } from "@/lib/rate-limit/limit";
import { resetSinkFloodState } from "@/lib/observability/sink";
import { cspReportRateKey, resetCspReportState } from "@/lib/security/csp-report";
import { POST } from "@/app/api/csp-report/route";
import { LOCAL_ERROR_INGEST_KEY } from "../setup/test-env";
import { psql } from "../helpers/sql";
import { awaitWindowRoom, clearBucket, localIpRateLimitKey, uniqueSyntheticIp } from "../helpers/rate-limit";

const TAG = Array.from(randomBytes(10), (b) => String.fromCharCode(97 + (b % 26))).join("");
const CLEAN = "environment = 'test' and error_name like 'csp.%'";
const APP = "http://localhost:3000";

interface Row {
  error_name: string;
  route_path: string | null;
  route_type: string | null;
  error_code: string | null;
  message: string;
  frames: string[];
  method: string | null;
  request_id: string | null;
}

function rows(): Row[] {
  const lines = psql(`select coalesce(json_agg(e order by e.error_name, e.route_path), '[]'::json) from (
    select error_name, route_path, route_type, error_code, message, frames, method, request_id from ops.error_events where ${CLEAN}) e`);
  return JSON.parse(lines.join("\n")) as Row[];
}

/** Every stored error row of the test tier as text: the secret parts of a report must be in none of them. */
function allRowText(): string {
  return psql(`select coalesce(string_agg(row_to_json(e)::text, E'\\n'), '') from ops.error_events e where environment = 'test'`).join("\n");
}

function post(body: string, ip: string, contentType = "application/csp-report"): Promise<Response> {
  return POST(new NextRequest(`${APP}/api/csp-report`, { method: "POST", headers: { "content-type": contentType, "x-forwarded-for": ip }, body }));
}

const legacy = (doc: string, blocked: string, directive: string) =>
  JSON.stringify({
    "csp-report": {
      "document-uri": doc,
      referrer: `https://referrer.example/from/${TAG}?ref=${TAG}`,
      "violated-directive": directive,
      "effective-directive": directive,
      "original-policy": `script-src 'nonce-${TAG}'`,
      "blocked-uri": blocked,
      "script-sample": `alert('${TAG}')`,
      "source-file": `${APP}/x/${TAG}.js?v=${TAG}`,
    },
  });

beforeEach(() => {
  psql(`delete from ops.error_events where ${CLEAN}`);
  resetSinkFloodState();
  resetCspReportState();
  vi.stubEnv("ERROR_INGEST_KEY", LOCAL_ERROR_INGEST_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  psql(`delete from ops.error_events where ${CLEAN}`);
});

describe("POST /api/csp-report → ops.error_events", () => {
  it("a report-uri report is stored as directive, route pattern and blocked class: no path, query, referrer or sample", async () => {
    const res = await post(legacy(`${APP}/r/${TAG}token?token=${TAG}#${TAG}`, `https://evil.example/p/${TAG}?q=${TAG}`, "script-src-elem"), uniqueSyntheticIp());
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(rows()).toEqual([
      {
        error_name: "csp.script-src-elem",
        route_path: "/r/[token]",
        route_type: "render",
        error_code: "CSP_VIOLATION",
        message: "blocked cross-origin",
        frames: [],
        method: null,
        request_id: null,
      },
    ]);
    expect(allRowText()).not.toContain(TAG);
  });

  it("a Reporting API batch is stored the same way; an inline block and a known host keep only their class or origin", async () => {
    const doc = `${APP}/patients/${TAG}?q=${TAG}`;
    const batch = [
      { type: "csp-violation", url: doc, body: { documentURL: doc, blockedURL: "inline", effectiveDirective: "script-src-elem", sample: TAG } },
      { type: "csp-violation", url: doc, body: { documentURL: doc, blockedURL: `https://challenges.cloudflare.com/x/${TAG}?k=${TAG}`, effectiveDirective: "frame-src" } },
      { type: "deprecation", url: doc, body: { message: TAG } },
    ];
    const res = await post(JSON.stringify(batch), uniqueSyntheticIp(), "application/reports+json");
    expect(res.status).toBe(204);
    expect(rows().map((r) => [r.error_name, r.route_path, r.message])).toEqual([
      ["csp.frame-src", "/patients/[id]", "blocked https://challenges.cloudflare.com"],
      ["csp.script-src-elem", "/patients/[id]", "blocked inline"],
    ]);
    expect(allRowText()).not.toContain(TAG);
  });

  it("refusals store nothing and echo nothing: wrong type 415, malformed 400, unknown shape 400, oversize 413", async () => {
    const ip = uniqueSyntheticIp();
    const good = legacy(`${APP}/today`, "inline", "script-src-elem");
    const cases: Array<[string, string, number]> = [
      [good, "text/plain", 415],
      [`{"csp-report": ${TAG}`, "application/csp-report", 400],
      [JSON.stringify({ other: TAG }), "application/json", 400],
      [JSON.stringify([{ type: "csp-violation", body: TAG }]), "application/reports+json", 400],
      [JSON.stringify({ "csp-report": { pad: TAG.repeat(2000) } }), "application/csp-report", 413],
    ];
    for (const [body, type, status] of cases) {
      const res = await post(body, ip, type);
      expect(res.status, `${type} ${body.slice(0, 30)}`).toBe(status);
      expect(await res.text()).not.toContain(TAG);
    }
    expect(rows()).toEqual([]);
  });

  it("30 reports a minute per address pass; the 31st is 429 with the fixed body and stores nothing; token pages keep their budget", async () => {
    await awaitWindowRoom(60, 20);
    const ip = uniqueSyntheticIp();
    try {
      for (let i = 0; i < 30; i++) {
        expect((await post(legacy(`${APP}/today`, "inline", "script-src-elem"), ip)).status, `report ${i + 1}`).toBe(204);
      }
      const refused = await post(legacy(`${APP}/settings`, "eval", "font-src"), ip);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual(RATE_LIMITED_BODY);
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(rows().map((r) => r.error_name)).toEqual(["csp.script-src-elem"]);
      // The address's own public.token_ip bucket (token pages and routes) was never counted.
      const plain = psql(`select count(*) from private.rate_limit_buckets where bucket = 'public.token_ip'
        and key_hash = private.rate_limit_key_hash('public.token_ip', '${localIpRateLimitKey(ip)}')`);
      expect(plain).toEqual(["0"]);
      // Another address is not limited.
      expect((await post(legacy(`${APP}/today`, "inline", "script-src-elem"), uniqueSyntheticIp())).status).toBe(204);
    } finally {
      clearBucket("public.token_ip", cspReportRateKey(ip));
    }
    // awaitWindowRoom may wait 20 s for a fresh minute: the lane's 20 s default timed out there (run 51770254807).
  }, 60_000);
});

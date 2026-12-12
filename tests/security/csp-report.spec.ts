/**
 * V2-14 F-1: the pure half of the CSP report endpoint (lib/security/csp-report.ts): what a report may become. The route
 * against the live sink and limiter is tests/security/csp-report-route.spec.ts; its guard legs are guard-routes.spec.ts.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  admitCspEvent,
  blockedClass,
  buildCspViolationEvent,
  CSP_KEYS_PER_DAY,
  CSP_REPEAT_WINDOW_MS,
  cspEventName,
  cspRoutePattern,
  reportContentType,
  resetCspReportState,
  violationsOf,
} from "@/lib/security/csp-report";

const DOC = "https://app.example.test/r/secret-token-value?token=abc#frag";
const KNOWN = ["https://checkout.razorpay.com", "https://challenges.cloudflare.com"];

describe("csp report parsing", () => {
  it("content types: the two report formats and JSON, parameters ignored; anything else refused", () => {
    expect(reportContentType("application/csp-report")).toBe("application/csp-report");
    expect(reportContentType("Application/Reports+JSON; charset=utf-8")).toBe("application/reports+json");
    expect(reportContentType("application/json")).toBe("application/json");
    for (const bad of [null, "", "text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) expect(reportContentType(bad)).toBeNull();
  });

  it("violationsOf: report-uri and Reporting API bodies; other report types skipped; unknown shapes null; at most 10", () => {
    expect(violationsOf({ "csp-report": { "document-uri": DOC, "blocked-uri": "inline", "violated-directive": "script-src-elem 'self'" } })).toEqual([
      { documentUrl: DOC, blockedUrl: "inline", directive: "script-src-elem 'self'" },
    ]);
    const one = { type: "csp-violation", url: DOC, body: { documentURL: DOC, blockedURL: "eval", effectiveDirective: "script-src" } };
    expect(violationsOf([one, { type: "deprecation", body: {} }])).toEqual([{ documentUrl: DOC, blockedUrl: "eval", directive: "script-src" }]);
    expect(violationsOf(Array.from({ length: 50 }, () => one))).toHaveLength(10);
    for (const bad of [null, 1, "x", {}, { "csp-report": "x" }, [1], [{ type: "csp-violation", body: "x" }]]) expect(violationsOf(bad)).toBeNull();
  });
});

describe("the stored event: a closed vocabulary", () => {
  it("directive: listed names (first word of a violated-directive) else csp.other", () => {
    expect(cspEventName("script-src-elem")).toBe("csp.script-src-elem");
    expect(cspEventName("img-src https://x.example")).toBe("csp.img-src");
    for (const bad of [undefined, 3, "", "evil-src", "script-src-elem<script>", "a".repeat(500)]) expect(cspEventName(bad)).toBe("csp.other");
  });

  it("route: the pattern of the document path, never the path, query or fragment; non-http(s) or junk stores none", () => {
    expect(cspRoutePattern(DOC)).toBe("/r/[token]");
    expect(cspRoutePattern("https://app.example.test/patients/9876543210?q=x")).toBe("/patients/[id]");
    expect(cspRoutePattern("https://app.example.test/nowhere/at/all")).toBe("/_not-found");
    for (const bad of [undefined, "", "not a url", "javascript:alert(1)", "data:text/html,x"]) expect(cspRoutePattern(bad)).toBeNull();
  });

  it("blocked: keyword, self, a host the policy names (origin only), else cross-origin; never a path or query", () => {
    expect(blockedClass("inline", DOC, KNOWN)).toBe("inline");
    expect(blockedClass("EVAL", DOC, KNOWN)).toBe("eval");
    expect(blockedClass("data:image/png;base64,AAAA", DOC, KNOWN)).toBe("data");
    expect(blockedClass("blob:https://app.example.test/1", DOC, KNOWN)).toBe("blob");
    expect(blockedClass("https://app.example.test/x?y=z", DOC, KNOWN)).toBe("self");
    expect(blockedClass("https://checkout.razorpay.com/v1/checkout.js?k=1", DOC, KNOWN)).toBe("https://checkout.razorpay.com");
    expect(blockedClass("https://evil.example/9876543210?phone=9876543210", DOC, KNOWN)).toBe("cross-origin");
    for (const bad of [undefined, "", "not a url", "javascript:alert(1)", "chrome-extension://abc/x.js"]) expect(blockedClass(bad, DOC, KNOWN)).toBe("other");
  });

  it("buildCspViolationEvent: no frames, method or request id; a fixed code; the release only when hash-shaped", () => {
    const event = buildCspViolationEvent(
      { documentUrl: DOC, blockedUrl: "https://evil.example/p?q=1", directive: "connect-src" },
      { environment: "test", release: "not-a-sha", knownOrigins: KNOWN },
    );
    expect(event).toEqual({
      environment: "test",
      release: null,
      route_path: "/r/[token]",
      route_type: "render",
      method: null,
      error_name: "csp.connect-src",
      error_code: "CSP_VIOLATION",
      digest: null,
      message: "blocked cross-origin",
      frames: [],
      request_id: null,
    });
    expect(JSON.stringify(event)).not.toMatch(/secret-token-value|token=abc|frag|\/p\?q/);
  });
});

describe("admitCspEvent: per-instance bound", () => {
  beforeEach(() => resetCspReportState());
  const ev = (i: number) =>
    buildCspViolationEvent({ documentUrl: `https://a.example.test/today`, blockedUrl: "inline", directive: i % 2 ? "img-src" : "script-src" }, { environment: "test", release: null, knownOrigins: [] });

  it("a repeat within a minute is dropped, after a minute it passes", () => {
    const now = 1_800_000_000_000;
    expect(admitCspEvent(ev(0), now)).toBe(true);
    expect(admitCspEvent(ev(0), now + 1000)).toBe(false);
    expect(admitCspEvent(ev(0), now + CSP_REPEAT_WINDOW_MS)).toBe(true);
  });

  it(`at most ${CSP_KEYS_PER_DAY} distinct keys a day; a new day starts again`, () => {
    const now = 1_800_000_000_000;
    const distinct = (n: number) => ({ ...ev(0), message: `blocked k${n}` });
    for (let i = 0; i < CSP_KEYS_PER_DAY; i++) expect(admitCspEvent(distinct(i), now)).toBe(true);
    expect(admitCspEvent(distinct(999), now)).toBe(false);
    expect(admitCspEvent(distinct(999), now + 86_400_000)).toBe(true);
  });
});

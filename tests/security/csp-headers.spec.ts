/**
 * V2-14 14-01 (P1-18, plan D-4): the page security headers (lib/security/headers.ts) and their use by `proxy.ts`. No
 * database: the requests below carry no session, so the proxy decides without calling Supabase Auth.
 *
 * The browser half (scripts carry the nonce, an injected inline script is blocked, the PR lane runs with zero violations)
 * is tests/e2e/security/csp.spec.ts and the violation check in tests/e2e/fixtures.ts.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import nextConfig from "@/next.config";
import { proxy } from "@/proxy";
import { SERVER_ROUTE_PATTERNS } from "@/lib/observability/server-routes";
import { contentSecurityPolicy, isPagePath, newNonce, pageSecurityHeaders } from "@/lib/security/headers";
import { ROUTE_GUARDS } from "./guard-manifest";
import { uniqueSyntheticIp } from "../helpers/rate-limit";

const SUPABASE = "https://abcdefgh.supabase.co";

function directive(policy: string, name: string): string[] | undefined {
  const found = policy
    .split(";")
    .map((d) => d.trim().split(/\s+/))
    .find(([n]) => n === name);
  return found?.slice(1);
}

describe("contentSecurityPolicy", () => {
  const policy = contentSecurityPolicy({ nonce: "bm9uY2U=", pathname: "/today", supabaseUrl: SUPABASE });

  it("scripts: the nonce and strict-dynamic, never unsafe-inline or unsafe-eval in a build", () => {
    expect(directive(policy, "script-src")).toEqual(["'self'", "'nonce-bm9uY2U='", "'strict-dynamic'"]);
    expect(policy).not.toContain("unsafe-eval");
    expect(directive(policy, "script-src")).not.toContain("'unsafe-inline'");
  });

  it("only next dev adds unsafe-eval", () => {
    const dev = contentSecurityPolicy({ nonce: "x", pathname: "/today", supabaseUrl: SUPABASE, dev: true });
    expect(directive(dev, "script-src")).toContain("'unsafe-eval'");
  });

  it("V2-14 F-1: violations are reported to /api/csp-report (report-uri) and the csp Reporting-Endpoints group (report-to)", () => {
    expect(directive(policy, "report-uri")).toEqual(["/api/csp-report"]);
    expect(directive(policy, "report-to")).toEqual(["csp"]);
    expect(pageSecurityHeaders({ nonce: "x", pathname: "/today", supabaseUrl: SUPABASE })["reporting-endpoints"]).toBe('csp="/api/csp-report"');
  });

  it("locks down plugins, base, framing, workers and the manifest", () => {
    expect(directive(policy, "object-src")).toEqual(["'none'"]);
    expect(directive(policy, "base-uri")).toEqual(["'none'"]);
    expect(directive(policy, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(policy, "form-action")).toEqual(["'self'"]);
    expect(directive(policy, "worker-src")).toEqual(["'self'"]);
    expect(directive(policy, "manifest-src")).toEqual(["'self'"]);
    expect(directive(policy, "default-src")).toEqual(["'self'"]);
  });

  it("allows the Supabase origin over https and Realtime over wss, and Turnstile frames", () => {
    expect(directive(policy, "connect-src")).toEqual(["'self'", SUPABASE, "wss://abcdefgh.supabase.co"]);
    expect(directive(policy, "img-src")).toContain(SUPABASE);
    expect(directive(policy, "frame-src")).toEqual(expect.arrayContaining([SUPABASE, "https://challenges.cloudflare.com"]));
  });

  it("the loopback stack maps to http and ws", () => {
    const local = contentSecurityPolicy({ nonce: "x", pathname: "/login", supabaseUrl: "http://127.0.0.1:54321" });
    expect(directive(local, "connect-src")).toEqual(["'self'", "http://127.0.0.1:54321", "ws://127.0.0.1:54321"]);
  });

  it("an unusable Supabase URL adds no source (fails closed)", () => {
    for (const bad of ["", "not a url", "javascript:alert(1)", "ftp://x.example.test"]) {
      const p = contentSecurityPolicy({ nonce: "x", pathname: "/today", supabaseUrl: bad });
      expect(directive(p, "connect-src")).toEqual(["'self'"]);
    }
  });

  it("Razorpay only on the billing pages", () => {
    expect(policy).not.toContain("razorpay");
    for (const path of ["/onboarding/billing", "/settings/billing", "/settings/plan", "/billing/locked", "/billing/locked/staff"]) {
      const p = contentSecurityPolicy({ nonce: "x", pathname: path, supabaseUrl: SUPABASE });
      expect(directive(p, "connect-src"), path).toEqual(expect.arrayContaining(["https://api.razorpay.com", "https://lumberjack.razorpay.com"]));
      expect(directive(p, "frame-src"), path).toContain("https://api.razorpay.com");
    }
    const lookalike = contentSecurityPolicy({ nonce: "x", pathname: "/settings/billing-export", supabaseUrl: SUPABASE });
    expect(lookalike).not.toContain("razorpay");
  });
});

describe("pageSecurityHeaders", () => {
  const base = { nonce: "x", supabaseUrl: SUPABASE };

  it("default page: strict-origin referrer, same-origin COOP, no camera, DENY framing, no extra cache header", () => {
    const h = pageSecurityHeaders({ ...base, pathname: "/today" });
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["cross-origin-opener-policy"]).toBe("same-origin");
    expect(h["permissions-policy"]).toBe('camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["cache-control"]).toBeUndefined();
  });

  it("token, patient and onboarding pages send no referrer; token pages are never stored", () => {
    for (const path of ["/r/abc", "/reschedule/abc", "/join", "/reports/view"]) {
      const h = pageSecurityHeaders({ ...base, pathname: path });
      expect(h["referrer-policy"], path).toBe("no-referrer");
      expect(h["cache-control"], path).toContain("no-store");
    }
    for (const path of ["/patients", "/patients/1", "/consultation/1", "/visits", "/onboarding/billing", "/clinic/new"]) {
      expect(pageSecurityHeaders({ ...base, pathname: path })["referrer-policy"], path).toBe("no-referrer");
    }
    expect(pageSecurityHeaders({ ...base, pathname: "/joined-later" })["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  });

  it("the camera only on the report-upload pages; payment and popups only on billing pages", () => {
    expect(pageSecurityHeaders({ ...base, pathname: "/consultation/1" })["permissions-policy"]).toContain("camera=(self)");
    expect(pageSecurityHeaders({ ...base, pathname: "/patients/1" })["permissions-policy"]).toContain("camera=(self)");
    expect(pageSecurityHeaders({ ...base, pathname: "/patients" })["permissions-policy"]).toContain("camera=()");
    const billing = pageSecurityHeaders({ ...base, pathname: "/settings/billing" });
    expect(billing["permissions-policy"]).toContain('payment=(self "https://api.razorpay.com")');
    expect(billing["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
  });

  it("isPagePath: /api and the worker script are not pages; their case variants are (Next serves them as HTML pages)", () => {
    expect(isPagePath("/api/health")).toBe(false);
    expect(isPagePath("/sw.js")).toBe(false);
    expect(isPagePath("/API/v1/x")).toBe(true);
    expect(isPagePath("/SW.JS")).toBe(true);
    expect(isPagePath("/apix")).toBe(true);
    expect(isPagePath("/login")).toBe(true);
  });

  it("newNonce: 128 random bits, base64, different every call", () => {
    const seen = new Set(Array.from({ length: 50 }, () => newNonce()));
    expect(seen.size).toBe(50);
    for (const n of seen) expect(Buffer.from(n, "base64")).toHaveLength(16);
  });
});

describe("proxy.ts applies the headers", () => {
  const forged = "Zm9yZ2Vk";

  it("a page response and its forwarded request carry the same fresh policy; a forged inbound policy or nonce is dropped", async () => {
    const request = new NextRequest("http://127.0.0.1:3000/login", {
      headers: { "content-security-policy": `script-src 'nonce-${forged}'`, "x-nonce": forged },
    });
    const response = await proxy(request);
    const policy = response.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("'strict-dynamic'");
    expect(policy).not.toContain(forged);
    // NextResponse.next({ request: { headers } }) forwards the request headers as x-middleware-request-*.
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(policy);
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
    expect(response.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");

    const again = await proxy(new NextRequest("http://127.0.0.1:3000/login"));
    expect(again.headers.get("content-security-policy")).not.toBe(policy);
  });

  it("the sign-in redirect of a protected page carries the policy too", async () => {
    const response = await proxy(new NextRequest("http://127.0.0.1:3000/today"));
    expect(response.status).toBe(307);
    expect(response.headers.get("content-security-policy")).toContain("'strict-dynamic'");
  });

  it("route handlers and the worker script get no page policy, and a forged policy never reaches them", async () => {
    for (const path of ["/api/health", "/sw.js"]) {
      const response = await proxy(
        new NextRequest(`http://127.0.0.1:3000${path}`, { headers: { "content-security-policy": `script-src 'nonce-${forged}'` } }),
      );
      expect(response.headers.get("content-security-policy"), path).toBeNull();
      expect(response.headers.get("x-middleware-request-content-security-policy"), path).toBeNull();
    }
  });
});

/**
 * V2-14 F-5 (14-NOTES L6, L11; inherited "/SW.JS header quirk"): the header contract over EVERY route the guard manifest
 * lists (generated from the manifest, never typed by hand), every page pattern of the app (generated route list) and the
 * case variants of both. A route handler gets no page policy and no forged one; its static headers come from next.config.ts;
 * a page (and any case variant of a route, which Next serves as an HTML page) gets the full page set.
 */
const FORGED = "Zm9yZ2Vk";
const SYNTHETIC_SEGMENT = "f5synthetic000000000000000000001";

/** A concrete path for a route pattern or manifest file (`app/api/r/[token]/route.ts` → `/api/r/<synthetic>`). */
function concretePath(pattern: string): string {
  return pattern
    .split("/")
    .filter((seg) => !/^\(.+\)$/.test(seg) && !seg.startsWith("@"))
    .map((seg) => (seg.startsWith("[") ? SYNTHETIC_SEGMENT : seg))
    .join("/") || "/";
}

function manifestRoutes(): Array<{ key: string; path: string; method: string }> {
  return Object.keys(ROUTE_GUARDS).map((key) => {
    const [file, method] = key.split("#");
    return { key, method: method!, path: concretePath("/" + file!.replace(/^app\//, "").replace(/\/route\.ts$/, "")) };
  });
}

async function proxied(path: string, method = "GET"): Promise<Response> {
  return proxy(
    new NextRequest(`http://127.0.0.1:3000${path}`, {
      method,
      headers: { "content-security-policy": `script-src 'nonce-${FORGED}'`, "x-nonce": FORGED, "x-forwarded-for": uniqueSyntheticIp() },
    }),
  );
}

/** The static next.config.ts headers whose `source` covers `path` (only the source shapes the config uses). */
async function staticHeaders(path: string): Promise<Record<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const out: Record<string, string> = {};
  for (const rule of rules) {
    const src = rule.source;
    const covered = src.endsWith("/:path*") ? path === src.slice(0, -7) || path.startsWith(src.slice(0, -6)) || src === "/:path*" : path === src;
    if (covered) for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
  }
  return out;
}

function expectPagePolicy(res: Response, label: string): void {
  const policy = res.headers.get("content-security-policy") ?? "";
  expect(policy, label).toContain("'strict-dynamic'");
  expect(policy, label).not.toContain(FORGED);
  expect(directive(policy, "report-uri"), label).toEqual(["/api/csp-report"]);
  expect(res.headers.get("reporting-endpoints"), label).toBe('csp="/api/csp-report"');
  expect(res.headers.get("x-frame-options"), label).toBe("DENY");
  expect(res.headers.get("permissions-policy"), label).toContain("microphone=()");
  expect(res.headers.get("cross-origin-opener-policy"), label).toMatch(/^same-origin/);
  expect(res.headers.get("referrer-policy"), label).toMatch(/^(no-referrer|strict-origin-when-cross-origin)$/);
}

describe("F-5: headers over every guard-manifest route and every page", () => {
  const routes = manifestRoutes();

  it("the route list is the manifest's (every inventoried route method)", () => {
    expect(routes.length).toBe(Object.keys(ROUTE_GUARDS).length);
    expect(routes.length).toBeGreaterThan(40);
  });

  const apiRoutes = routes.filter((r) => r.path.startsWith("/api/"));
  const otherRoutes = routes.filter((r) => !r.path.startsWith("/api/"));

  it("route handlers outside /api are exactly the worker script and the sign-out form POST", () => {
    expect([...new Set(otherRoutes.map((r) => r.path))].sort()).toEqual(["/auth/signout", "/sw.js"]);
  });

  it("the sign-out route answers with the page set (a redirect or 403, never JSON or a PDF), the forged policy dropped", async () => {
    expectPagePolicy(await proxied("/auth/signout", "POST"), "/auth/signout");
  });

  it.each(apiRoutes.map((r) => [r.key, r] as const))("route %s: no page policy, the forged one dropped, static /api headers", async (_k, r) => {
    const res = await proxied(r.path, r.method);
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-nonce")).toBeNull();
    expect(res.headers.get("reporting-endpoints")).toBeNull();
    const fixed = await staticHeaders(r.path);
    expect(fixed["strict-transport-security"]).toBe("max-age=63072000; includeSubDomains; preload");
    expect(fixed["x-content-type-options"]).toBe("nosniff");
    expect(fixed["x-frame-options"]).toBe("SAMEORIGIN");
  });

  it.each(routes.map((r) => [r.key, r] as const))("route %s, upper-case variant: an HTML page, so the full page set", async (_k, r) => {
    const upper = r.path.toUpperCase();
    expect(isPagePath(upper)).toBe(true);
    const res = await proxied(upper);
    // PO-16 / AR2-H2: the v1 switch check runs on the normalised path, so `/API/V1/...` is the proxy's own empty 404 (no
    // document, nothing to protect); every other variant is an HTML page (sign-in redirect or 404) with the page set.
    if (res.status === 404 && (await res.text()) === "") {
      expect(r.path.startsWith("/api/v1"), upper).toBe(true);
      return;
    }
    expectPagePolicy(res, upper);
  });

  const handlerPaths = new Set(routes.map((r) => r.path));
  const pages = (SERVER_ROUTE_PATTERNS as readonly string[]).filter((p) => !handlerPaths.has(concretePath(p)));

  it("covers every page pattern of the app", () => {
    expect(pages.length).toBeGreaterThan(30);
  });

  it.each(pages)("page %s and its upper-case variant: the full page set with a fresh nonce", async (pattern) => {
    const path = concretePath(pattern);
    for (const variant of [path, path.toUpperCase()]) {
      expectPagePolicy(await proxied(variant), variant);
    }
    const fixed = await staticHeaders(path);
    expect(fixed["x-content-type-options"]).toBe("nosniff");
  });

  it("the worker script and its case variant: /sw.js keeps its own script policy, /SW.JS is a page", async () => {
    const sw = await proxied("/sw.js");
    expect(sw.headers.get("content-security-policy")).toBeNull();
    expect((await staticHeaders("/sw.js"))["content-security-policy"]).toBe("default-src 'self'; script-src 'self'");
    expectPagePolicy(await proxied("/SW.JS"), "/SW.JS");
    expectPagePolicy(await proxied("/Sw.Js"), "/Sw.Js");
  });
});

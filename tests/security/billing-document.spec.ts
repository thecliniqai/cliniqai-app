/**
 * Billing pages always load their own document (lib/security/billing-document.ts): a client-router fetch of a billing
 * page from a non-billing page gets an empty non-RSC answer from proxy.ts, which the Next.js router turns into a full
 * page load, so the Razorpay CSP, COOP and Permissions-Policy of the billing page apply. No database: the requests below
 * carry no session, so the proxy decides without calling Supabase Auth.
 *
 * The browser half (a soft navigation lands in a document whose CSP allows Razorpay) is
 * tests/e2e/security/billing-document.spec.ts.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import {
  BILLING_RELOAD_KEY,
  claimBillingReload,
  clearBillingReload,
  documentNeedsBillingReload,
  isRouterFetch,
  mustLoadBillingDocument,
  refererIsSameHostBillingPage,
  type ReloadMarkStore,
} from "@/lib/security/billing-document";

const BILLING = ["/onboarding/billing", "/settings/billing", "/settings/plan", "/billing/locked", "/billing/locked/staff"];
const ORIGIN = "http://127.0.0.1:3000";

/** What the browser sends for an App Router navigation fetch made on `from`. */
function routerFetch(from: string | null, extra: Record<string, string> = {}): Headers {
  const headers = new Headers({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", accept: "*/*", ...extra });
  if (from !== null) headers.set("next-url", from);
  return headers;
}

const documentLoad = () =>
  new Headers({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml,*/*;q=0.8" });

describe("isRouterFetch", () => {
  it("a fetch() (Sec-Fetch-Dest: empty) or a request carrying Next-Url; never a document load or a bare client", () => {
    expect(isRouterFetch(routerFetch("/today"))).toBe(true);
    expect(isRouterFetch(routerFetch(null))).toBe(true);
    // A browser without Fetch Metadata still sends Next-Url on a navigation fetch; so does the Server Action redirect fetch.
    expect(isRouterFetch(new Headers({ "next-url": "/clinic/new" }))).toBe(true);
    expect(isRouterFetch(documentLoad())).toBe(false);
    expect(isRouterFetch(new Headers({ accept: "*/*" }))).toBe(false);
    expect(isRouterFetch(new Headers({ "sec-fetch-dest": "iframe" }))).toBe(false);
  });
});

describe("mustLoadBillingDocument", () => {
  it("a router fetch of every billing page from a non-billing page (or from nowhere: a prefetch) must become a document load", () => {
    for (const pathname of BILLING) {
      for (const from of ["/clinic/new", "/signup", "/today", "/login", "/settings/clinic", "/", null]) {
        expect(mustLoadBillingDocument({ method: "GET", pathname, headers: routerFetch(from) }), `${from} → ${pathname}`).toBe(true);
      }
    }
  });

  it("a router fetch made on a billing page passes (its own refresh, a move between billing pages): the document has the policy", () => {
    for (const pathname of BILLING) {
      for (const from of BILLING) {
        expect(mustLoadBillingDocument({ method: "GET", pathname, headers: routerFetch(from) }), `${from} → ${pathname}`).toBe(false);
      }
    }
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: routerFetch("/settings/plan?tab=x") })).toBe(false);
  });

  it("never touches a document load, a non-GET (Server Action POST), a non-billing target or a bare client", () => {
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/onboarding/billing", headers: documentLoad() })).toBe(false);
    expect(mustLoadBillingDocument({ method: "POST", pathname: "/onboarding/billing", headers: routerFetch("/clinic/new", { "next-action": "abc" }) })).toBe(false);
    expect(mustLoadBillingDocument({ method: "HEAD", pathname: "/settings/plan", headers: routerFetch("/today") })).toBe(false);
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/today", headers: routerFetch("/settings/plan") })).toBe(false);
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/billing-export", headers: routerFetch("/today") })).toBe(false);
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: new Headers({ accept: "*/*" }) })).toBe(false);
  });

  it("a Next-Url that only looks like a billing page does not pass", () => {
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: routerFetch("/settings/planner") })).toBe(true);
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: routerFetch("") })).toBe(true);
  });
});

/** CLQ-30: what the browser sends for `router.refresh()` made on `page`: a fetch() with no Next-Url and the page as Referer. */
function refreshFetch(page: string, host = "127.0.0.1:3000"): Headers {
  return new Headers({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", accept: "*/*", host, referer: `${ORIGIN}${page}` });
}

describe("CLQ-30: a billing page's own router.refresh() (no Next-Url; Referer names the page)", () => {
  it("passes on every billing page, and from one billing page to another", () => {
    for (const pathname of BILLING) {
      for (const from of BILLING) {
        expect(mustLoadBillingDocument({ method: "GET", pathname, headers: refreshFetch(from) }), `${from} → ${pathname}`).toBe(false);
      }
      expect(mustLoadBillingDocument({ method: "GET", pathname, headers: refreshFetch(`${pathname}?tab=x#y`) })).toBe(false);
    }
  });

  it("a fetch made on a non-billing page (a soft navigation or prefetch into billing) still loads the document", () => {
    for (const pathname of BILLING) {
      for (const from of ["/today", "/clinic/new", "/login", "/settings/clinic", "/settings/planner", "/"]) {
        expect(mustLoadBillingDocument({ method: "GET", pathname, headers: refreshFetch(from) }), `${from} → ${pathname}`).toBe(true);
      }
    }
  });

  it("Next-Url wins over Referer: a router fetch whose Next-Url names a non-billing page loads the document", () => {
    const headers = refreshFetch("/settings/plan");
    headers.set("next-url", "/today");
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers })).toBe(true);
  });

  it("a Referer from another host, without a host header, or unparsable never passes", () => {
    expect(refererIsSameHostBillingPage(refreshFetch("/settings/plan", "app.example.test"))).toBe(false);
    const noHost = refreshFetch("/settings/plan");
    noHost.delete("host");
    expect(refererIsSameHostBillingPage(noHost)).toBe(false);
    expect(refererIsSameHostBillingPage(new Headers({ host: "127.0.0.1:3000", referer: "not a url" }))).toBe(false);
    expect(refererIsSameHostBillingPage(new Headers({ host: "127.0.0.1:3000" }))).toBe(false);
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: refreshFetch("/settings/plan", "evil.example.test") })).toBe(true);
    expect(refererIsSameHostBillingPage(refreshFetch("/settings/plan"))).toBe(true);
  });

  it("behind a front proxy the first X-Forwarded-Host counts too; hosts compare case-insensitively", () => {
    const behindProxy = refreshFetch("/settings/plan", "internal-upstream:8080");
    behindProxy.set("referer", "https://App.Example.test/settings/plan");
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: behindProxy })).toBe(true);
    behindProxy.set("x-forwarded-host", "app.example.TEST, internal-upstream:8080");
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: behindProxy })).toBe(false);
    behindProxy.set("x-forwarded-host", "other.example.test");
    expect(mustLoadBillingDocument({ method: "GET", pathname: "/settings/plan", headers: behindProxy })).toBe(true);
  });
});

describe("documentNeedsBillingReload (the client backstop)", () => {
  it("reloads only a billing page shown in a document loaded on a non-billing page", () => {
    expect(documentNeedsBillingReload("/onboarding/billing", `${ORIGIN}/clinic/new`)).toBe(true);
    expect(documentNeedsBillingReload("/settings/plan", `${ORIGIN}/today?x=1`)).toBe(true);
    expect(documentNeedsBillingReload("/settings/plan", `${ORIGIN}/settings/plan`)).toBe(false);
    expect(documentNeedsBillingReload("/settings/plan", `${ORIGIN}/billing/locked`)).toBe(false);
    expect(documentNeedsBillingReload("/today", `${ORIGIN}/clinic/new`)).toBe(false);
  });

  it("unknown document URL: no reload (never on a guess)", () => {
    expect(documentNeedsBillingReload("/settings/plan", null)).toBe(false);
    expect(documentNeedsBillingReload("/settings/plan", undefined)).toBe(false);
    expect(documentNeedsBillingReload("/settings/plan", "")).toBe(false);
    expect(documentNeedsBillingReload("/settings/plan", "not a url")).toBe(false);
  });
});

describe("proxy.ts", () => {
  it("answers a soft navigation into a billing page with an empty, uncacheable, non-RSC 200 (the router then loads the document)", async () => {
    for (const pathname of BILLING) {
      const response = await proxy(new NextRequest(`${ORIGIN}${pathname}`, { headers: routerFetch("/clinic/new") }));
      expect(response.status, pathname).toBe(200);
      expect(response.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("content-type"), pathname).not.toContain("text/x-component");
      expect(response.headers.get("cache-control"), pathname).toContain("no-store");
      expect(response.headers.get("vary"), pathname).toContain("next-url");
      expect(response.headers.get("x-request-id"), pathname).toBeTruthy();
      // No continuation to the page: nothing rendered, no session work.
      expect(response.headers.get("x-middleware-next"), pathname).toBeNull();
      expect(await response.text(), pathname).toBe("");
    }
  });

  it("a prefetch (no Next-Url) of a billing page is refused the same way, so no cached copy can skip the document load", async () => {
    const response = await proxy(new NextRequest(`${ORIGIN}/settings/plan`, { headers: routerFetch(null) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("a billing page's own refresh, a document load and a Server Action POST go on as before", async () => {
    // Signed out, so each reaches the default-deny sign-in redirect (or, for the POST, continues): never the empty answer.
    const refresh = await proxy(new NextRequest(`${ORIGIN}/onboarding/billing`, { headers: routerFetch("/onboarding/billing") }));
    expect(refresh.status).toBe(307);
    const load = await proxy(new NextRequest(`${ORIGIN}/onboarding/billing`, { headers: documentLoad() }));
    expect(load.status).toBe(307);
    expect(load.headers.get("content-security-policy")).toContain("https://api.razorpay.com");
    const action = await proxy(
      new NextRequest(`${ORIGIN}/onboarding/billing`, { method: "POST", headers: routerFetch("/clinic/new", { "next-action": "abc" }) })
    );
    expect(action.headers.get("content-type") ?? "").not.toBe("text/plain; charset=utf-8");
    expect(action.headers.get("x-middleware-next")).toBe("1");
  });

  it("CLQ-30: a billing page's router.refresh() (no Next-Url, same-host Referer) reaches the page, not the empty answer", async () => {
    for (const pathname of BILLING) {
      const response = await proxy(new NextRequest(`${ORIGIN}${pathname}`, { headers: refreshFetch(pathname) }));
      // Signed out: the default-deny sign-in redirect, i.e. the request went on to the session work and the page.
      expect(response.status, pathname).toBe(307);
      expect(response.headers.get("content-type") ?? "", pathname).not.toBe("text/plain; charset=utf-8");
    }
    const intoBilling = await proxy(new NextRequest(`${ORIGIN}/settings/plan`, { headers: refreshFetch("/today") }));
    expect(intoBilling.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(intoBilling.headers.get("vary")).toContain("referer");
  });

  it("a soft navigation to a non-billing page is not touched", async () => {
    const response = await proxy(new NextRequest(`${ORIGIN}/today`, { headers: routerFetch("/settings/plan") }));
    expect(response.status).toBe(307);
  });
});

describe("claimBillingReload (one backstop reload per path)", () => {
  function memoryStore(): ReloadMarkStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    };
  }

  it("reloads a path once per tab: the reloaded document (new page load) does not reload it again", () => {
    const store = memoryStore();
    expect(claimBillingReload("/settings/plan", () => store, new Set())).toBe(true);
    expect(store.data.get(BILLING_RELOAD_KEY)).toBe("/settings/plan");
    // The reload loaded a new document (fresh in-memory set); it still was not a billing document: no second reload.
    expect(claimBillingReload("/settings/plan", () => store, new Set())).toBe(false);
  });

  it("a billing page in its own document clears the mark, so a later miss may reload again", () => {
    const store = memoryStore();
    expect(claimBillingReload("/settings/plan", () => store, new Set())).toBe(true);
    clearBillingReload(() => store);
    expect(claimBillingReload("/settings/plan", () => store, new Set())).toBe(true);
  });

  it("another billing path gets its own reload", () => {
    const store = memoryStore();
    expect(claimBillingReload("/settings/plan", () => store, new Set())).toBe(true);
    expect(claimBillingReload("/onboarding/billing", () => store, new Set())).toBe(true);
  });

  const unavailable: Array<[string, () => ReloadMarkStore | null]> = [
    ["missing", () => null],
    [
      "throwing on access",
      () => {
        throw new Error("SecurityError");
      },
    ],
    [
      "throwing on write",
      () => ({
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
        removeItem: () => undefined,
      }),
    ],
  ];
  it.each(unavailable)("storage %s → still at most one reload per page load", (_label, storage) => {
    const pageLoad = new Set<string>();
    expect(claimBillingReload("/settings/plan", storage, pageLoad)).toBe(true);
    expect(claimBillingReload("/settings/plan", storage, pageLoad)).toBe(false);
    expect(() => clearBillingReload(storage)).not.toThrow();
  });
});

/**
 * V2-13b 13B-01 (D-1; SUB §10.1; "No network in tests"): the Razorpay fetch adapter's contract through MSW, with synthetic payloads
 * in Razorpay's documented shapes (tests/fixtures/razorpay/). `onUnhandledFrame: "error"` and the worker guard: no request leaves the
 * machine. Asserts the Basic auth header, the request bodies, parsing, newest-first invoices, the error mapping (machine codes only,
 * never the provider's message), the 10 s timeout (shortened here), the caller's abort, the checkout signature and the snapshot built
 * from fetched entities (PII-minimised mandate label).
 */
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { RazorpayProvider, RAZORPAY_API_BASE } from "@/lib/billing/razorpay";
import { BillingProviderError } from "@/lib/billing/provider";
import { toSnapshot } from "@/lib/billing/snapshot";
import { mswFetch } from "../setup/worker-guard";

const fixture = (name: string) => JSON.parse(readFileSync(path.join(process.cwd(), "tests/fixtures/razorpay", name), "utf8")) as Record<string, unknown>;
// Built at run time: no key-shaped literal in the repository (gitleaks).
const KEY_ID = ["rzp", "test", "Synthetic01"].join("_");
const KEY_SECRET = randomBytes(18).toString("hex");
const HOST = "api.razorpay.com";

const seen: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
const server = setupServer(
  http.get(`${RAZORPAY_API_BASE}/subscriptions/:id`, async ({ request, params }) => {
    seen.push({ method: "GET", url: request.url, auth: request.headers.get("authorization"), body: null });
    if (params.id === "sub_SyntheticA0001") return HttpResponse.json(fixture("subscription-active.json"));
    if (params.id === "sub_Unauthorised") return HttpResponse.json(fixture("error-bad-request.json"), { status: 401 });
    if (params.id === "sub_Missing") return HttpResponse.json(fixture("error-bad-request.json"), { status: 404 });
    if (params.id === "sub_Limited") return HttpResponse.json(fixture("error-bad-request.json"), { status: 429 });
    if (params.id === "sub_Broken") return HttpResponse.json(fixture("error-bad-request.json"), { status: 502 });
    if (params.id === "sub_NotJson") return new HttpResponse("<html>gateway</html>", { status: 200 });
    if (params.id === "sub_WrongShape") return HttpResponse.json({ id: "sub_WrongShape", entity: "payment" });
    if (params.id === "sub_Slow") {
      await delay(2_000);
      return HttpResponse.json(fixture("subscription-active.json"));
    }
    return HttpResponse.json(fixture("error-bad-request.json"), { status: 400 });
  }),
  http.post(`${RAZORPAY_API_BASE}/subscriptions`, async ({ request }) => {
    const body = await request.json();
    seen.push({ method: "POST", url: request.url, auth: request.headers.get("authorization"), body });
    return HttpResponse.json({ ...fixture("subscription-authenticated.json"), status: "created" });
  }),
  http.post(`${RAZORPAY_API_BASE}/subscriptions/:id/cancel`, async ({ request }) => {
    const body = await request.json();
    seen.push({ method: "POST", url: request.url, auth: request.headers.get("authorization"), body });
    return HttpResponse.json({ ...fixture("subscription-active.json"), status: "cancelled" });
  }),
  http.get(`${RAZORPAY_API_BASE}/invoices`, ({ request }) => {
    seen.push({ method: "GET", url: request.url, auth: request.headers.get("authorization"), body: null });
    return HttpResponse.json(fixture("invoices.json"));
  }),
  http.get(`${RAZORPAY_API_BASE}/payments/:id`, ({ request }) => {
    seen.push({ method: "GET", url: request.url, auth: request.headers.get("authorization"), body: null });
    return HttpResponse.json(fixture("payment-captured.json"));
  }),
  http.post(`${RAZORPAY_API_BASE}/payments/:id/refund`, async ({ request }) => {
    const body = await request.json();
    seen.push({ method: "POST", url: request.url, auth: request.headers.get("authorization"), body });
    return HttpResponse.json(fixture("refund.json"));
  }),
  http.get(`${RAZORPAY_API_BASE}/payments/:id/refunds`, () =>
    HttpResponse.json({ entity: "collection", count: 1, items: [fixture("refund.json")] }),
  ),
);

let net: { restore: () => void };
beforeAll(() => {
  net = mswFetch([HOST]);
  server.listen({ onUnhandledFrame: "error" });
});
afterEach(() => {
  seen.length = 0;
});
afterAll(() => {
  server.close();
  net.restore();
});

const provider = () => new RazorpayProvider({ keyId: KEY_ID, keySecret: KEY_SECRET });

async function failure(promise: Promise<unknown>): Promise<BillingProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BillingProviderError) return error;
    throw error;
  }
  throw new Error("expected a BillingProviderError");
}

describe("RazorpayProvider (fetch adapter, D-1)", () => {
  it("fetchSubscription: Basic auth with the key pair, the entity parsed", async () => {
    const sub = await provider().fetchSubscription("sub_SyntheticA0001");
    expect(seen[0].auth).toBe(`Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString("base64")}`);
    expect(sub).toMatchObject({ id: "sub_SyntheticA0001", status: "active", paid_count: 1, current_end: 1798086600, customer_notify: false });
    expect(sub.notes).toEqual({ tenant_id: "0b5e0000-0000-4000-8000-000000000001", subject: "base" });
  });

  it("createSubscription: plan, 120 cycles, customer_notify 0, start_at and the tenant notes", async () => {
    await provider().createSubscription({
      planId: "plan_SyntheticStd01",
      startAt: 1795494600,
      totalCount: 120,
      customerNotify: false,
      notes: { tenant_id: "0b5e0000-0000-4000-8000-000000000001", subject: "base" },
    });
    expect(seen[0]).toMatchObject({ method: "POST", url: `${RAZORPAY_API_BASE}/subscriptions` });
    expect(seen[0].body).toEqual({
      plan_id: "plan_SyntheticStd01",
      total_count: 120,
      customer_notify: 0,
      quantity: 1,
      start_at: 1795494600,
      notes: { tenant_id: "0b5e0000-0000-4000-8000-000000000001", subject: "base" },
    });
  });

  it("cancelSubscription sends cancel_at_cycle_end 1 or 0", async () => {
    await provider().cancelSubscription("sub_SyntheticA0001", { atCycleEnd: true });
    await provider().cancelSubscription("sub_SyntheticA0001", { atCycleEnd: false });
    expect(seen.map((s) => s.body)).toEqual([{ cancel_at_cycle_end: 1 }, { cancel_at_cycle_end: 0 }]);
  });

  it("fetchInvoices filters by subscription and returns the newest first; fetchPayment expands the card", async () => {
    const invoices = await provider().fetchInvoices("sub_SyntheticA0001");
    expect(new URL(seen[0].url).searchParams.get("subscription_id")).toBe("sub_SyntheticA0001");
    expect(invoices.map((i) => i.id)).toEqual(["inv_SyntheticI0002", "inv_SyntheticI0001"]);
    const payment = await provider().fetchPayment("pay_SyntheticChg01");
    expect(new URL(seen[1].url).searchParams.get("expand[]")).toBe("card");
    expect(payment).toMatchObject({ id: "pay_SyntheticChg01", status: "captured", amount: 176882, method: "upi" });
  });

  it("refund posts amount, speed and receipt; fetchRefunds lists them", async () => {
    const refund = await provider().refund("pay_SyntheticChg01", { amountPaise: 176882, receipt: "rf-synthetic-0001" });
    expect(seen[0].body).toEqual({ amount: 176882, speed: "normal", receipt: "rf-synthetic-0001" });
    expect(refund).toMatchObject({ id: "rfnd_SyntheticR001", status: "processed", receipt: "rf-synthetic-0001" });
    expect((await provider().fetchRefunds("pay_SyntheticChg01")).map((r) => r.id)).toEqual(["rfnd_SyntheticR001"]);
  });

  it.each([
    ["sub_Unauthorised", "provider_auth", false],
    ["sub_Missing", "provider_not_found", false],
    ["sub_Limited", "provider_rate_limited", true],
    ["sub_Broken", "provider_unavailable", true],
    ["sub_Rejected", "provider_rejected", false],
    ["sub_NotJson", "provider_bad_response", true],
    ["sub_WrongShape", "provider_bad_response", true],
  ] as const)("%s → %s (retryable %s), a machine code only", async (id, code, retryable) => {
    const error = await failure(provider().fetchSubscription(id));
    expect(error.code).toBe(code);
    expect(error.retryable).toBe(retryable);
    // The provider's description (which can carry contact data) never reaches the error.
    expect(error.message).toBe(code);
    expect(JSON.stringify(error)).not.toContain("example.test");
    if (code === "provider_rejected") expect(error.providerCode).toBe("BAD_REQUEST_ERROR");
  });

  it("times out (the adapter's own bound) and honours the caller's abort", async () => {
    const quick = new RazorpayProvider({ keyId: KEY_ID, keySecret: KEY_SECRET, timeoutMs: 100 });
    expect((await failure(quick.fetchSubscription("sub_Slow"))).code).toBe("provider_timeout");
    const controller = new AbortController();
    const pending = provider().fetchSubscription("sub_Slow", { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await failure(pending)).code).toBe("provider_aborted");
  });

  it("refuses an id outside the provider shape before any request", async () => {
    expect((await failure(provider().fetchSubscription("../payments/x"))).code).toBe("provider_rejected");
    expect(seen).toHaveLength(0);
  });

  it("checkout signature: HMAC-SHA256 of payment_id|subscription_id with the key secret, constant-time", () => {
    const good = createHmac("sha256", KEY_SECRET).update("pay_SyntheticChg01|sub_SyntheticA0001").digest("hex");
    const p = provider();
    expect(p.verifyCheckoutSignature({ paymentId: "pay_SyntheticChg01", subscriptionId: "sub_SyntheticA0001", signature: good })).toBe(true);
    expect(p.verifyCheckoutSignature({ paymentId: "pay_SyntheticChg01", subscriptionId: "sub_Other", signature: good })).toBe(false);
    expect(p.verifyCheckoutSignature({ paymentId: "pay_SyntheticChg01", subscriptionId: "sub_SyntheticA0001", signature: good.slice(2) })).toBe(false);
  });

  it("the snapshot of fetched entities carries no PII: the UPI handle only, no address, email or phone", async () => {
    const p = provider();
    const snapshot = toSnapshot(await p.fetchSubscription("sub_SyntheticA0001"), await p.fetchPayment("pay_SyntheticChg01"), new Date("2026-11-24T05:00:00Z"));
    expect(snapshot).toMatchObject({
      subscription_id: "sub_SyntheticA0001",
      tenant_id: "0b5e0000-0000-4000-8000-000000000001",
      status: "active",
      paid_count: 1,
      current_start: "2026-11-24T04:30:00.000Z",
      current_end: "2026-12-24T04:30:00.000Z",
      latest_payment: { id: "pay_SyntheticChg01", status: "captured", amount_paise: 176882 },
      mandate: { method: "upi", display: "…@okfake" },
    });
    const text = JSON.stringify(snapshot);
    for (const pii of ["synthetic.owner", "example.test", "+91", "cust_"]) expect(text).not.toContain(pii);
  });
});

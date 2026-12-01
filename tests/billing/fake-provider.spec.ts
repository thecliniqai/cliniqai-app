/**
 * V2-13b 13B-01 (D-2, D-3; SUB §11; threat T-13B-05): the Fake billing provider, its control route and the billing clock.
 *
 * - The Fake drives the whole provider lifecycle in process: created → authenticated (₹5 token, refunded) → active (176882 paise,
 *   a monthly period from the anchor) → pending on a failed debit → halted on the fourth failure; cancel at cycle end refused before
 *   the first charge (as Razorpay); a revoke cancels; refunds idempotent by receipt and capped at the payment. Its snapshots run
 *   through `nextState` to the expected T1 → T2 → T3 → T5 path.
 * - The control route answers 404 with an empty body unless BILLING_PROVIDER=fake in a local tier with the test clock compiled in.
 * - The billing clock honours TEST_NOW / setTestNow only while the clock is compiled in (a staging/production build carries
 *   CLINICOS_TEST_CLOCK=off and ignores both).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as devRoute } from "@/app/api/dev/billing-fake/route";
import { billingNow, setTestNow, testClockAllowed } from "@/lib/billing/clock";
import { FAKE_DEFAULT_CHARGE_PAISE, FAKE_TOKEN_PAISE, FakeBillingProvider, addMonthUnix } from "@/lib/billing/fake-provider";
import { incompleteState, nextState, type SubscriptionState } from "@/lib/billing/lifecycle";
import { BillingProviderError } from "@/lib/billing/provider";
import { toSnapshot } from "@/lib/billing/snapshot";

const TENANT = "0b5e0000-0000-4000-8000-0000000000f1";
const T0 = new Date("2026-11-10T09:50:00Z");
const START = Date.parse("2026-11-24T04:30:00Z") / 1000;

afterEach(() => {
  try {
    setTestNow(null);
  } catch {
    // the clock was compiled out in this test
  }
  vi.unstubAllEnvs();
  FakeBillingProvider.reset();
});

async function refusal(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BillingProviderError) return error.code;
    throw error;
  }
  return "none";
}

describe("FakeBillingProvider (D-2)", () => {
  it("runs the provider lifecycle and its snapshots move the stored state T1 → T2 → T3 → T5", async () => {
    let now = T0;
    const fake = new FakeBillingProvider({ now: () => now });
    const created = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START, totalCount: 120, customerNotify: false, notes: { tenant_id: TENANT, subject: "base" } });
    expect(created).toMatchObject({ status: "created", start_at: START, charge_at: START, paid_count: 0, notes: { tenant_id: TENANT } });
    expect(await refusal(() => fake.cancelSubscription(created.id, { atCycleEnd: true }))).toBe("provider_rejected");

    let state: SubscriptionState = incompleteState();
    const apply = async () => {
      const sub = await fake.fetchSubscription(created.id);
      const [latest] = await fake.fetchInvoices(created.id);
      const payment = latest?.payment_id ? await fake.fetchPayment(latest.payment_id) : null;
      const r = nextState(state, { kind: "provider", snapshot: toSnapshot(sub, payment, now) }, now);
      state = r.state;
      return r.transition;
    };

    fake.authenticate(created.id, "upi");
    const [token] = await fake.fetchInvoices(created.id);
    expect(await fake.fetchPayment(token.payment_id!)).toMatchObject({ amount: FAKE_TOKEN_PAISE, status: "refunded", method: "upi" });
    expect(await apply()).toBe("T1");
    expect(state).toMatchObject({ status: "trialing", trial_end: "2026-11-24T04:30:00.000Z", access_ends_at: "2026-11-25T04:30:00.000Z" });

    now = new Date(START * 1000);
    fake.charge(created.id, true);
    const active = await fake.fetchSubscription(created.id);
    expect(active).toMatchObject({ status: "active", paid_count: 1, current_start: START, current_end: addMonthUnix(START) });
    const [charge] = await fake.fetchInvoices(created.id);
    expect(await fake.fetchPayment(charge.payment_id!)).toMatchObject({ amount: FAKE_DEFAULT_CHARGE_PAISE, status: "captured" });
    expect(await apply()).toBe("T2");
    expect(state).toMatchObject({ status: "active", current_period_end: "2026-12-24T04:30:00.000Z", access_ends_at: "2026-12-25T04:30:00.000Z" });

    now = new Date(addMonthUnix(START) * 1000);
    fake.charge(created.id, false);
    expect((await fake.fetchSubscription(created.id)).status).toBe("pending");
    expect(await apply()).toBe("T3");
    expect(state).toMatchObject({ status: "past_due", grace_until: "2026-12-31T04:30:00.000Z" });
    fake.charge(created.id, false);
    fake.charge(created.id, false);
    expect((await fake.fetchSubscription(created.id)).status).toBe("pending");
    fake.charge(created.id, false);
    expect((await fake.fetchSubscription(created.id)).status).toBe("halted");
    expect(await apply()).toBe("T5");
    expect(state.status).toBe("expired");
  });

  it("revoke cancels; refunds are idempotent by receipt and capped at the captured amount", async () => {
    const fake = new FakeBillingProvider({ now: () => T0 });
    const sub = await fake.createSubscription({ planId: "plan_FakeStandard", totalCount: 120, customerNotify: false, notes: { tenant_id: TENANT, subject: "base" } });
    fake.authenticate(sub.id, "card");
    fake.charge(sub.id, true);
    const [inv] = await fake.fetchInvoices(sub.id);
    const first = await fake.refund(inv.payment_id!, { amountPaise: 100_000, receipt: "rf-spec-1" });
    const again = await fake.refund(inv.payment_id!, { amountPaise: 100_000, receipt: "rf-spec-1" });
    expect(again.id).toBe(first.id);
    expect(await refusal(() => fake.refund(inv.payment_id!, { amountPaise: 100_000, receipt: "rf-spec-2" }))).toBe("provider_rejected");
    expect((await fake.fetchRefunds(inv.payment_id!)).map((r) => r.amount)).toEqual([100_000]);
    const event = fake.revoke(sub.id);
    expect(JSON.parse(event.body)).toMatchObject({ event: "subscription.cancelled", payload: { subscription: { entity: { id: sub.id, status: "cancelled" } } } });
    expect(event.eventId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(await refusal(() => fake.fetchSubscription("sub_Unknown"))).toBe("provider_not_found");
  });

  it("addMonthUnix keeps the 10:00 IST anchor and clamps month ends", () => {
    expect(new Date(addMonthUnix(START) * 1000).toISOString()).toBe("2026-12-24T04:30:00.000Z");
    expect(new Date(addMonthUnix(Date.parse("2027-01-31T04:30:00Z") / 1000) * 1000).toISOString()).toBe("2027-02-28T04:30:00.000Z");
  });
});

function control(body: unknown): NextRequest {
  return new NextRequest("http://127.0.0.1:3100/api/dev/billing-fake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

describe("POST /api/dev/billing-fake (D-2, T-13B-05)", () => {
  it("drives the Fake in a local tier with BILLING_PROVIDER=fake", async () => {
    vi.stubEnv("BILLING_PROVIDER", "fake");
    const created = await devRoute(control({ action: "create", planId: "plan_FakeStandard", startAt: START, tenantId: TENANT }));
    expect(created.status).toBe(200);
    const { subscriptionId } = (await created.json()) as { subscriptionId: string };
    const auth = await devRoute(control({ action: "authenticate", subscriptionId }));
    const event = (await auth.json()) as { eventId: string; body: string };
    expect(JSON.parse(event.body)).toMatchObject({ event: "subscription.authenticated" });
    expect((await devRoute(control({ action: "set_now", at: "2026-11-24T04:30:00Z" }))).status).toBe(200);
    expect(billingNow().toISOString()).toBe("2026-11-24T04:30:00.000Z");
    expect((await devRoute(control({ action: "nonsense" }))).status).toBe(400);
  });

  it.each([
    ["BILLING_PROVIDER=razorpay", { BILLING_PROVIDER: "razorpay" }],
    ["a build with the test clock compiled out", { BILLING_PROVIDER: "fake", CLINICOS_TEST_CLOCK: "off" }],
  ])("is a plain 404 with %s", async (_label, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const res = await devRoute(control({ action: "reset" }));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });
});

describe("the billing clock (D-3)", () => {
  it("honours TEST_NOW and setTestNow in a local tier", () => {
    vi.stubEnv("TEST_NOW", "2026-12-24T04:30:00Z");
    expect(testClockAllowed()).toBe(true);
    expect(billingNow().toISOString()).toBe("2026-12-24T04:30:00.000Z");
    setTestNow(new Date("2027-01-01T00:00:00Z"));
    expect(billingNow().toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("ignores both when the build compiled the clock out (CLINICOS_TEST_CLOCK=off, staging/production builds)", () => {
    vi.stubEnv("TEST_NOW", "2026-12-24T04:30:00Z");
    vi.stubEnv("CLINICOS_TEST_CLOCK", "off");
    expect(testClockAllowed()).toBe(false);
    const before = Date.now();
    const now = billingNow().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now - Date.now()).toBeLessThanOrEqual(0);
    expect(() => setTestNow(new Date("2027-01-01T00:00:00Z"))).toThrow();
  });
});

/**
 * V2-13b 13B-01 (SUB §10.1; threats T-13B-01 forgery/replay, T-13B-11 PII): the Razorpay webhook route against the local stack.
 * Every refusal writes nothing (no event row, no job): secret unset 503; oversize (declared or streamed) 413; missing or malformed
 * x-razorpay-event-id 400; missing, wrong, other-secret or other-body signature 400; a validly signed non-event body 400. A replay
 * of one event id records one row and one job; an unknown event type is recorded, marked ignored and enqueues nothing; the stored
 * payload is PII-minimised (no email, contact, VPA or notes).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { signRazorpayWebhook, WEBHOOK_MAX_BYTES } from "@/lib/billing/webhook";
import { cleanupBilling, postWebhook, specEventId, sql1, syncJobs, testWebhookSecret, webhookEventRow } from "./billing-webhook-helpers";

const SECRET = testWebhookSecret();
const WORKER = `spec-billing-route-${Date.now().toString(36)}`;
const SUB = `sub_SpecRoute${Date.now().toString(36)}`;
const charged = (subscriptionId: string) => {
  const body = JSON.parse(readFileSync(path.join(process.cwd(), "tests/fixtures/razorpay/webhook-subscription-charged.json"), "utf8"));
  body.payload.subscription.entity.id = subscriptionId;
  return JSON.stringify(body);
};

function eventCount(): number {
  return Number(sql1("select count(*) from billing_internal.provider_webhook_events where event_id like 'evtSpec%'"));
}

beforeAll(() => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
});
afterEach(() => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
});
afterAll(() => {
  vi.unstubAllEnvs();
  cleanupBilling([], [SUB], WORKER);
});

describe("POST /api/webhooks/razorpay: refusals write nothing", () => {
  const body = charged(SUB);

  it.each([
    ["no event id", () => postWebhook({ body, eventId: null, secret: SECRET }), 400, "bad_request"],
    ["a malformed event id", () => postWebhook({ body, eventId: "evt with space", secret: SECRET }), 400, "bad_request"],
    ["no signature", () => postWebhook({ body, signature: null }), 400, "invalid_signature"],
    ["a wrong signature", () => postWebhook({ body, signature: "0".repeat(64) }), 400, "invalid_signature"],
    ["a signature of another length", () => postWebhook({ body, signature: signRazorpayWebhook(body, SECRET).slice(0, 62) }), 400, "invalid_signature"],
    ["a signature with another secret", () => postWebhook({ body, secret: testWebhookSecret() }), 400, "invalid_signature"],
    ["a signature over another body", () => postWebhook({ body, signature: signRazorpayWebhook(`${body} `, SECRET) }), 400, "invalid_signature"],
    ["a validly signed body that is not JSON", () => postWebhook({ body: "not json", secret: SECRET }), 400, "bad_request"],
    ["a validly signed JSON without an event", () => postWebhook({ body: '{"payload":{}}', secret: SECRET }), 400, "bad_request"],
  ] as const)("%s is refused with nothing written", async (_name, call, status, error) => {
    const before = eventCount();
    const res = await call();
    expect(res).toMatchObject({ status, body: { error } });
    expect(eventCount()).toBe(before);
    expect(syncJobs(SUB)).toEqual([]);
  });

  it("the secret unset → 503 before reading anything", async () => {
    vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", undefined);
    const res = await postWebhook({ body, secret: SECRET });
    expect(res).toMatchObject({ status: 503, body: { error: "unavailable" } });
    expect(syncJobs(SUB)).toEqual([]);
  });

  it("over 256 kB → 413, declared or streamed", async () => {
    const big = JSON.stringify({ event: "subscription.charged", pad: "x".repeat(WEBHOOK_MAX_BYTES) });
    const declared = await postWebhook({ body: big, secret: SECRET, headers: { "content-length": String(Buffer.byteLength(big)) } });
    expect(declared).toMatchObject({ status: 413, body: { error: "payload_too_large" } });
    const streamed = await postWebhook({ body: Buffer.from(big), secret: SECRET });
    expect(streamed.status).toBe(413);
    expect(syncJobs(SUB)).toEqual([]);
  });
});

describe("POST /api/webhooks/razorpay: accepted events", () => {
  it("a replayed event id records one row and enqueues one job", async () => {
    const body = charged(SUB);
    const eventId = specEventId();
    const first = await postWebhook({ body, eventId, secret: SECRET });
    const second = await postWebhook({ body, eventId, secret: SECRET });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.ms).toBeLessThan(1_000);
    expect(webhookEventRow(eventId)).toBe(`(subscription.charged,${SUB},f,0,-)`);
    expect(syncJobs(SUB)).toEqual(["pending"]);
  });

  it("the stored payload keeps ids, statuses and amounts only (no email, contact, VPA or notes)", async () => {
    const eventId = specEventId();
    await postWebhook({ body: charged(SUB), eventId, secret: SECRET });
    const stored = sql1(`select payload::text from billing_internal.provider_webhook_events where event_id = '${eventId}'`) ?? "";
    expect(JSON.parse(stored)).toEqual({
      event: "subscription.charged",
      created_at: 1795494661,
      subscription: { id: SUB, status: "active", plan_id: "plan_SyntheticStd01", paid_count: 1, current_start: 1795494600, current_end: 1798086600, charge_at: 1798086600 },
      payment: { id: "pay_SyntheticChg01", status: "captured", amount: 176882, currency: "INR", method: "upi", invoice_id: "inv_SyntheticI0002" },
    });
    for (const pii of ["example.test", "+91", "okfake", "tenant_id", "cust_"]) expect(stored).not.toContain(pii);
    expect(syncJobs(SUB)).toHaveLength(2);
  });

  it("an unknown event type is recorded, marked ignored, and enqueues nothing", async () => {
    const eventId = specEventId();
    const body = JSON.stringify({ entity: "event", event: "account.updated", payload: {}, created_at: 1795494661 });
    expect((await postWebhook({ body, eventId, secret: SECRET })).status).toBe(200);
    expect(webhookEventRow(eventId)).toBe("(account.updated,,t,1,ignored_event_type)");
  });
});

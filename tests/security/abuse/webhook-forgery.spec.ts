/**
 * V2-14 14-04 step 1 (plan 14-04; SUB §10.1 "event as a trigger, API as truth"; threats T-13B-01 forgery/replay): the Razorpay webhook
 * forgery cases that tests/billing/webhook-route-db.spec.ts does not already cover, on the local stack with the in-process Fake, the real
 * route handler, the real runner and the real sync handler. Already covered there (not repeated): no/wrong/short/other-secret/other-body
 * signature, missing or malformed event id, oversize (declared and streamed), a plain replay, an unknown type without a subscription.
 *
 * Gaps covered here:
 * - a signature over a RE-SERIALISED body (whitespace or key order changed by JSON.parse/stringify) is refused: only the raw bytes count;
 * - a validly signed event whose `notes` name ANOTHER clinic changes only the clinic that stored the subscription (the body is never
 *   applied), and an event for a subscription stored on no clinic whose notes name a victim clinic changes nothing;
 * - a replayed event id carrying a DIFFERENT (validly signed) body records nothing new and enqueues no job for the new subscription;
 * - out of order: an old event delivered after a newer one, and an older snapshot applied after a newer one, never regress the state;
 * - an unknown event type outside the synced namespaces that carries a subscription enqueues nothing; an unknown `subscription.*` subtype
 *   only triggers a sync (the provider state is applied, never the body's).
 * Synthetic data only; the webhook secret is generated per run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeBillingProvider } from "@/lib/billing/fake-provider";
import { trialAnchor } from "@/lib/billing/lifecycle";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import { signRazorpayWebhook } from "@/lib/billing/webhook";
import { getAdminClient } from "../../helpers/supabase-admin";
import { standardPlanPriceId } from "../../helpers/tenants";
import {
  cleanupBilling,
  postWebhook,
  runSync,
  seedIncompleteClinic,
  specEventId,
  sql1,
  storeProviderSubscription,
  syncJobs,
  testWebhookSecret,
  webhookEventRow,
} from "../../billing/billing-webhook-helpers";

const WORKER = `spec-abuse-webhook-${Date.now().toString(36)}`;
const SECRET = testWebhookSecret();
const T0 = new Date();
const START_AT = Math.floor(trialAnchor(T0.getTime(), 14) / 1000);
let clock = T0;
const now = () => clock;
const fake = new FakeBillingProvider({ now, webhookSecret: SECRET });

const tenants: string[] = [];
const subscriptions: string[] = [];
let clinicA = "";
let clinicB = "";
let subA = "";

const subState = (tenant: string) =>
  sql1(`select status || '|' || coalesce(provider_subscription_id, '-') from public.tenant_subscriptions where tenant_id = '${tenant}'`);
const eventCount = () => Number(sql1("select count(*) from billing_internal.provider_webhook_events where event_id like 'evtSpec%'"));

/** The event body with `notes.tenant_id` rewritten (a body Razorpay could sign if the subscription notes were tampered at creation). */
function withNotesTenant(body: string, tenant: string): string {
  const parsed = JSON.parse(body) as { payload: { subscription: { entity: { notes: Record<string, unknown> } } } };
  parsed.payload.subscription.entity.notes = { ...parsed.payload.subscription.entity.notes, tenant_id: tenant };
  return JSON.stringify(parsed);
}

beforeAll(async () => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
  clinicA = await seedIncompleteClinic(`Synthetic 14-04 webhook A ${Date.now().toString(36)}`);
  clinicB = await seedIncompleteClinic(`Synthetic 14-04 webhook B ${Date.now().toString(36)}`);
  tenants.push(clinicA, clinicB);
  const sub = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START_AT, totalCount: 120, customerNotify: false, notes: { tenant_id: clinicA, subject: "base" } });
  subA = sub.id;
  subscriptions.push(subA);
  await storeProviderSubscription(clinicA, subA, await standardPlanPriceId());
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  cleanupBilling(tenants, subscriptions, WORKER);
});

describe("raw body only", () => {
  it.each([
    ["pretty-printed on the wire, signed compact", (raw: string) => JSON.stringify(JSON.parse(raw), null, 2), (raw: string) => JSON.stringify(JSON.parse(raw))],
    ["compact on the wire, signed pretty-printed", (raw: string) => JSON.stringify(JSON.parse(raw)), (raw: string) => JSON.stringify(JSON.parse(raw), null, 2)],
    [
      "keys reordered on the wire, signed in the original order",
      (raw: string) => JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(raw) as Record<string, unknown>).reverse())),
      (raw: string) => raw,
    ],
  ] as const)("a signature over a re-serialised body is refused (%s)", async (_name, wire, signed) => {
    const raw = JSON.stringify({ entity: "event", event: "subscription.charged", payload: { subscription: { entity: { id: subA, status: "active" } } }, created_at: 1795494661 });
    const onWire = wire(raw);
    const signedOver = signed(raw);
    expect(onWire).not.toBe(signedOver);
    // Same JSON value, different bytes.
    expect(JSON.parse(onWire)).toEqual(JSON.parse(signedOver));
    const before = eventCount();
    const res = await postWebhook({ body: onWire, signature: signRazorpayWebhook(signedOver, SECRET) });
    expect(res).toMatchObject({ status: 400, body: { error: "invalid_signature" } });
    expect(eventCount()).toBe(before);
    expect(syncJobs(subA)).toEqual([]);
  });

  it("control: the same bytes that were signed are accepted", async () => {
    const raw = JSON.stringify({ entity: "event", event: "account.updated", payload: {}, created_at: 1795494661 });
    const pretty = JSON.stringify(JSON.parse(raw), null, 2);
    expect((await postWebhook({ body: pretty, secret: SECRET })).status).toBe(200);
  });
});

describe("another clinic's notes", () => {
  it("a validly signed event for A's subscription whose notes name B changes A only (from the provider), never B", async () => {
    const auth = fake.authenticate(subA, "upi");
    const forged = withNotesTenant(auth.body, clinicB);
    expect((await postWebhook({ body: forged, eventId: auth.eventId, secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    expect(subState(clinicA)).toBe(`trialing|${subA}`);
    expect(subState(clinicB)).toBe("incomplete|-");
    // The stored payload is minimised: no notes, so no tenant id from the body is kept either.
    expect(sql1(`select payload::text from billing_internal.provider_webhook_events where event_id = '${auth.eventId}'`)).not.toContain(clinicB);
  }, 60_000);

  it("a subscription stored on no clinic, whose provider notes AND body notes name B, changes nothing", async () => {
    const rogue = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START_AT, totalCount: 120, customerNotify: false, notes: { tenant_id: clinicB, subject: "base" } });
    subscriptions.push(rogue.id);
    const auth = fake.authenticate(rogue.id, "upi");
    expect((await postWebhook({ body: auth.body, eventId: auth.eventId, secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    expect(subState(clinicB)).toBe("incomplete|-");
    expect(sql1(`select count(*) from public.tenant_subscriptions where provider_subscription_id = '${rogue.id}'`)).toBe("0");
    expect(sql1(`select count(*) from public.subscription_events where tenant_id = '${clinicB}' and type <> 'created'`)).toBe("0");
  }, 60_000);
});

describe("replay and order", () => {
  it("a replayed event id with a different, validly signed body records nothing new and enqueues nothing for the new subscription", async () => {
    const other = `sub_SpecReplay${Date.now().toString(36)}`;
    subscriptions.push(other);
    const eventId = specEventId();
    const first = JSON.stringify({ entity: "event", event: "subscription.updated", payload: { subscription: { entity: { id: subA, status: "active" } } }, created_at: 1795494661 });
    const second = JSON.stringify({ entity: "event", event: "subscription.cancelled", payload: { subscription: { entity: { id: other, status: "cancelled" } } }, created_at: 1795494662 });
    expect((await postWebhook({ body: first, eventId, secret: SECRET })).status).toBe(200);
    const jobsBefore = syncJobs(subA).length;
    expect((await postWebhook({ body: second, eventId, secret: SECRET })).status).toBe(200);
    expect(webhookEventRow(eventId)).toMatch(new RegExp(`^\\(subscription\\.updated,${subA},`));
    expect(syncJobs(other)).toEqual([]);
    expect(syncJobs(subA)).toHaveLength(jobsBefore);
  });

  it("out of order: the old `authenticated` event delivered after the charge never takes the clinic back from active", async () => {
    clock = new Date(START_AT * 1000 + 5 * 60_000);
    const charged = fake.charge(subA, true);
    expect((await postWebhook({ body: charged.body, eventId: charged.eventId, secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    expect(subState(clinicA)).toBe(`active|${subA}`);
    const paidBefore = sql1(`select count(*) from public.saas_payments where tenant_id = '${clinicA}'`);

    // A delayed delivery of an older event (new delivery id, older created_at and status in its body).
    const late = JSON.stringify({
      entity: "event",
      event: "subscription.authenticated",
      payload: { subscription: { entity: { id: subA, status: "authenticated", paid_count: 0 } } },
      created_at: Math.floor(T0.getTime() / 1000),
    });
    expect((await postWebhook({ body: late, eventId: specEventId(), secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    expect(subState(clinicA)).toBe(`active|${subA}`);
    expect(sql1(`select count(*) from public.saas_payments where tenant_id = '${clinicA}'`)).toBe(paidBefore);
  }, 60_000);

  it("out of order: an older provider snapshot applied after a newer one changes nothing", async () => {
    const older = await fetchProviderSnapshot(fake, subA, clock);
    clock = new Date(START_AT * 1000 + 31 * 86_400_000 + 5 * 60_000);
    fake.charge(subA, false); // the next debit fails: active → pending at the provider
    const newer = await fetchProviderSnapshot(fake, subA, clock);
    const apply = (snapshot: unknown) =>
      getAdminClient().rpc("billing_sync_apply_system", { p_snapshot: snapshot as never, p_event_id: null as never, p_now: clock.toISOString() });
    const first = await apply(newer);
    expect(first.error).toBeNull();
    const afterNewer = subState(clinicA);
    expect(afterNewer).not.toBe(`active|${subA}`);
    const second = await apply(older);
    expect(second.error).toBeNull();
    expect((second.data as { outcome?: string }).outcome).toMatch(/^(stale|noop)$/);
    expect(subState(clinicA)).toBe(afterNewer);
  }, 60_000);

  it("an unknown event type outside subscription/payment/invoice/refund that carries a subscription is ignored and enqueues nothing", async () => {
    const eventId = specEventId();
    const jobsBefore = syncJobs(subA).length;
    const body = JSON.stringify({ entity: "event", event: "account.teleported", payload: { subscription: { entity: { id: subA, status: "cancelled" } } }, created_at: 1795494661 });
    expect((await postWebhook({ body, eventId, secret: SECRET })).status).toBe(200);
    expect(webhookEventRow(eventId)).toMatch(/^\(account\.teleported,.*,t,1,ignored_event_type\)$/);
    expect(syncJobs(subA)).toHaveLength(jobsBefore);
  });

  it("an unknown subscription.* subtype is only a trigger: the sync applies the provider's state, never the body's", async () => {
    const before = subState(clinicA);
    const body = JSON.stringify({ entity: "event", event: "subscription.teleported", payload: { subscription: { entity: { id: subA, status: "cancelled" } } }, created_at: 1795494661 });
    expect((await postWebhook({ body, eventId: specEventId(), secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    expect(subState(clinicA)).toBe(before);
    expect(before).not.toMatch(/^cancelled/);
  }, 60_000);
});

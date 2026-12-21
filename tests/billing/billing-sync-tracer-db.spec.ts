/**
 * V2-13b 13B-01 TRACER (SUB §5.1 step 4, §10.1; D-4, D-5; threat T-13B-01), end to end on the local stack:
 *
 *   a locally signed `subscription.authenticated` webhook → the route (HMAC over the raw body) → recorded once in
 *   billing_internal.provider_webhook_events → one `billing.sync_subscription` job → the real runner and handler FETCH the (Fake)
 *   provider → billing_internal.apply_provider_state moves the seeded `incomplete` clinic to `trialing` (T1): the event row
 *   processed, one subscription_events row by the provider, version + 1, billing/settings versions raised, access level `full`.
 *
 * Then: a replayed delivery processes nothing twice; a validly signed event whose body claims a state the provider does not hold
 * changes nothing (API as truth); a forged event (another secret) is refused with no row and no job.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeBillingProvider } from "@/lib/billing/fake-provider";
import { trialAnchor } from "@/lib/billing/lifecycle";
import { standardPlanPriceId } from "../helpers/tenants";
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
} from "./billing-webhook-helpers";

const WORKER = `spec-billing-tracer-${Date.now().toString(36)}`;
const SECRET = testWebhookSecret();
// The billing clock of this spec: "now" (the sync entry accepts -1 day..+400 days of the database clock).
const T0 = new Date();
const START_AT = Math.floor(trialAnchor(T0.getTime(), 14) / 1000);
let clock = T0;
const fake = new FakeBillingProvider({ now: () => clock, webhookSecret: SECRET });

const tenants: string[] = [];
const subscriptions: string[] = [];
let clinic: string;
let subscriptionId: string;

beforeAll(async () => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
  clinic = await seedIncompleteClinic(`Synthetic 13B-01 Tracer ${Date.now().toString(36)}`);
  tenants.push(clinic);
  const sub = await fake.createSubscription({
    planId: "plan_FakeStandard",
    startAt: START_AT,
    totalCount: 120,
    customerNotify: false,
    notes: { tenant_id: clinic, subject: "base" },
  });
  subscriptionId = sub.id;
  subscriptions.push(sub.id);
  await storeProviderSubscription(clinic, sub.id, await standardPlanPriceId());
});

afterAll(() => {
  vi.unstubAllEnvs();
  cleanupBilling(tenants, subscriptions, WORKER);
});

function subscriptionRow(tenantId: string): string | null {
  return sql1(
    "select row(status, trial_start is not null, extract(epoch from trial_end)::bigint, " +
      "extract(epoch from access_ends_at - trial_end)::bigint, provider_status, provider_paid_count, version, mandate_method, mandate_display)::text " +
      `from public.tenant_subscriptions where tenant_id = '${tenantId}'`,
  );
}

describe("13B-01 tracer: signed webhook → route → dedupe → sync job → Fake fetch → apply_provider_state", () => {
  let eventId: string;
  let delivery: { body: string; eventId: string };

  it("the owner authorises the mandate; the signed subscription.authenticated webhook is recorded with one sync job", async () => {
    expect(subscriptionRow(clinic)).toBe(`(incomplete,f,,,,0,1,,)`);
    delivery = fake.authenticate(subscriptionId, "upi");
    eventId = delivery.eventId;
    const res = await postWebhook({ body: delivery.body, eventId, secret: SECRET });
    expect(res).toMatchObject({ status: 200, body: { ok: true } });
    expect(webhookEventRow(eventId)).toBe(`(subscription.authenticated,${subscriptionId},f,0,-)`);
    expect(syncJobs(subscriptionId)).toEqual(["pending"]);
    // Recording changes no subscription state: only the job's provider fetch may.
    expect(subscriptionRow(clinic)).toBe(`(incomplete,f,,,,0,1,,)`);
  });

  it("the sync job fetches the provider and applies T1: trialing until the first charge, full access, one provider event", async () => {
    clock = new Date(T0.getTime() + 60_000);
    const pass = await runSync(fake, () => clock, WORKER);
    expect(pass.done).toBeGreaterThanOrEqual(1);
    expect(syncJobs(subscriptionId)).toEqual(["done"]);

    expect(subscriptionRow(clinic)).toBe(`(trialing,t,${START_AT},86400,authenticated,0,2,upi,…@okfake)`);
    expect(sql1(`select billing_internal.tenant_access_level('${clinic}', now())`)).toBe("full");
    expect(
      sql1(
        "select string_agg(row(type, from_status, to_status, actor_type, provider_event_id, payload ->> 'transition')::text, ';') " +
          `from public.subscription_events where tenant_id = '${clinic}'`,
      ),
    ).toBe(`(trial.started,incomplete,trialing,provider,${eventId},T1)`);
    expect(webhookEventRow(eventId)).toBe(`(subscription.authenticated,${subscriptionId},t,1,-)`);
    expect(
      sql1(`select string_agg(domain || ':' || (version > 0)::text, ',' order by domain) from public.clinic_versions where tenant_id = '${clinic}' and domain in ('billing', 'settings')`),
    ).toBe("billing:true,settings:true");
  });

  it("a replayed delivery (same event id) records nothing and enqueues nothing; the clinic is unchanged", async () => {
    const res = await postWebhook({ body: delivery.body, eventId, secret: SECRET });
    expect(res.status).toBe(200);
    expect(syncJobs(subscriptionId)).toEqual(["done"]);
    expect(sql1(`select count(*) from billing_internal.provider_webhook_events where event_id = '${eventId}'`)).toBe("1");
    await runSync(fake, () => clock, WORKER);
    expect(subscriptionRow(clinic)).toBe(`(trialing,t,${START_AT},86400,authenticated,0,2,upi,…@okfake)`);
    expect(sql1(`select count(*) from public.subscription_events where tenant_id = '${clinic}'`)).toBe("1");
  });

  it("a validly signed event whose body claims a charge the provider has not made changes nothing (API as truth)", async () => {
    const claimed = JSON.parse(delivery.body) as { event: string; payload: { subscription: { entity: Record<string, unknown> } } };
    claimed.event = "subscription.charged";
    claimed.payload.subscription.entity = { ...claimed.payload.subscription.entity, status: "active", paid_count: 1, current_start: START_AT, current_end: START_AT + 30 * 86400 };
    const lie = specEventId();
    expect((await postWebhook({ body: JSON.stringify(claimed), eventId: lie, secret: SECRET })).status).toBe(200);
    await runSync(fake, () => clock, WORKER);
    expect(webhookEventRow(lie)).toBe(`(subscription.charged,${subscriptionId},t,1,-)`);
    expect(subscriptionRow(clinic)).toBe(`(trialing,t,${START_AT},86400,authenticated,0,2,upi,…@okfake)`);
  });

  it("a forged event (signed with another secret) is refused: 400, no event row, no job, nothing moves", async () => {
    const other = await seedIncompleteClinic(`Synthetic 13B-01 Forged ${Date.now().toString(36)}`);
    tenants.push(other);
    const sub = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START_AT, totalCount: 120, customerNotify: false, notes: { tenant_id: other, subject: "base" } });
    subscriptions.push(sub.id);
    await storeProviderSubscription(other, sub.id, null);
    const forged = fake.authenticate(sub.id, "card");
    const res = await postWebhook({ body: forged.body, eventId: forged.eventId, secret: testWebhookSecret() });
    expect(res).toMatchObject({ status: 400, body: { error: "invalid_signature" } });
    expect(webhookEventRow(forged.eventId)).toBeNull();
    expect(syncJobs(sub.id)).toEqual([]);
    expect(subscriptionRow(other)).toBe(`(incomplete,f,,,,0,1,,)`);
  });
});

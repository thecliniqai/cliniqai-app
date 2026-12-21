/**
 * V2-13b 13B-07 (SUB §14.7, §14.9 "Webhook contract", §10.1; T-13B-09) and the 13B-08a forward-fixes FF-13 / FF-14, on the local stack
 * with the in-process Fake and the real webhook route, runner and handlers:
 * - FF-14: a Fake charge → the signed subscription.charged webhook → the route → one sync job → the runner → saas_payments and ONE GST
 *   invoice (total = captured, CQ/<fy>/<n>);
 * - a platform refund → the billing.refund job → the Fake refund with our receipt → processed, refunded_paise, a CN credit note;
 * - idempotency: the provider made the refund but the answer was lost (the job retries): the retry finds the refund by its receipt and
 *   settles it; the Fake holds ONE refund for that receipt (fails without the key: two);
 * - a refund made in the Razorpay Dashboard → the signed refund.processed webhook → billing.sync_refund → imported with a finding;
 *   the replayed delivery enqueues nothing;
 * - FF-13 / FF-14: two charges whose webhooks were lost → the reconcile job alone records and invoices BOTH; a Dashboard refund whose
 *   webhook was lost is imported by reconcile (amount_refunded differs).
 * Synthetic data only; secrets are generated per run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BillingProviderError, type BillingProvider } from "@/lib/billing/provider";
import { FakeBillingProvider } from "@/lib/billing/fake-provider";
import { trialAnchor } from "@/lib/billing/lifecycle";
import { runJobs } from "@/lib/jobs/internal/runner";
import { BILLING_REFUND_KIND, BILLING_SYNC_REFUND_KIND, createBillingRefundHandler, createBillingSyncRefundHandler } from "@/lib/jobs/internal/handlers/billing-refund";
import { createBillingReconcileHandler } from "@/lib/jobs/internal/handlers/billing-lifecycle";
import type { ClaimedJob, JobContext } from "@/lib/jobs/internal/types";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";
import { standardPlanPriceId } from "../helpers/tenants";
import { cleanupBilling, postWebhook, runSync, seedIncompleteClinic, sql1, storeProviderSubscription, testWebhookSecret } from "./billing-webhook-helpers";

const WORKER = `spec-billing-refund-${Date.now().toString(36)}`;
const SECRET = testWebhookSecret();
const DAY = 86_400_000;
const T0 = new Date();
const START_AT = Math.floor(trialAnchor(T0.getTime(), 14) / 1000);
let clock = T0;
const now = () => clock;
const fake = new FakeBillingProvider({ now, webhookSecret: SECRET });

const tenants: string[] = [];
const subscriptions: string[] = [];
let clinic: string;
let subscriptionId: string;
let firstPayment = "";

const ctx = (): JobContext => ({ db: getAdminClient() as never, signal: new AbortController().signal, now });
const job = (kind: string, payload: unknown): ClaimedJob => ({
  id: "00000000-0000-4000-8000-000000000001",
  kind,
  tenantId: null,
  payload,
  attempts: 1,
  maxAttempts: 8,
  leaseToken: "00000000-0000-4000-8000-000000000002",
  runAt: new Date().toISOString(),
});

async function runRefundKinds(provider: BillingProvider) {
  return runJobs({
    db: getAdminClient(),
    budgetMs: 25_000,
    batch: 20,
    leaseSeconds: 120,
    perTenant: 20,
    worker: WORKER,
    source: "test",
    kinds: [BILLING_REFUND_KIND, BILLING_SYNC_REFUND_KIND],
    handlers: {
      [BILLING_REFUND_KIND]: createBillingRefundHandler({ provider: () => provider, now }) as never,
      [BILLING_SYNC_REFUND_KIND]: createBillingSyncRefundHandler({ provider: () => provider, now }) as never,
    },
  });
}

const paymentRow = (id: string) => sql1(`select status || '|' || refunded_paise from public.saas_payments where provider_payment_id = '${id}'`);
const invoices = () => psql(`select doc_type || '|' || total_paise from public.saas_invoices where tenant_id = '${clinic}' order by series desc, seq`);

beforeAll(async () => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
  clinic = await seedIncompleteClinic(`Synthetic 13B-07 Refunds ${Date.now().toString(36)}`);
  tenants.push(clinic);
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${clinic}', 'Synthetic Refund Clinic Pvt Ltd', '29')`);
  const sub = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START_AT, totalCount: 120, customerNotify: false, notes: { tenant_id: clinic, subject: "base" } });
  subscriptionId = sub.id;
  subscriptions.push(sub.id);
  await storeProviderSubscription(clinic, sub.id, await standardPlanPriceId());
  const auth = fake.authenticate(subscriptionId, "upi");
  expect((await postWebhook({ body: auth.body, eventId: auth.eventId, secret: SECRET })).status).toBe(200);
  await runSync(fake, now, WORKER);
  expect(sql1(`select status from public.tenant_subscriptions where tenant_id = '${clinic}'`)).toBe("trialing");
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  psql(`delete from ops.jobs where kind in ('billing.refund', 'billing.sync_refund') and payload::text like '%${clinic.slice(0, 8)}%'`);
  psql(`delete from ops.jobs where kind = 'billing.refund' and (payload ->> 'refund_id')::uuid in (select id from billing_internal.saas_refunds where tenant_id = '${clinic}')`);
  psql(`delete from billing_internal.saas_refunds where tenant_id = '${clinic}'`);
  psql(`delete from billing_internal.reconcile_findings where tenant_id = '${clinic}'`);
  cleanupBilling(tenants, subscriptions, WORKER);
});

describe("FF-14: a charge through the webhook and the job runner", () => {
  it("subscription.charged → route → sync job → runner → one payment and one GST invoice equal to the debit", async () => {
    clock = new Date(START_AT * 1000 + 5 * 60_000);
    const charged = fake.charge(subscriptionId, true);
    expect((await postWebhook({ body: charged.body, eventId: charged.eventId, secret: SECRET })).status).toBe(200);
    await runSync(fake, now, WORKER);
    firstPayment = (JSON.parse(charged.body) as { payload: { payment: { entity: { id: string } } } }).payload.payment.entity.id;
    expect(paymentRow(firstPayment)).toBe("captured|0");
    expect(invoices()).toEqual(["invoice|176882"]);
    expect(sql1(`select number ~ '^CQ/[0-9]{4}-[0-9]{2}/[0-9]{6}$' from public.saas_invoices where tenant_id = '${clinic}'`)).toBe("t");
  }, 60_000);
});

describe("refunds", () => {
  it("a platform refund: the job refunds at the Fake with our receipt, settles it and issues the credit note", async () => {
    const [refundId] = psql(
      `select billing_internal.refund_request(p.id, 50000, 'normal', 'goodwill', 'synthetic', null, 'sql', now()) ->> 'refund_id' ` +
        `from public.saas_payments p where p.provider_payment_id = '${firstPayment}'`,
    );
    await runRefundKinds(fake);
    expect(sql1(`select status || '|' || coalesce(provider_refund_id, '-') ~ '^processed[|]rfnd_' from billing_internal.saas_refunds where id = '${refundId}'`)).toBe("t");
    expect(paymentRow(firstPayment)).toBe("captured|50000");
    expect(invoices()).toEqual(["invoice|176882", "credit_note|50000"]);
  }, 60_000);

  it("T-13B-09: the provider refunded but the answer was lost; the retried job settles that refund, never a second one", async () => {
    const [refundId] = psql(
      `select billing_internal.refund_request(p.id, 10000, 'normal', 'double_debit', 'synthetic', null, 'sql', now()) ->> 'refund_id' ` +
        `from public.saas_payments p where p.provider_payment_id = '${firstPayment}'`,
    );
    const [key] = psql(`select idempotency_key from billing_internal.saas_refunds where id = '${refundId}'`);
    // The first attempt: the refund is made at the provider, then the connection drops before the answer.
    const lossy: BillingProvider = Object.assign(Object.create(Object.getPrototypeOf(fake)) as FakeBillingProvider, fake, {
      refund: async (paymentId: string, input: Parameters<BillingProvider["refund"]>[1]) => {
        await fake.refund(paymentId, input);
        throw new BillingProviderError("provider_timeout", true);
      },
    });
    const handler = createBillingRefundHandler({ provider: () => lossy, now });
    const first = await handler.run(job(BILLING_REFUND_KIND, { refund_id: refundId }), { refund_id: refundId }, ctx());
    expect(first).toMatchObject({ outcome: "retry", code: "provider_timeout" });
    // The retry (same job, same refund row).
    const retried = await createBillingRefundHandler({ provider: () => fake, now }).run(
      job(BILLING_REFUND_KIND, { refund_id: refundId }),
      { refund_id: refundId },
      ctx(),
    );
    expect(retried).toEqual({ outcome: "done" });
    // The Fake holds the first refund (₹500) and ONE refund of ₹100, made with our receipt.
    expect((await fake.fetchRefunds(firstPayment)).map((r) => r.amount)).toEqual([50000, 10000]);
    const atFake = (await fake.fetchRefunds(firstPayment)).filter((r) => r.receipt === key);
    expect(atFake).toHaveLength(1);
    expect(paymentRow(firstPayment)).toBe("captured|60000");
    expect(invoices()).toEqual(["invoice|176882", "credit_note|50000", "credit_note|10000"]);
  }, 60_000);

  it("a Dashboard refund → signed refund.processed → billing.sync_refund → imported with a finding; the replay enqueues nothing", async () => {
    const event = fake.dashboardRefund(firstPayment, 20000);
    const first = await postWebhook({ body: event.body, eventId: event.eventId, secret: SECRET });
    expect(first.status).toBe(200);
    expect(psql(`select count(*) from ops.jobs where kind = 'billing.sync_refund' and dedupe_key = 'billing.sync_refund:${firstPayment}:${event.eventId}'`)[0]).toBe("1");
    await runRefundKinds(fake);
    expect(sql1(`select reason_code || '|' || channel || '|' || status from billing_internal.saas_refunds where tenant_id = '${clinic}' and channel = 'provider'`)).toBe(
      "other|provider|processed",
    );
    expect(sql1(`select count(*) from billing_internal.reconcile_findings where tenant_id = '${clinic}' and kind = 'refund_imported'`)).toBe("1");
    expect(paymentRow(firstPayment)).toBe("captured|80000");
    expect(sql1(`select processed_at is not null from billing_internal.provider_webhook_events where event_id = '${event.eventId}'`)).toBe("t");
    const replay = await postWebhook({ body: event.body, eventId: event.eventId, secret: SECRET });
    expect(replay.status).toBe(200);
    expect(psql(`select count(*) from ops.jobs where kind = 'billing.sync_refund' and dedupe_key like 'billing.sync_refund:${firstPayment}:%'`)[0]).toBe("1");
    expect(invoices()).toHaveLength(4);
  }, 60_000);
});

describe("13B-08b: refund review fixes", () => {
  it("ADV-4: a provider that ignored our receipt made a second refund: sync_refund imports it with refund_duplicate", async () => {
    const [key] = psql(
      `select r.idempotency_key from billing_internal.saas_refunds r join public.saas_payments p on p.id = r.saas_payment_id ` +
        `where p.provider_payment_id = '${firstPayment}' and r.reason_code = 'double_debit'`,
    );
    fake.duplicateRefund(firstPayment, key!, 10000);
    const result = await createBillingSyncRefundHandler({ provider: () => fake, now }).run(
      job(BILLING_SYNC_REFUND_KIND, { payment_id: firstPayment }),
      { payment_id: firstPayment },
      ctx(),
    );
    expect(result).toEqual({ outcome: "done" });
    expect(sql1(`select count(*) from billing_internal.reconcile_findings where tenant_id = '${clinic}' and kind = 'refund_duplicate'`)).toBe("1");
    expect(paymentRow(firstPayment)).toBe("captured|90000");
    expect(sql1(`select count(*) from billing_internal.reconcile_findings where tenant_id = '${clinic}' and kind = 'refund_mismatch'`)).toBe("0");
  }, 60_000);

  it("ISO-2: a refund the provider refuses fails (row failed, finding, headroom free), the job dead-letters", async () => {
    // A payment the provider does not know (provider_not_found).
    psql(
      `select billing_internal.record_payment('${clinic}', jsonb_build_object('id', 'pay_T08bLost${clinic.slice(0, 6)}', 'status', 'captured', ` +
        `'amount_paise', 176882, 'at', now()), '${subscriptionId}', 'upi', now())`,
    );
    const [refundId] = psql(
      `select billing_internal.refund_request(p.id, 1000, 'normal', 'goodwill', 'synthetic', null, 'sql', now()) ->> 'refund_id' ` +
        `from public.saas_payments p where p.provider_payment_id = 'pay_T08bLost${clinic.slice(0, 6)}'`,
    );
    const result = await createBillingRefundHandler({ provider: () => fake, now }).run(
      job(BILLING_REFUND_KIND, { refund_id: refundId }),
      { refund_id: refundId! },
      ctx(),
    );
    expect(result).toMatchObject({ outcome: "dead", code: "provider_not_found" });
    expect(sql1(`select status from billing_internal.saas_refunds where id = '${refundId}'`)).toBe("failed");
    expect(sql1(`select count(*) from billing_internal.reconcile_findings where tenant_id = '${clinic}' and kind = 'refund_failed'`)).toBe("1");
  }, 60_000);
});

describe("FF-13 / FF-14: reconcile alone", () => {
  it("two charges whose webhooks were lost are both recorded and invoiced; a Dashboard refund without its webhook is imported", async () => {
    clock = new Date(START_AT * 1000 + 31 * DAY + 5 * 60_000);
    const second = fake.charge(subscriptionId, true);
    clock = new Date(START_AT * 1000 + 62 * DAY + 5 * 60_000);
    const third = fake.charge(subscriptionId, true);
    const ids = [second, third].map((e) => (JSON.parse(e.body) as { payload: { payment: { entity: { id: string } } } }).payload.payment.entity.id);
    fake.dashboardRefund(ids[0]!, 30000);
    // No webhook posted: the daily reconcile is the only path.
    const result = await createBillingReconcileHandler({ provider: () => fake, now }).run(job("billing.reconcile", {}), {} as never, ctx());
    expect(result).toEqual({ outcome: "done" });
    expect(ids.map((id) => paymentRow(id))).toEqual(["captured|30000", "captured|0"]);
    // The first charge, 13B-08b's unknown-to-the-provider payment, and the two missed charges.
    expect(psql(`select count(*) from public.saas_invoices where tenant_id = '${clinic}' and doc_type = 'invoice'`)[0]).toBe("4");
    expect(sql1(`select count(*) from billing_internal.reconcile_findings where tenant_id = '${clinic}' and kind = 'refund_imported'`)).toBe("2");
    // A second reconcile changes nothing (idempotent per payment and refund).
    await createBillingReconcileHandler({ provider: () => fake, now }).run(job("billing.reconcile", {}), {} as never, ctx());
    expect(psql(`select count(*) from public.saas_invoices where tenant_id = '${clinic}'`)[0]).toBe("9");
  }, 120_000);
});

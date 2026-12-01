/**
 * The Fake billing provider (V2-13b 13B-01, D-2; SUB §11 "E2E (fake provider)").
 *
 * In-process, Razorpay-shaped state (one store per server process, on `globalThis`), so the e2e server (`next start`, one process)
 * and the specs drive the whole lifecycle without a network: subscriptions, mandate authorisation (the ₹5 token, auto-refunded),
 * charge success and failure, Razorpay's retries ending at `halted` after four failures, cancel now / at cycle end, a mandate revoked
 * from the UPI app, offers (recorded) and refunds (idempotent by receipt). Times come from the billing clock (lib/billing/clock.ts),
 * so `TEST_NOW` moves them.
 *
 * Reachable only when BILLING_PROVIDER=fake (refused in production by the env schema); its control surface is
 * `POST /api/dev/billing-fake` in the local tiers only. Every control action returns the webhook event Razorpay would send (body
 * and event id), unsigned: a spec signs it with its own test secret and posts it to the webhook route.
 */
import { randomBytes } from "node:crypto";
import { signRazorpayWebhook, verifyRazorpaySignature } from "./webhook";
import {
  BillingProviderError,
  type BillingProvider,
  type CreateSubscriptionInput,
  type ProviderCustomer,
  type ProviderInvoice,
  type ProviderPayment,
  type ProviderRefund,
  type ProviderSubscription,
  type RefundInput,
} from "./provider";

/** Razorpay retries a failed charge on T+1, T+2 and T+3; the fourth failure halts (SUB §5.3). */
export const FAKE_FAILURES_TO_HALT = 4;
/** The ₹5 mandate token (auto-refunded). */
export const FAKE_TOKEN_PAISE = 500;
/** The charge the Fake debits when the plan price is not given (176882 paise = ₹1,499 + 18 % GST, PO-20). */
export const FAKE_DEFAULT_CHARGE_PAISE = 176_882;

interface FakeSub extends ProviderSubscription {
  failures: number;
  cancelAtCycleEnd: boolean;
  chargePaise: number;
}

/** A Razorpay flat offer as registered in the Dashboard (13B-06): the amount off each discounted charge, for N cycles or forever. */
export interface FakeOffer {
  amountPaise: number;
  cycles: number | null;
}

interface FakeStore {
  subs: Map<string, FakeSub>;
  payments: Map<string, ProviderPayment>;
  invoices: Map<string, ProviderInvoice>;
  refunds: Map<string, ProviderRefund>;
  offers: Map<string, FakeOffer>;
}

const STORE = Symbol.for("clinicos.billing.fakeStore");

function store(): FakeStore {
  const holder = globalThis as { [STORE]?: FakeStore };
  holder[STORE] ??= { subs: new Map(), payments: new Map(), invoices: new Map(), refunds: new Map(), offers: new Map() };
  // A store created before 13B-06 (a long-lived dev process) gains the offers map.
  holder[STORE].offers ??= new Map();
  return holder[STORE];
}

function newId(prefix: "sub" | "pay" | "inv" | "rfnd" | "cust" | "evt"): string {
  const body = randomBytes(10).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 14).padEnd(14, "F");
  return prefix === "evt" ? `evtFake${body}` : `${prefix}_Fake${body}`;
}

const unixOf = (d: Date) => Math.floor(d.getTime() / 1000);

/** The same day-of-month one month later in UTC (the 10:00 IST anchor is 04:30 UTC, so the IST date follows). */
export function addMonthUnix(unix: number): number {
  const d = new Date(unix * 1000);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  // Month-end overflow (31 Jan → 3 Mar) clamps to the last day of the next month, as Razorpay does.
  if (next.getUTCDate() !== d.getUTCDate()) next.setUTCDate(0);
  return Math.floor(next.getTime() / 1000);
}

function publicSub(sub: FakeSub): ProviderSubscription {
  const { failures, cancelAtCycleEnd, chargePaise, ...rest } = sub;
  void failures;
  void cancelAtCycleEnd;
  void chargePaise;
  return { ...rest, notes: Array.isArray(rest.notes) ? [] : { ...rest.notes } };
}

/** A webhook event as Razorpay sends it (body + `x-razorpay-event-id`). */
export interface FakeWebhookEvent {
  eventId: string;
  body: string;
}

function event(type: string, sub: FakeSub, payment: ProviderPayment | null, now: Date): FakeWebhookEvent {
  const payload: Record<string, unknown> = { subscription: { entity: publicSub(sub) } };
  if (payment) payload.payment = { entity: payment };
  return {
    eventId: newId("evt"),
    body: JSON.stringify({
      entity: "event",
      account_id: "acc_FakeAccount0001",
      event: type,
      contains: payment ? ["subscription", "payment"] : ["subscription"],
      payload,
      created_at: unixOf(now),
    }),
  };
}

/** A refund.* webhook event as Razorpay sends it (13B-07). */
export function refundEvent(type: "refund.processed" | "refund.failed" | "refund.created", refund: ProviderRefund, now: Date): FakeWebhookEvent {
  return {
    eventId: newId("evt"),
    body: JSON.stringify({
      entity: "event",
      account_id: "acc_FakeAccount0001",
      event: type,
      contains: ["refund"],
      payload: { refund: { entity: refund } },
      created_at: unixOf(now),
    }),
  };
}

export interface FakeBillingOptions {
  now: () => Date;
  webhookSecret?: string;
}

export class FakeBillingProvider implements BillingProvider {
  readonly name = "fake" as const;
  private readonly now: () => Date;
  private readonly webhookSecret: string | undefined;

  constructor(options: FakeBillingOptions) {
    this.now = options.now;
    this.webhookSecret = options.webhookSecret;
  }

  private sub(id: string): FakeSub {
    const sub = store().subs.get(id);
    if (!sub) throw new BillingProviderError("provider_not_found", false, 404, "BAD_REQUEST_ERROR");
    return sub;
  }

  // -- BillingProvider ----------------------------------------------------------------------------------------------------
  async createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription> {
    const now = this.now();
    // Razorpay: "the offer must be valid and unexpired" at creation (SUB §14.1).
    if (input.offerId && !store().offers.has(input.offerId)) throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    const sub: FakeSub = {
      id: newId("sub"),
      entity: "subscription",
      plan_id: input.planId,
      customer_id: null,
      status: "created",
      current_start: null,
      current_end: null,
      ended_at: null,
      charge_at: input.startAt ?? unixOf(now),
      start_at: input.startAt ?? unixOf(now),
      end_at: null,
      auth_attempts: 0,
      total_count: input.totalCount,
      paid_count: 0,
      customer_notify: false,
      created_at: unixOf(now),
      offer_id: input.offerId ?? null,
      notes: { ...input.notes },
      payment_method: null,
      authenticated_at: null,
      failures: 0,
      cancelAtCycleEnd: false,
      chargePaise: FAKE_DEFAULT_CHARGE_PAISE,
    };
    store().subs.set(sub.id, sub);
    return publicSub(sub);
  }

  async cancelSubscription(id: string, input: { atCycleEnd: boolean }): Promise<ProviderSubscription> {
    const sub = this.sub(id);
    // Razorpay refuses cancel_at_cycle_end before the first cycle (SUB §5.3); so does the Fake.
    if (input.atCycleEnd && sub.status !== "active") throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    if (input.atCycleEnd) sub.cancelAtCycleEnd = true;
    else {
      sub.status = "cancelled";
      sub.ended_at = unixOf(this.now());
    }
    return publicSub(sub);
  }

  async fetchSubscription(id: string): Promise<ProviderSubscription> {
    return publicSub(this.sub(id));
  }

  async fetchInvoices(subscriptionId: string): Promise<ProviderInvoice[]> {
    return [...store().invoices.values()]
      .filter((i) => i.subscription_id === subscriptionId)
      // Newest first; invoices of the same second keep reverse insertion order (stable sort over the reversed Map order),
      // never a tie-break on the random id.
      .reverse()
      .sort((a, b) => b.created_at - a.created_at);
  }

  async fetchPayment(paymentId: string): Promise<ProviderPayment> {
    const payment = store().payments.get(paymentId);
    if (!payment) throw new BillingProviderError("provider_not_found", false, 404, "BAD_REQUEST_ERROR");
    const refunded = [...store().refunds.values()].filter((r) => r.payment_id === paymentId && r.status === "processed").reduce((n, r) => n + r.amount, 0);
    return { ...payment, amount_refunded: refunded };
  }

  async refund(paymentId: string, input: RefundInput): Promise<ProviderRefund> {
    const payment = await this.fetchPayment(paymentId);
    const existing = [...store().refunds.values()].find((r) => r.payment_id === paymentId && r.receipt === input.receipt);
    if (existing) return { ...existing };
    const refunded = [...store().refunds.values()].filter((r) => r.payment_id === paymentId).reduce((n, r) => n + r.amount, 0);
    if (payment.status !== "captured" || input.amountPaise <= 0 || refunded + input.amountPaise > payment.amount) {
      throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    }
    const refund: ProviderRefund = {
      id: newId("rfnd"),
      entity: "refund",
      payment_id: paymentId,
      amount: input.amountPaise,
      status: "processed",
      receipt: input.receipt,
      created_at: unixOf(this.now()),
      speed_processed: input.speed === "optimum" ? "instant" : "normal",
    };
    store().refunds.set(refund.id, refund);
    return { ...refund };
  }

  async fetchRefunds(paymentId: string): Promise<ProviderRefund[]> {
    return [...store().refunds.values()].filter((r) => r.payment_id === paymentId).map((r) => ({ ...r }));
  }

  async fetchCustomer(id: string): Promise<ProviderCustomer> {
    return { id, entity: "customer", created_at: unixOf(this.now()) };
  }

  verifyWebhook(rawBody: string, signature: string | null): boolean {
    return this.webhookSecret ? verifyRazorpaySignature(rawBody, signature, this.webhookSecret) : false;
  }

  verifyCheckoutSignature(input: { paymentId: string; subscriptionId: string; signature: string }): boolean {
    // The Fake checkout (D-19) signs `payment_id|subscription_id` with the webhook secret it shares with the server.
    if (!this.webhookSecret) return false;
    return verifyRazorpaySignature(`${input.paymentId}|${input.subscriptionId}`, input.signature, this.webhookSecret);
  }

  /** The Fake checkout's signature for a payment (13B-02's same-shaped modal, D-19). */
  checkoutSignature(paymentId: string, subscriptionId: string): string | null {
    return this.webhookSecret ? signRazorpayWebhook(`${paymentId}|${subscriptionId}`, this.webhookSecret) : null;
  }

  // -- control (the dev route and the specs) --------------------------------------------------------------------------------
  private payment(sub: FakeSub, amount: number, status: ProviderPayment["status"], method: "upi" | "card", at: Date): ProviderPayment {
    const invoice: ProviderInvoice = {
      id: newId("inv"),
      entity: "invoice",
      subscription_id: sub.id,
      payment_id: null,
      status: status === "captured" ? "paid" : "issued",
      amount,
      amount_paid: status === "captured" ? amount : 0,
      billing_start: sub.current_start,
      billing_end: sub.current_end,
      paid_at: status === "captured" ? unixOf(at) : null,
      created_at: unixOf(at),
    };
    const payment: ProviderPayment = {
      id: newId("pay"),
      entity: "payment",
      amount,
      currency: "INR",
      status,
      method,
      invoice_id: invoice.id,
      vpa: method === "upi" ? "synthetic.owner@okfake" : null,
      card: method === "card" ? { last4: "1111", network: "Visa" } : null,
      created_at: unixOf(at),
      error_code: status === "failed" ? "BAD_REQUEST_ERROR" : null,
    };
    invoice.payment_id = payment.id;
    store().invoices.set(invoice.id, invoice);
    store().payments.set(payment.id, payment);
    return payment;
  }

  /** The owner authorised the mandate (₹5 token, auto-refunded): `created` → `authenticated`. */
  authenticate(id: string, method: "upi" | "card" = "upi"): FakeWebhookEvent {
    const sub = this.sub(id);
    if (sub.status !== "created") throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    const now = this.now();
    const token = this.payment(sub, FAKE_TOKEN_PAISE, "refunded", method, now);
    sub.status = "authenticated";
    sub.auth_attempts += 1;
    sub.payment_method = method;
    sub.authenticated_at = unixOf(now);
    return event("subscription.authenticated", sub, token, now);
  }

  /** The scheduled debit ran: success → `active` (a new period), failure → `pending`, the fourth failure → `halted`. */
  charge(id: string, success: boolean): FakeWebhookEvent {
    const sub = this.sub(id);
    if (!["authenticated", "active", "pending"].includes(sub.status)) {
      throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    }
    const now = this.now();
    if (sub.cancelAtCycleEnd && sub.status === "active") {
      sub.status = "cancelled";
      sub.ended_at = unixOf(now);
      return event("subscription.cancelled", sub, null, now);
    }
    const method = sub.payment_method === "card" ? "card" : "upi";
    if (!success) {
      const failed = this.payment(sub, sub.chargePaise, "failed", method, now);
      sub.failures += 1;
      sub.status = sub.failures >= FAKE_FAILURES_TO_HALT ? "halted" : "pending";
      return event(sub.status === "halted" ? "subscription.halted" : "subscription.pending", sub, failed, now);
    }
    const start = sub.status === "pending" && sub.current_end !== null ? sub.current_end : (sub.charge_at ?? unixOf(now));
    sub.current_start = sub.paid_count === 0 ? Math.min(start, unixOf(now)) : start;
    sub.current_end = addMonthUnix(sub.current_start);
    sub.charge_at = sub.current_end;
    // 13B-06: a linked flat offer discounts its cycles (counted from the first charged cycle).
    const offer = sub.offer_id ? store().offers.get(sub.offer_id) : undefined;
    const discounted = offer && (offer.cycles === null || sub.paid_count < offer.cycles) ? offer.amountPaise : 0;
    sub.paid_count += 1;
    sub.failures = 0;
    sub.status = "active";
    const paid = this.payment(sub, sub.chargePaise - discounted, "captured", method, now);
    return event("subscription.charged", sub, paid, now);
  }

  /** The owner revoked the mandate from the UPI app: `cancelled` now. */
  revoke(id: string): FakeWebhookEvent {
    const sub = this.sub(id);
    const now = this.now();
    sub.status = "cancelled";
    sub.ended_at = unixOf(now);
    return event("subscription.cancelled", sub, null, now);
  }

  /** Registers a Dashboard offer (13B-06; Razorpay has no create-offer API). */
  registerOffer(offerId: string, offer: FakeOffer): void {
    store().offers.set(offerId, { ...offer });
  }

  /**
   * A refund made by hand in the Razorpay Dashboard (13B-07: reconcile imports it): no receipt of ours. Returns the refund.processed
   * webhook event Razorpay would send.
   */
  dashboardRefund(paymentId: string, amountPaise: number): FakeWebhookEvent {
    const payment = store().payments.get(paymentId);
    const refunded = [...store().refunds.values()].filter((r) => r.payment_id === paymentId).reduce((n, r) => n + r.amount, 0);
    if (!payment || payment.status !== "captured" || amountPaise <= 0 || refunded + amountPaise > payment.amount) {
      throw new BillingProviderError("provider_rejected", false, 400, "BAD_REQUEST_ERROR");
    }
    const now = this.now();
    const refund: ProviderRefund = {
      id: newId("rfnd"),
      entity: "refund",
      payment_id: paymentId,
      amount: amountPaise,
      status: "processed",
      receipt: null,
      created_at: unixOf(now),
    };
    store().refunds.set(refund.id, refund);
    return refundEvent("refund.processed", refund, now);
  }

  /**
   * 13B-08b (ADV-4), specs only: a second refund under an existing receipt, as a provider that did not honour the receipt would
   * make it (the Fake's own `refund` dedupes by receipt).
   */
  duplicateRefund(paymentId: string, receipt: string, amountPaise: number): ProviderRefund {
    const refund: ProviderRefund = {
      id: newId("rfnd"),
      entity: "refund",
      payment_id: paymentId,
      amount: amountPaise,
      status: "processed",
      receipt,
      created_at: unixOf(this.now()),
      speed_processed: "normal",
    };
    store().refunds.set(refund.id, refund);
    return { ...refund };
  }

  /** Sets the per-charge amount (the plan price's charge, or a discounted offer amount). */
  setChargeAmount(id: string, paise: number): void {
    this.sub(id).chargePaise = paise;
  }

  /** Drops every subscription, payment, invoice and refund (specs). */
  static reset(): void {
    const s = store();
    s.subs.clear();
    s.payments.clear();
    s.invoices.clear();
    s.refunds.clear();
    s.offers.clear();
  }
}

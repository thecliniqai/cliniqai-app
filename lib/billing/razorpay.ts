/**
 * Razorpay Subscriptions over plain `fetch` (V2-13b 13B-01, D-1: no SDK; SUB §3.3, §10.1).
 *
 * The REST calls used: create / fetch / cancel subscription, fetch the subscription's invoices, fetch a payment, refund a payment,
 * fetch a payment's refunds, fetch a customer. Basic auth (key id : key secret), a 10 s timeout per call combined with the caller's
 * signal, no retries inside a request (the job queue retries), no redirects followed. Errors are {@link BillingProviderError} with a
 * machine code: no provider message or body ever reaches a log or a job row (it can carry contact data).
 *
 * The webhook and checkout signatures are local HMAC checks (lib/billing/webhook.ts).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { verifyRazorpaySignature } from "./webhook";
import {
  BillingProviderError,
  PROVIDER_ID_PATTERN,
  type BillingProvider,
  type CallOptions,
  type CreateSubscriptionInput,
  type ProviderCustomer,
  type ProviderInvoice,
  type ProviderPayment,
  type ProviderRefund,
  type ProviderSubscription,
  type RefundInput,
} from "./provider";

export const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";
export const RAZORPAY_TIMEOUT_MS = 10_000;

const providerId = z.string().regex(PROVIDER_ID_PATTERN);
const unix = z.number().int().nonnegative().nullable();

const subscriptionSchema = z
  .object({
    id: providerId,
    entity: z.literal("subscription"),
    plan_id: z.string().nullable().optional(),
    customer_id: z.string().nullable().optional(),
    status: z.enum(["created", "authenticated", "active", "pending", "halted", "cancelled", "completed", "expired", "paused", "resumed"]),
    current_start: unix.optional(),
    current_end: unix.optional(),
    ended_at: unix.optional(),
    charge_at: unix.optional(),
    start_at: unix.optional(),
    end_at: unix.optional(),
    auth_attempts: z.number().int().nonnegative().optional(),
    total_count: z.number().int().nonnegative().optional(),
    paid_count: z.number().int().nonnegative(),
    customer_notify: z.union([z.boolean(), z.number()]).optional(),
    created_at: z.number().int().nonnegative(),
    offer_id: z.string().nullable().optional(),
    notes: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
    payment_method: z.string().nullable().optional(),
  })
  .passthrough();

const paymentSchema = z
  .object({
    id: providerId,
    entity: z.literal("payment"),
    amount: z.number().int().nonnegative(),
    currency: z.string(),
    status: z.enum(["created", "authorized", "captured", "refunded", "failed"]),
    method: z.string().nullable().optional(),
    invoice_id: z.string().nullable().optional(),
    vpa: z.string().nullable().optional(),
    card: z.object({ last4: z.string().nullable().optional(), network: z.string().nullable().optional() }).passthrough().nullable().optional(),
    created_at: z.number().int().nonnegative(),
    error_code: z.string().nullable().optional(),
    amount_refunded: z.number().int().nonnegative().nullable().optional(),
  })
  .passthrough();

const invoiceSchema = z
  .object({
    id: providerId,
    entity: z.literal("invoice"),
    subscription_id: z.string().nullable().optional(),
    payment_id: z.string().nullable().optional(),
    status: z.string(),
    amount: z.number().int().nonnegative(),
    amount_paid: z.number().int().nonnegative().nullable().optional(),
    billing_start: unix.optional(),
    billing_end: unix.optional(),
    paid_at: unix.optional(),
    created_at: z.number().int().nonnegative(),
  })
  .passthrough();

const refundSchema = z
  .object({
    id: providerId,
    entity: z.literal("refund"),
    payment_id: providerId,
    amount: z.number().int().nonnegative(),
    status: z.enum(["pending", "processed", "failed"]),
    receipt: z.string().nullable().optional(),
    created_at: z.number().int().nonnegative(),
    speed_processed: z.string().nullable().optional(),
  })
  .passthrough();

const customerSchema = z.object({ id: providerId, entity: z.literal("customer"), created_at: z.number().int().nonnegative() }).passthrough();

const collection = <T extends z.ZodTypeAny>(item: T) => z.object({ entity: z.literal("collection"), items: z.array(item) }).passthrough();

const RAZORPAY_ERROR_CODE = /^[A-Z_]{1,64}$/;

export interface RazorpayProviderOptions {
  keyId: string;
  keySecret: string;
  webhookSecret?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** Defaults to the global fetch at call time (the Vitest MSW lane swaps it). */
  fetch?: typeof fetch;
}

function assertId(value: string): string {
  if (!PROVIDER_ID_PATTERN.test(value)) throw new BillingProviderError("provider_rejected", false);
  return value;
}

export class RazorpayProvider implements BillingProvider {
  readonly name = "razorpay" as const;
  private readonly auth: string;
  private readonly keySecret: string;
  private readonly webhookSecret: string | undefined;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: RazorpayProviderOptions) {
    if (!options.keyId || !options.keySecret) throw new BillingProviderError("billing_not_configured", false);
    this.auth = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`, "utf8").toString("base64")}`;
    this.keySecret = options.keySecret;
    this.webhookSecret = options.webhookSecret;
    this.baseUrl = (options.baseUrl ?? RAZORPAY_API_BASE).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? RAZORPAY_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
  }

  private async call<T extends z.ZodTypeAny>(
    method: "GET" | "POST",
    path: string,
    schema: T,
    body: Record<string, unknown> | undefined,
    opts: CallOptions | undefined,
  ): Promise<z.infer<T>> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    const doFetch = this.fetchImpl ?? globalThis.fetch;
    let response: Response;
    let text: string;
    try {
      response = await doFetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: this.auth,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        cache: "no-store",
        signal,
      });
      text = await response.text();
    } catch {
      if (opts?.signal?.aborted) throw new BillingProviderError("provider_aborted", true);
      if (timeout.aborted) throw new BillingProviderError("provider_timeout", true);
      throw new BillingProviderError("provider_unavailable", true);
    }

    if (!response.ok) {
      let providerCode: string | null = null;
      try {
        const code = (JSON.parse(text) as { error?: { code?: unknown } })?.error?.code;
        providerCode = typeof code === "string" && RAZORPAY_ERROR_CODE.test(code) ? code : null;
      } catch {
        providerCode = null;
      }
      const status = response.status;
      if (status === 401 || status === 403) throw new BillingProviderError("provider_auth", false, status, providerCode);
      if (status === 404) throw new BillingProviderError("provider_not_found", false, status, providerCode);
      if (status === 429) throw new BillingProviderError("provider_rate_limited", true, status, providerCode);
      if (status >= 500) throw new BillingProviderError("provider_unavailable", true, status, providerCode);
      throw new BillingProviderError("provider_rejected", false, status, providerCode);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new BillingProviderError("provider_bad_response", true, response.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new BillingProviderError("provider_bad_response", true, response.status);
    return parsed.data;
  }

  private static subscription(raw: z.infer<typeof subscriptionSchema>): ProviderSubscription {
    return {
      id: raw.id,
      entity: "subscription",
      plan_id: raw.plan_id ?? null,
      customer_id: raw.customer_id ?? null,
      status: raw.status,
      current_start: raw.current_start ?? null,
      current_end: raw.current_end ?? null,
      ended_at: raw.ended_at ?? null,
      charge_at: raw.charge_at ?? null,
      start_at: raw.start_at ?? null,
      end_at: raw.end_at ?? null,
      auth_attempts: raw.auth_attempts ?? 0,
      total_count: raw.total_count ?? 0,
      paid_count: raw.paid_count,
      customer_notify: raw.customer_notify === true || raw.customer_notify === 1,
      created_at: raw.created_at,
      offer_id: raw.offer_id ?? null,
      notes: (raw.notes as ProviderSubscription["notes"]) ?? [],
      payment_method: raw.payment_method ?? null,
    };
  }

  async createSubscription(input: CreateSubscriptionInput, opts?: CallOptions): Promise<ProviderSubscription> {
    const raw = await this.call(
      "POST",
      "/subscriptions",
      subscriptionSchema,
      {
        plan_id: assertId(input.planId),
        total_count: input.totalCount,
        customer_notify: 0,
        quantity: 1,
        ...(input.startAt !== undefined ? { start_at: input.startAt } : {}),
        ...(input.offerId ? { offer_id: assertId(input.offerId) } : {}),
        notes: input.notes,
      },
      opts,
    );
    return RazorpayProvider.subscription(raw);
  }

  async cancelSubscription(id: string, input: { atCycleEnd: boolean }, opts?: CallOptions): Promise<ProviderSubscription> {
    const raw = await this.call(
      "POST",
      `/subscriptions/${assertId(id)}/cancel`,
      subscriptionSchema,
      { cancel_at_cycle_end: input.atCycleEnd ? 1 : 0 },
      opts,
    );
    return RazorpayProvider.subscription(raw);
  }

  async fetchSubscription(id: string, opts?: CallOptions): Promise<ProviderSubscription> {
    return RazorpayProvider.subscription(await this.call("GET", `/subscriptions/${assertId(id)}`, subscriptionSchema, undefined, opts));
  }

  async fetchInvoices(subscriptionId: string, opts?: CallOptions): Promise<ProviderInvoice[]> {
    const raw = await this.call(
      "GET",
      `/invoices?subscription_id=${encodeURIComponent(assertId(subscriptionId))}&count=10`,
      collection(invoiceSchema),
      undefined,
      opts,
    );
    return raw.items
      .map(
        (i): ProviderInvoice => ({
          id: i.id,
          entity: "invoice",
          subscription_id: i.subscription_id ?? null,
          payment_id: i.payment_id ?? null,
          status: i.status,
          amount: i.amount,
          amount_paid: i.amount_paid ?? null,
          billing_start: i.billing_start ?? null,
          billing_end: i.billing_end ?? null,
          paid_at: i.paid_at ?? null,
          created_at: i.created_at,
        }),
      )
      .sort((a, b) => b.created_at - a.created_at);
  }

  async fetchPayment(paymentId: string, opts?: CallOptions): Promise<ProviderPayment> {
    const raw = await this.call("GET", `/payments/${assertId(paymentId)}?expand[]=card`, paymentSchema, undefined, opts);
    return {
      id: raw.id,
      entity: "payment",
      amount: raw.amount,
      currency: raw.currency,
      status: raw.status,
      method: raw.method ?? null,
      invoice_id: raw.invoice_id ?? null,
      vpa: raw.vpa ?? null,
      card: raw.card ? { last4: raw.card.last4 ?? null, network: raw.card.network ?? null } : null,
      created_at: raw.created_at,
      error_code: raw.error_code ?? null,
      amount_refunded: raw.amount_refunded ?? null,
    };
  }

  async refund(paymentId: string, input: RefundInput, opts?: CallOptions): Promise<ProviderRefund> {
    if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) throw new BillingProviderError("provider_rejected", false);
    const raw = await this.call(
      "POST",
      `/payments/${assertId(paymentId)}/refund`,
      refundSchema,
      { amount: input.amountPaise, speed: input.speed ?? "normal", receipt: input.receipt },
      opts,
    );
    return { ...raw, entity: "refund", receipt: raw.receipt ?? null };
  }

  /** Every refund of the payment (13B-08b ADV-4: pages of 100, at most 10 pages). */
  async fetchRefunds(paymentId: string, opts?: CallOptions): Promise<ProviderRefund[]> {
    const out: ProviderRefund[] = [];
    for (let page = 0; page < 10; page += 1) {
      const raw = await this.call(
        "GET",
        `/payments/${assertId(paymentId)}/refunds?count=100&skip=${page * 100}`,
        collection(refundSchema),
        undefined,
        opts,
      );
      out.push(...raw.items.map((r) => ({ ...r, entity: "refund" as const, receipt: r.receipt ?? null })));
      if (raw.items.length < 100) break;
    }
    return out;
  }

  async fetchCustomer(id: string, opts?: CallOptions): Promise<ProviderCustomer> {
    const raw = await this.call("GET", `/customers/${assertId(id)}`, customerSchema, undefined, opts);
    return { id: raw.id, entity: "customer", created_at: raw.created_at };
  }

  verifyWebhook(rawBody: string, signature: string | null): boolean {
    return this.webhookSecret ? verifyRazorpaySignature(rawBody, signature, this.webhookSecret) : false;
  }

  verifyCheckoutSignature(input: { paymentId: string; subscriptionId: string; signature: string }): boolean {
    if (!/^[0-9a-f]{64}$/i.test(input.signature)) return false;
    const expected = createHmac("sha256", this.keySecret).update(`${input.paymentId}|${input.subscriptionId}`).digest();
    const given = Buffer.from(input.signature, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
}

/**
 * The billing provider seam (V2-13b 13B-01; SUBSCRIPTIONS_AND_PLANS.md §3.3, §10.1; decisions D-1, D-2, D-4, CTO-1).
 *
 * One interface, two implementations: `RazorpayProvider` (lib/billing/razorpay.ts, a fetch adapter over the REST calls below, no
 * SDK) and `FakeBillingProvider` (lib/billing/fake-provider.ts, in-process state for the local tiers, the e2e server and the specs). The
 * entity shapes are Razorpay's (times in unix seconds), because Razorpay is the only real provider in v2.0; lib/billing/snapshot.ts
 * turns a fetched subscription (+ its latest payment) into the snapshot `billing_internal.apply_provider_state` applies.
 *
 * Provider truth only (D-4, SUB §10.1): callers apply what a provider FETCH returns, never a webhook body or a client payload.
 *
 * Room for later plans: 13B-02 createSubscription / verifyCheckoutSignature (mandate checkout), 13B-04 fetchInvoices /
 * fetchPayment (GST invoices), 13B-05 cancelSubscription (owner cancel/resume), 13B-06 offers (`offerId`), 13B-07 refund /
 * fetchRefunds. CTO-1 (deferred to v2.1): the multi-branch Recurring Payments mode adds `createRecurringMandate` (and its charge
 * call) as OPTIONAL members, so v2.0 implementations need not change.
 */

/** Razorpay's subscription statuses (also the Fake's). */
export type ProviderSubscriptionStatus =
  | "created"
  | "authenticated"
  | "active"
  | "pending"
  | "halted"
  | "cancelled"
  | "completed"
  | "expired"
  | "paused"
  | "resumed";

export interface ProviderSubscription {
  id: string;
  entity: "subscription";
  plan_id: string | null;
  customer_id: string | null;
  status: ProviderSubscriptionStatus;
  /** Unix seconds or null. */
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  charge_at: number | null;
  start_at: number | null;
  end_at: number | null;
  auth_attempts: number;
  total_count: number;
  paid_count: number;
  customer_notify: boolean;
  created_at: number;
  offer_id: string | null;
  /** `notes` as set at creation: `tenant_id` and `subject` (`base` / `addon`). Razorpay returns `[]` when empty. */
  notes: Record<string, string> | unknown[];
  payment_method?: string | null;
  /** The Fake only: when the mandate was authenticated (Razorpay does not report it; the trial then starts at the apply time). */
  authenticated_at?: number | null;
}

export type ProviderPaymentStatus = "created" | "authorized" | "captured" | "refunded" | "failed";

export interface ProviderPayment {
  id: string;
  entity: "payment";
  amount: number;
  currency: string;
  status: ProviderPaymentStatus;
  method: string | null;
  invoice_id: string | null;
  /** UPI address (masked before it is stored anywhere: snapshot.ts keeps the handle only). */
  vpa?: string | null;
  card?: { last4?: string | null; network?: string | null } | null;
  created_at: number;
  error_code?: string | null;
  /** 13B-07: the paise refunded so far (Razorpay `amount_refunded`); reconcile compares it with our processed refunds. */
  amount_refunded?: number | null;
}

export interface ProviderInvoice {
  id: string;
  entity: "invoice";
  subscription_id: string | null;
  payment_id: string | null;
  status: string;
  amount: number;
  amount_paid: number | null;
  billing_start: number | null;
  billing_end: number | null;
  paid_at: number | null;
  created_at: number;
}

export interface ProviderRefund {
  id: string;
  entity: "refund";
  payment_id: string;
  amount: number;
  status: "pending" | "processed" | "failed";
  receipt: string | null;
  created_at: number;
  /** 13B-07: `normal` or `instant` (an `optimum` request that fell back reports `normal`). */
  speed_processed?: string | null;
}

export interface ProviderCustomer {
  id: string;
  entity: "customer";
  created_at: number;
}

export interface CreateSubscriptionInput {
  planId: string;
  /** Unix seconds of the first charge (= trial end); omitted = immediate start (repeat owner, re-purchase). */
  startAt?: number;
  /** 120 = ten years, effectively open-ended (SUB §5.1). */
  totalCount: number;
  /** Always false: Razorpay must not send its own receipts beside our GST invoice (SUB §3.3). */
  customerNotify: false;
  notes: { tenant_id: string; subject: "base" | `addon:${string}`; redemption_id?: string };
  /** 13B-06: the provider offer for a percent/amount coupon (D-15). */
  offerId?: string;
}

export interface RefundInput {
  amountPaise: number;
  /** Our idempotency reference (13B-07): one refund per receipt. */
  receipt: string;
  speed?: "normal" | "optimum";
}

export interface CallOptions {
  /** The job's abort signal (the runner aborts after the handler's bound); combined with the adapter's own 10 s timeout. */
  signal?: AbortSignal;
}

export interface BillingProvider {
  readonly name: "razorpay" | "fake";
  createSubscription(input: CreateSubscriptionInput, opts?: CallOptions): Promise<ProviderSubscription>;
  /** `atCycleEnd: false` cancels now (the only option before the first charge, SUB §5.3). */
  cancelSubscription(id: string, input: { atCycleEnd: boolean }, opts?: CallOptions): Promise<ProviderSubscription>;
  fetchSubscription(id: string, opts?: CallOptions): Promise<ProviderSubscription>;
  /** The subscription's invoices, newest first. */
  fetchInvoices(subscriptionId: string, opts?: CallOptions): Promise<ProviderInvoice[]>;
  fetchPayment(paymentId: string, opts?: CallOptions): Promise<ProviderPayment>;
  refund(paymentId: string, input: RefundInput, opts?: CallOptions): Promise<ProviderRefund>;
  fetchRefunds(paymentId: string, opts?: CallOptions): Promise<ProviderRefund[]>;
  fetchCustomer(id: string, opts?: CallOptions): Promise<ProviderCustomer>;
  /** HMAC-SHA256 of the raw body with the webhook secret, compared in constant time. */
  verifyWebhook(rawBody: string, signature: string | null): boolean;
  /** Checkout handler result: HMAC-SHA256(`payment_id|subscription_id`, key secret) (13B-02 uses it). */
  verifyCheckoutSignature(input: { paymentId: string; subscriptionId: string; signature: string }): boolean;
}

/** Machine codes only (they reach job `last_error` and logs); never a provider message or body. */
export type BillingProviderErrorCode =
  | "billing_not_configured"
  | "provider_timeout"
  | "provider_aborted"
  | "provider_unavailable"
  | "provider_rate_limited"
  | "provider_auth"
  | "provider_not_found"
  | "provider_rejected"
  | "provider_bad_response";

export class BillingProviderError extends Error {
  readonly code: BillingProviderErrorCode;
  readonly retryable: boolean;
  /** HTTP status when the provider answered (never the body). */
  readonly status: number | null;
  /** Razorpay's machine error code (`BAD_REQUEST_ERROR`), when it is one. */
  readonly providerCode: string | null;
  constructor(code: BillingProviderErrorCode, retryable: boolean, status: number | null = null, providerCode: string | null = null) {
    super(code);
    this.name = "BillingProviderError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.providerCode = providerCode;
  }
}

/** Provider ids as Razorpay issues them (`sub_…`, `pay_…`, `inv_…`, `plan_…`); also the database CHECK shape. */
export const PROVIDER_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

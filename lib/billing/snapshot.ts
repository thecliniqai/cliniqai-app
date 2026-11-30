/**
 * Provider entities → the snapshot `billing_internal.apply_provider_state` applies (V2-13b 13B-01; SUB §10.1).
 *
 * Built only from a provider FETCH (the subscription and its latest payment), never from a webhook body. Carries no PII: ids,
 * statuses, counts, times, amounts and a masked mandate label (the UPI handle `…@okhdfc` or `•••• 1234`, never the full address).
 * The shape is checked again in SQL (`billing_internal.snapshot_assert`).
 */
import type { PaymentStatus, ProviderSnapshot, ProviderStatus } from "./lifecycle";
import { PROVIDER_STATUSES } from "./lifecycle";
import type { ProviderPayment, ProviderSubscription } from "./provider";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLAN_ID = /^[A-Za-z0-9_]{1,64}$/;
const PAYMENT_STATUSES: readonly PaymentStatus[] = ["created", "authorized", "captured", "failed", "refunded"];

function isoFromUnix(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

/** The masked mandate label: the UPI handle only (`…@okhdfc`), or the card's last four digits. */
export function maskedMandate(payment: ProviderPayment | null): ProviderSnapshot["mandate"] {
  if (!payment) return null;
  if (payment.method === "upi") {
    const handle = typeof payment.vpa === "string" ? /@([A-Za-z0-9.-]{1,40})$/.exec(payment.vpa)?.[1] : undefined;
    return { method: "upi", display: handle ? `…@${handle}` : null };
  }
  if (payment.method === "card") {
    const last4 = payment.card?.last4;
    return { method: "card", display: typeof last4 === "string" && /^[0-9]{4}$/.test(last4) ? `•••• ${last4}` : null };
  }
  return null;
}

function notesTenant(notes: ProviderSubscription["notes"]): string | null {
  if (!notes || Array.isArray(notes)) return null;
  const value = (notes as Record<string, unknown>).tenant_id;
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/**
 * The snapshot of `subscription` (and its latest payment, if any) as fetched at `fetchedAt`. The mandate label comes from the
 * latest payment whose method is a mandate method.
 */
export function toSnapshot(subscription: ProviderSubscription, payment: ProviderPayment | null, fetchedAt: Date): ProviderSnapshot {
  const status = (PROVIDER_STATUSES as readonly string[]).includes(subscription.status)
    ? (subscription.status as ProviderStatus)
    : "created";
  const paymentAt = payment ? isoFromUnix(payment.created_at) : null;
  return {
    provider: "razorpay",
    subscription_id: subscription.id,
    tenant_id: notesTenant(subscription.notes),
    plan_id: typeof subscription.plan_id === "string" && PLAN_ID.test(subscription.plan_id) ? subscription.plan_id : null,
    status,
    authenticated_at: isoFromUnix(subscription.authenticated_at ?? null),
    start_at: isoFromUnix(subscription.start_at),
    current_start: isoFromUnix(subscription.current_start),
    current_end: isoFromUnix(subscription.current_end),
    charge_at: isoFromUnix(subscription.charge_at),
    ended_at: isoFromUnix(subscription.ended_at),
    paid_count: Number.isInteger(subscription.paid_count) && subscription.paid_count >= 0 ? subscription.paid_count : 0,
    latest_payment:
      payment && paymentAt && PAYMENT_STATUSES.includes(payment.status)
        ? { id: payment.id, status: payment.status, amount_paise: Math.max(0, Math.trunc(payment.amount)), at: paymentAt }
        : null,
    mandate: maskedMandate(payment),
    fetched_at: fetchedAt.toISOString(),
  };
}

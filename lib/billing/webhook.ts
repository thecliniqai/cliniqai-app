/**
 * Razorpay webhook primitives (V2-13b 13B-01; SUB §10.1; threat T-13B-01, T-13B-11).
 *
 * - `verifyRazorpaySignature`: HMAC-SHA256 of the RAW body (the exact bytes received) with the webhook secret, hex, compared with
 *   `timingSafeEqual` on two 32-byte buffers; any other header shape is a mismatch.
 * - `minimiseWebhookEvent`: the event type, the subscription id and the PII-minimised payload stored in
 *   `billing_internal.provider_webhook_events` (ids, statuses, amounts, currency, method kind; never contact, email, VPA, card,
 *   notes or addresses). The stored payload is evidence only: nothing is applied from it (the job fetches the provider).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** The route refuses a larger body (413) before verifying anything. */
export const WEBHOOK_MAX_BYTES = 256 * 1024;
/** `x-razorpay-event-id`: required; the dedupe key. */
export const WEBHOOK_EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_TYPE_PATTERN = /^[a-z][a-z_]*(\.[a-z][a-z_]*){1,3}$/;
const PROVIDER_ID = /^[A-Za-z0-9_]{1,64}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

export function signRazorpayWebhook(rawBody: string | Uint8Array, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function verifyRazorpaySignature(rawBody: string | Uint8Array, signature: string | null | undefined, secret: string): boolean {
  if (!secret || typeof signature !== "string" || !SIGNATURE_PATTERN.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(signature, "hex");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}
function entityOf(payload: Json | null, key: string): Json | null {
  return obj(obj(payload?.[key])?.entity);
}
function id(value: unknown): string | null {
  return typeof value === "string" && PROVIDER_ID.test(value) ? value : null;
}
function word(value: unknown): string | null {
  return typeof value === "string" && /^[a-z_]{1,32}$/.test(value) ? value : null;
}
function int(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
function pick(entity: Json | null, fields: Record<string, (v: unknown) => unknown>): Json | undefined {
  if (!entity) return undefined;
  const out: Json = {};
  for (const [key, keep] of Object.entries(fields)) {
    const value = keep(entity[key]);
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

export interface MinimisedWebhookEvent {
  eventType: string;
  subscriptionId: string | null;
  payload: Json;
}

/** The type, subscription and minimised payload of a parsed webhook body; null when it is not a Razorpay event shape. */
export function minimiseWebhookEvent(body: unknown): MinimisedWebhookEvent | null {
  const root = obj(body);
  if (!root) return null;
  const eventType = typeof root.event === "string" && EVENT_TYPE_PATTERN.test(root.event) && root.event.length <= 64 ? root.event : null;
  if (!eventType) return null;
  const payload = obj(root.payload);
  const subscription = entityOf(payload, "subscription");
  const payment = entityOf(payload, "payment");
  const invoice = entityOf(payload, "invoice");
  const refund = entityOf(payload, "refund");
  const subscriptionId = id(subscription?.id) ?? id(invoice?.subscription_id) ?? null;
  const minimised: Json = {
    event: eventType,
    created_at: int(root.created_at),
    subscription: pick(subscription, {
      id,
      status: word,
      plan_id: id,
      paid_count: int,
      current_start: int,
      current_end: int,
      charge_at: int,
    }),
    payment: pick(payment, { id, status: word, amount: int, currency: (v) => (v === "INR" ? v : null), method: word, invoice_id: id }),
    invoice: pick(invoice, { id, status: word, subscription_id: id, payment_id: id, amount: int }),
    refund: pick(refund, { id, payment_id: id, amount: int, status: word }),
  };
  for (const key of Object.keys(minimised)) if (minimised[key] === undefined || minimised[key] === null) delete minimised[key];
  return { eventType, subscriptionId, payload: minimised };
}

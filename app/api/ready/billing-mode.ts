/**
 * V2-15 15-03 (D-6): pieces of `/api/ready` kept out of the route module (a route file may export only its handlers).
 */

/** The Razorpay key mode only (from the key id's prefix); never a key, a key secret or a webhook secret. */
export type BillingKeyMode = "live" | "test" | "off";

/**
 * `live` / `test` from the key id prefix (`rzp_live_` / `rzp_test_`) when the billing provider is Razorpay; `off` for the
 * fake provider, no key id, or any other value. Pure: the caller passes the parsed environment.
 */
export function billingKeyMode(env: { BILLING_PROVIDER?: string; RAZORPAY_KEY_ID?: string }): BillingKeyMode {
  if (env.BILLING_PROVIDER !== "razorpay" || typeof env.RAZORPAY_KEY_ID !== "string") return "off";
  if (env.RAZORPAY_KEY_ID.startsWith("rzp_live_")) return "live";
  if (env.RAZORPAY_KEY_ID.startsWith("rzp_test_")) return "test";
  return "off";
}

/**
 * The limiter key space of `/api/ready` inside the shared `public.token_ip` policy: `ready:<client address>` (HMAC'd by
 * `lib/rate-limit/limit`), so readiness probes never spend a token page's or the CSP sink's budget, and vice versa.
 */
export const READY_RATE_KEY_PREFIX = "ready:";

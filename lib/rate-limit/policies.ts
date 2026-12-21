/**
 * V2-12A 12A-02 (D-14, P1-26, ADR-010): the rate-limit policies. The database holds the closed list
 * (`private.rate_limit_policies()`, migration 000160) and applies it; this table mirrors it for the callers (the policy
 * name, the scope that decides what the caller passes, and what happens when the limiter itself cannot answer).
 * tests/rate-limit/policies-db.spec.ts fails when the two lists differ.
 *
 * Scopes: `user`, `session` (the JWT's session id, V2-11 11-07) and `tenant` keys are derived by the database from the
 * session (the caller passes no key), `ip` keys
 * are the client address read from the platform header ({@link clientIp}), `internal` policies are called only from the
 * API v1 definer functions (12A-05) and are refused by `public.rate_limit_hit`.
 *
 * `onError`: `open` lets the request through (with a `ratelimit.unavailable` warning) when the limiter call fails, for
 * staff-only surfaces behind a session and a permission, where a database hiccup must not block the clinic's day;
 * `closed` refuses it, for anonymous surfaces and for actions that send something or cost money.
 */
export type RateLimitScope = "user" | "session" | "tenant" | "ip" | "internal";

export interface RateLimitPolicy {
  windowSeconds: number;
  limit: number;
  scope: RateLimitScope;
  onError: "open" | "closed";
}

export const RATE_LIMIT_POLICIES = {
  "api.key": { windowSeconds: 60, limit: 120, scope: "internal", onError: "closed" },
  "api.tenant": { windowSeconds: 60, limit: 600, scope: "internal", onError: "closed" },
  "ai.user": { windowSeconds: 60, limit: 10, scope: "user", onError: "closed" },
  "ai.tenant": { windowSeconds: 60, limit: 60, scope: "tenant", onError: "closed" },
  "search.patients": { windowSeconds: 60, limit: 120, scope: "user", onError: "open" },
  "search.medicines": { windowSeconds: 60, limit: 120, scope: "user", onError: "open" },
  "search.terminology": { windowSeconds: 60, limit: 120, scope: "user", onError: "open" },
  "public.token_ip": { windowSeconds: 60, limit: 30, scope: "ip", onError: "closed" },
  "invite.tenant": { windowSeconds: 3600, limit: 20, scope: "tenant", onError: "closed" },
  "session.status": { windowSeconds: 60, limit: 60, scope: "user", onError: "open" },
  "palette.user": { windowSeconds: 60, limit: 60, scope: "user", onError: "open" },
  // V2-11 11-07 (review MEDIUM-1): re-authentication and the email-change confirmation, per user and per session.
  "auth.reauth.user": { windowSeconds: 600, limit: 20, scope: "user", onError: "closed" },
  "auth.reauth.session": { windowSeconds: 600, limit: 10, scope: "session", onError: "closed" },
  // V2-11 11-07 (review MEDIUM-3): auth events per user, applied inside public.log_auth_event.
  "auth.event.user": { windowSeconds: 60, limit: 10, scope: "internal", onError: "closed" },
  // V2-13b 13B-02 (AUTH §3.1): signup code checks per address (the key is an HMAC of the normalised address, like the ip scope).
  "signup.verify": { windowSeconds: 900, limit: 5, scope: "ip", onError: "closed" },
  // V2-13b 13B-06 (SUB §14.5 step 2): coupon code checks per user and per address; the clinic's 20 per day is spent inside
  // billing_internal.coupon_preview (internal: the onboarding clinic is not `full`).
  "coupon.user": { windowSeconds: 900, limit: 5, scope: "user", onError: "closed" },
  "coupon.ip": { windowSeconds: 900, limit: 5, scope: "ip", onError: "closed" },
  "coupon.tenant": { windowSeconds: 86_400, limit: 20, scope: "internal", onError: "closed" },
  // V2-14 000203 (06-04a): client render-error reports per user; over it the report is dropped silently. Open on a limiter
  // fault: an error report never blocks a page.
  "client_error.user": { windowSeconds: 60, limit: 10, scope: "user", onError: "open" },
} as const satisfies Record<string, RateLimitPolicy>;

export type RateLimitPolicyName = keyof typeof RATE_LIMIT_POLICIES;

/** Policies a caller in this app may name (the `internal` ones are the database's own). */
export type AppRateLimitPolicyName = {
  [K in RateLimitPolicyName]: (typeof RATE_LIMIT_POLICIES)[K]["scope"] extends "internal" ? never : K;
}[RateLimitPolicyName];

export function isRateLimitPolicyName(value: unknown): value is RateLimitPolicyName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(RATE_LIMIT_POLICIES, value);
}

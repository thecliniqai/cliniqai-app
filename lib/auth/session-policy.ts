/**
 * V2-11 11-04 (D-8, AUTH_REDESIGN §3.6 AUTH-D2, FT-06): the session policy on Supabase Free. Pure and client-safe.
 *
 * The database enforces it where it cannot be skipped: the Custom Access Token hook (`private.session_age_token_hook`,
 * migration 000174) refuses to mint a token for a session older than {@link SESSION_MAX_AGE_SECONDS} or whose previous
 * refresh is older than {@link SESSION_IDLE_SECONDS}, and stamps every token it mints with `sess_iat` (the session's
 * creation). `proxy.ts` ends a session past the time-box between two refreshes from that claim alone (no database call).
 * The two numbers equal `private.session_policy_max_age_seconds()` / `private.session_policy_idle_seconds()`
 * (tests/auth/session-policy.spec.ts compares them).
 */
export const SESSION_MAX_AGE_SECONDS = 14 * 86_400;
export const SESSION_IDLE_SECONDS = 7 * 86_400;

/**
 * True when the token's session is past the 14-day time-box. A token without a readable `sess_iat` (minted before the
 * hook stamped it) is left to the hook: it refuses the next refresh, at most one token lifetime (15 min) later.
 */
export function sessionPastTimeBox(sessIat: unknown, nowMs: number = Date.now()): boolean {
  if (typeof sessIat !== "number" || !Number.isFinite(sessIat)) return false;
  return Math.floor(nowMs / 1000) - sessIat > SESSION_MAX_AGE_SECONDS;
}

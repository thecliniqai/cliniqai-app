import "server-only";

import { createClient } from "@/lib/supabase/server";
import { assertSessionLive, AuthUnavailableError, getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import { RECENT_AUTH_ACTIONS, type RecentAuthAction, type SensitiveAction } from "@/lib/auth/sensitive-actions";
import { requestMemo } from "@/lib/auth/request-memo";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import {
  RECENT_AUTH_MESSAGES,
  RECENT_AUTH_REQUIRED,
  recentAuthVerdict,
  type RecentAuthLevel,
  type RecentAuthMethod,
} from "@/lib/auth/recent-auth-rules";

export { RECENT_AUTH_REQUIRED, RECENT_AUTH_MESSAGES, type RecentAuthLevel, type RecentAuthMethod } from "@/lib/auth/recent-auth-rules";

/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5, §4.6; T-11-05): `requireRecentAuth(action, level)`, the server-side gate of the
 * actions in `RECENT_AUTH_ACTIONS` (`lib/auth/sensitive-actions.ts`). Each awaits it after its context guard and before any
 * write; `tests/auth/recent-auth-db.spec.ts` calls every listed entry point with a stale session and expects the refusal.
 *
 * - The factor facts come from the database (`public.my_totp_factor()`, migration 000175: enrolled, enrolment time), never
 *   from the cookie's user object; the `aal` and `amr` from the verified JWT claims. The database repeats the rule in every
 *   D-11 command (`private.recent_auth_ok`), so a direct PostgREST call with the same token is refused the same way.
 * - `most-sensitive` also asks `session_is_live` (memoised per request: free when the action's `sensitive` guard ran it).
 * - Refusal: `{ ok: false, reason: "RECENT_AUTH_REQUIRED", method, error }` with the fixed text of the step the user must
 *   take (`RECENT_AUTH_MESSAGES`); the re-auth dialog (`components/auth/reauth-dialog.tsx`) reads it and retries once.
 * - The database or Auth could not answer: `{ ok: false, reason: "UNAVAILABLE" }` (never a sign-out, never a pass).
 */
export type RecentAuthOutcome =
  | { ok: true }
  | { ok: false; reason: typeof RECENT_AUTH_REQUIRED; method: RecentAuthMethod; error: string }
  | { ok: false; reason: "UNAVAILABLE" | "UNAUTHENTICATED"; error: string };

const UNAVAILABLE_MESSAGE = "We could not confirm it's you. Try again.";

/** The caller's verified TOTP factor: whether one exists and the newest one's enrolment time (one RPC, `public.my_totp_factor`). */
export interface CallerTotpFactor {
  enrolled: boolean;
  enrolledAtMs: number | null;
}

/** One RPC, memoised per request. Throws AuthUnavailableError on a failure or an unreadable answer. */
export async function callerTotpFactor(): Promise<CallerTotpFactor> {
  const claims = await getSessionClaims();
  return requestMemo(`totp-factor:${claims.userId}:${claims.sessionId ?? ""}`, async () => {
    const db = await createClient();
    const { data, error } = await db.rpc("my_totp_factor");
    const row = (data ?? null) as { enrolled?: unknown; enrolled_at?: unknown } | null;
    const enrolledAtMs = typeof row?.enrolled_at === "string" ? Date.parse(row.enrolled_at) : null;
    if (error || typeof row?.enrolled !== "boolean" || (row.enrolled && (enrolledAtMs === null || Number.isNaN(enrolledAtMs)))) {
      log.warn({ event: "auth.recent_auth.unavailable", code: error ? errorTag(error) : "result_shape", requestId: await getRequestId() });
      throw new AuthUnavailableError();
    }
    return { enrolled: row.enrolled, enrolledAtMs: row.enrolled ? enrolledAtMs : null };
  });
}

/** Whether the caller has a verified TOTP factor. Throws AuthUnavailableError on a failure. */
export async function callerHasTotp(): Promise<boolean> {
  return (await callerTotpFactor()).enrolled;
}

export async function requireRecentAuth(action: SensitiveAction, level: RecentAuthLevel, nowMs: number = Date.now()): Promise<RecentAuthOutcome> {
  try {
    const claims = await getSessionClaims();
    const factor = await callerTotpFactor();
    let sessionLive = true;
    if (level === "most-sensitive") {
      try {
        await assertSessionLive(action);
      } catch (err) {
        if (!(err instanceof UnauthenticatedError)) throw err;
        sessionLive = false;
      }
    }
    const verdict = recentAuthVerdict({
      hasTotp: factor.enrolled,
      aal: claims.aal,
      amr: claims.amr,
      sessionLive,
      level,
      nowMs,
      factorEnrolledAtMs: factor.enrolledAtMs,
    });
    if (verdict.ok) return { ok: true };
    log.info({ event: "auth.recent_auth.refused", action, reason: verdict.method, requestId: await getRequestId() });
    return { ok: false, reason: RECENT_AUTH_REQUIRED, method: verdict.method, error: RECENT_AUTH_MESSAGES[verdict.method] };
  } catch (err) {
    if (err instanceof UnauthenticatedError) return { ok: false, reason: "UNAUTHENTICATED", error: "Unauthenticated" };
    if (!(err instanceof AuthUnavailableError)) {
      log.warn({ event: "auth.recent_auth.failed", action, code: errorTag(err), requestId: await getRequestId() });
    }
    return { ok: false, reason: "UNAVAILABLE", error: UNAVAILABLE_MESSAGE };
  }
}

/**
 * V2-11 11-07: the refusal text after the DATABASE refused a D-11 command with RECENT_AUTH_REQUIRED (`private.assert_recent_auth`,
 * migration 000175): the app gate of a demotion or removal runs after the target is known, and a token can age between the two
 * checks. Re-runs the app gate so the dialog gets the right step; when the app rule still passes (it should not), logs it and
 * answers the step of the caller's factor state.
 */
export async function recentAuthRefusalAfterDb(action: RecentAuthAction): Promise<string> {
  const outcome = await requireRecentAuth(action, RECENT_AUTH_ACTIONS[action].level);
  if (!outcome.ok) return outcome.error;
  log.warn({ event: "auth.recent_auth.db_refused", action, requestId: await getRequestId() });
  try {
    return RECENT_AUTH_MESSAGES[(await callerHasTotp()) ? "totp" : "password"];
  } catch {
    return UNAVAILABLE_MESSAGE;
  }
}

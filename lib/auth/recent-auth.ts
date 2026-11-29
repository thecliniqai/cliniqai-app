import "server-only";

import { createClient } from "@/lib/supabase/server";
import { assertSessionLive, AuthUnavailableError, getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import type { SensitiveAction } from "@/lib/auth/sensitive-actions";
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
 * - The factor fact comes from the database (`public.my_totp_enrolled()`, migration 000174), never from the cookie's user
 *   object; the `aal` and `amr` from the verified JWT claims.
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

/** Whether the caller has a verified TOTP factor (one RPC, memoised per request). Throws AuthUnavailableError on a failure. */
export async function callerHasTotp(): Promise<boolean> {
  const claims = await getSessionClaims();
  return requestMemo(`totp-enrolled:${claims.userId}:${claims.sessionId ?? ""}`, async () => {
    const db = await createClient();
    const { data, error } = await db.rpc("my_totp_enrolled");
    if (error) {
      log.warn({ event: "auth.recent_auth.unavailable", code: errorTag(error), requestId: await getRequestId() });
      throw new AuthUnavailableError();
    }
    return data === true;
  });
}

export async function requireRecentAuth(action: SensitiveAction, level: RecentAuthLevel, nowMs: number = Date.now()): Promise<RecentAuthOutcome> {
  try {
    const claims = await getSessionClaims();
    const hasTotp = await callerHasTotp();
    let sessionLive = true;
    if (level === "most-sensitive") {
      try {
        await assertSessionLive(action);
      } catch (err) {
        if (!(err instanceof UnauthenticatedError)) throw err;
        sessionLive = false;
      }
    }
    const verdict = recentAuthVerdict({ hasTotp, aal: claims.aal, amr: claims.amr, sessionLive, level, nowMs });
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

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { isPwnedPassword, type PwnedResult } from "@/lib/auth/pwned";
import { sessionLiveness } from "@/lib/auth/session-live";
import type { SensitiveAction } from "@/lib/auth/sensitive-actions";
import { FRESH_MAILBOX_SESSION_SECONDS, assertFreshOtpSession, sessionAuthFrom } from "@/lib/auth/session-age";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { en } from "@/messages/en";
import { AUTH_ERROR_MESSAGES, authErrorCodeOf, type AuthErrorCode } from "./errors";
import type { SetPasswordResult } from "./password-flows";
import { changePasswordSchema, setNewPasswordSchema } from "./schemas";
import { recordAuthEvent } from "./security";
import { publicEnv } from "@/lib/env";
import { enforce } from "@/lib/rate-limit/limit";

/**
 * Password changes on the session user's own account (V2-03 03-12a: AUTH-04b change password, FT-05, A00-5, R-5).
 *
 * Both entry points read the caller from the request's cookie session (`getClaims()` on the request client); no user
 * id is ever taken from input and no service-role client is used. Order: authenticate → validate → session liveness
 * (09D-01a, ruling R-S: `session_is_live`) → session freshness (A00-5) → breached-password check (FT-05) → `updateUser` → sign-out: `others` after a change of password, `global` after
 * a reset (ruling R-35: the recovery session ends too and the user signs in with the new password). Nothing is called on
 * Pwned Passwords for an unauthenticated caller, and nothing is written when any step refuses.
 *
 * A00-5: Supabase exempts sessions established through the mailbox (an emailed code: OTP sign-in, recovery, signup or
 * invite verification) from "require current password" at any age (AUTH-00 E5), and a recovery session's `amr` reads
 * `otp`, like an OTP sign-in (E1b). So a password may be changed from such a session only within
 * {@link FRESH_MAILBOX_SESSION_SECONDS} of the code being used; the `amr` timestamp survives refresh (E7), so a refresh
 * cannot reset the clock. Hosted Auth enforces the current password on password sessions (drift-checked, 03-11a); the
 * CLI stack cannot enable it (R-34), so locally a wrong current password is only rejected when GoTrue says so.
 */

export { FRESH_MAILBOX_SESSION_SECONDS, assertFreshOtpSession, sessionAuthFrom, type SessionAuth } from "@/lib/auth/session-age";

type AuthDb = Pick<SupabaseClient, "auth" | "rpc">;

type Failure = Extract<SetPasswordResult, { ok: false }>;

function fail(code: AuthErrorCode | "invalid_input" | "unknown", message?: string): Failure {
  const text =
    message ?? (code === "invalid_input" || code === "unknown" ? en.auth.flows.change_failed : AUTH_ERROR_MESSAGES[code]);
  return { ok: false, code, message: text };
}

/** GoTrue refusals of `updateUser({ password })` that the user can act on; anything else is the generic failure. */
const UPDATE_ERROR_CODES = new Set<AuthErrorCode>([
  "weak_password",
  "same_password",
  "current_password_required",
  "current_password_invalid",
  "over_request_rate_limit",
  "over_email_send_rate_limit",
  "session_not_found",
]);

function mapUpdateError(error: unknown): Failure {
  const code = authErrorCodeOf(error);
  // `secure_password_change` (off today) would answer `reauthentication_needed`.
  if (code === "reauthentication_needed") return fail("reauth_required");
  if (code && UPDATE_ERROR_CODES.has(code as AuthErrorCode)) return fail(code as AuthErrorCode);
  return fail("unknown");
}

export interface PasswordServiceDeps {
  /** The request's cookie-session client (default `createClient()` from `@/lib/supabase/server`). */
  db?: AuthDb;
  /** FT-05 check (default {@link isPwnedPassword} with the environment's settings). */
  checkPwned?: (password: string) => Promise<PwnedResult>;
  now?: () => number;
}

type Operation = "change_password" | "set_new_password";

/**
 * 09D-01a (ruling R-S, AUTH_REDESIGN §3.5 step 3): password changes are on the closed list of sensitive actions
 * (`lib/auth/sensitive-actions.ts`). The local claims check cannot see a session revoked elsewhere, so the session's
 * liveness is asked of the database (`session_is_live`) before anything leaves the server (the breached-password check)
 * or is written. These act on the caller's own Auth account, with or without a clinic, so no membership is read.
 */
async function refusedUnlessLive(db: AuthDb, op: Operation, userId: string): Promise<Failure | null> {
  const action: SensitiveAction = op === "change_password" ? "account.password.change" : "account.password.reset";
  const verdict = await sessionLiveness(db, action);
  if (verdict === "live") return null;
  log.info({ event: "auth.password.rejected", action: op, reason: verdict === "revoked" ? "session_not_live" : "liveness_unavailable", userId });
  return verdict === "revoked" ? fail("session_not_found") : fail("unknown");
}

/**
 * V2-14 SEC-14-020 (inherited 03-13 D L-1): every change-password attempt carries the current password to GoTrue, so it is a
 * password guess like a re-authentication. It spends the same per-session and per-user buckets as re-authentication
 * (`auth.reauth.session` 10 and `auth.reauth.user` 20 per 10 minutes, 11-07 MEDIUM-1; keys derived by the database from the
 * session), before the breached-password check and before GoTrue; closed when the limiter cannot answer. A legitimate change
 * is one attempt.
 */
async function currentPasswordAttemptLimited(db: AuthDb, userId: string): Promise<Failure | null> {
  const client = db as unknown as SupabaseClient;
  for (const policy of ["auth.reauth.session", "auth.reauth.user"] as const) {
    const decision = await enforce(client, policy);
    if (!decision.ok) {
      log.info({ event: "auth.password.rejected", action: "change_password", reason: "rate_limited", userId });
      return fail("over_request_rate_limit");
    }
  }
  return null;
}

async function sessionUser(db: AuthDb): Promise<{ userId: string; amr: unknown } | null> {
  try {
    const { data, error } = await db.auth.getClaims();
    const claims = data?.claims as { sub?: unknown; amr?: unknown } | undefined;
    if (error || !claims || typeof claims.sub !== "string" || claims.sub === "") return null;
    return { userId: claims.sub, amr: claims.amr };
  } catch {
    return null;
  }
}

async function updatePassword(
  op: Operation,
  db: AuthDb,
  userId: string,
  newPassword: string,
  currentPassword: string | undefined,
  checkPwned: (password: string) => Promise<PwnedResult>,
): Promise<SetPasswordResult> {
  // FT-05 before anything is written. `unavailable` is allowed (fail-open, logged by the check).
  if ((await checkPwned(newPassword)) === "pwned") {
    log.info({ event: "auth.password.rejected", action: op, reason: "pwned_password", userId });
    return fail("pwned_password");
  }

  try {
    const attrs =
      currentPassword === undefined ? { password: newPassword } : { password: newPassword, current_password: currentPassword };
    const { error } = await db.auth.updateUser(attrs);
    if (error) {
      const mapped = mapUpdateError(error);
      const status = (error as { status?: unknown }).status;
      log.info({
        event: "auth.password.rejected",
        action: op,
        reason: mapped.code,
        ...(typeof status === "number" ? { status } : {}),
        userId,
      });
      return mapped;
    }
  } catch (err) {
    log.warn({ event: "auth.password.update_failed", action: op, code: errorTag(err), requestId: await getRequestId() });
    return fail("unknown");
  }

  // V2-11 11-04 (D-10, AUTH §4.5): the auth event, written with this session before it (reset) or the others (change) end.
  await recordAuthEvent(op === "set_new_password" ? "auth.password_reset_completed" : "auth.password_changed", {
    userId,
    method: op === "set_new_password" ? "email_code" : "password",
  }, db as never);

  if (op === "set_new_password") return endRecoverySession(db, userId);

  let otherSessionsSignedOut = false;
  try {
    const { error } = await db.auth.signOut({ scope: "others" });
    otherSessionsSignedOut = !error;
  } catch {
    otherSessionsSignedOut = false;
  }
  if (!otherSessionsSignedOut) {
    log.warn({ event: "auth.password.others_not_signed_out", action: op, userId, requestId: await getRequestId() });
  }
  log.info({ event: "auth.password.changed", action: op, userId, requestId: await getRequestId() });
  return { ok: true, otherSessionsSignedOut };
}

async function signOutScope(db: AuthDb, scope: "global" | "local"): Promise<boolean> {
  try {
    const { error } = await db.auth.signOut({ scope });
    return !error;
  } catch {
    return false;
  }
}

/**
 * Ruling R-35 (03-13a, H-AUTH): a reset ends SIGNED OUT. After the new password is set, every session of the user is
 * revoked at GoTrue, the recovery session included (`signOut({ scope: "global" })`; supabase-js then deletes the
 * auth cookies through the request client), and the user signs in with the new password. The recovery session's
 * access and refresh tokens stop working at once, so it cannot be kept and used later (for example to call GoTrue
 * `PUT /auth/v1/user` directly, which skips this action). If the global sign-out fails, this session alone is ended
 * (`local`); the result says whether the other sessions were ended.
 */
async function endRecoverySession(db: AuthDb, userId: string): Promise<SetPasswordResult> {
  const everyone = await signOutScope(db, "global");
  const thisSession = everyone || (await signOutScope(db, "local"));
  const requestId = await getRequestId();
  if (!everyone) log.warn({ event: "auth.password.others_not_signed_out", action: "set_new_password", userId, requestId });
  if (!thisSession) {
    log.warn({ event: "auth.password.recovery_session_not_ended", action: "set_new_password", userId, requestId });
  }
  log.info({ event: "auth.password.changed", action: "set_new_password", userId, requestId });
  return { ok: true, otherSessionsSignedOut: everyone, signedOut: true };
}

/**
 * Change password from `/profile`: the current password is always sent (hosted require-current-password checks it on
 * password sessions), and an emailed-code session older than 10 minutes must sign in again (A00-5).
 */
export async function changePassword(input: unknown, deps: PasswordServiceDeps = {}): Promise<SetPasswordResult> {
  const db = deps.db ?? (await createClient());
  const user = await sessionUser(db);
  if (!user) return fail("session_not_found");

  const parsed = changePasswordSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", parsed.error.issues[0]?.message);

  const notLive = await refusedUnlessLive(db, "change_password", user.userId);
  if (notLive) return notLive;

  const now = (deps.now ?? Date.now)();
  const auth = sessionAuthFrom(user.amr, now);
  const stale = auth.kind === "unknown" || (auth.kind === "mailbox" && !assertFreshOtpSession(user.amr, FRESH_MAILBOX_SESSION_SECONDS, now));
  if (stale) {
    log.info({ event: "auth.password.rejected", action: "change_password", reason: "reauth_required", userId: user.userId });
    return fail("reauth_required");
  }

  const limited = await currentPasswordAttemptLimited(db, user.userId);
  if (limited) return limited;

  return updatePassword(
    "change_password",
    db,
    user.userId,
    parsed.data.newPassword,
    parsed.data.currentPassword,
    deps.checkPwned ?? ((p) => isPwnedPassword(p)),
  );
}

/**
 * Forgot-password final step: only on a session established with an emailed code at most 10 minutes ago (the browser
 * has just verified the recovery code, R-5). A plain password session is refused: it must use change password. On
 * success every session of the user, this recovery session included, is revoked (R-35, H-AUTH).
 */
export async function setNewPassword(input: unknown, deps: PasswordServiceDeps = {}): Promise<SetPasswordResult> {
  const db = deps.db ?? (await createClient());
  const user = await sessionUser(db);
  if (!user) return fail("session_not_found");

  const parsed = setNewPasswordSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", parsed.error.issues[0]?.message);

  const notLive = await refusedUnlessLive(db, "set_new_password", user.userId);
  if (notLive) return notLive;

  if (!assertFreshOtpSession(user.amr, FRESH_MAILBOX_SESSION_SECONDS, (deps.now ?? Date.now)())) {
    log.info({ event: "auth.password.rejected", action: "set_new_password", reason: "reauth_required", userId: user.userId });
    return fail("reauth_required", en.auth.flows.reset_session_stale);
  }

  return updatePassword(
    "set_new_password",
    db,
    user.userId,
    parsed.data.newPassword,
    undefined,
    deps.checkPwned ?? ((p) => isPwnedPassword(p)),
  );
}

/**
 * V2-13b 13B-02: signs out every other session of the caller (the owner signup's pre-account hijack guard). Lives here because the
 * sign-out guard (ui-policy `signout-guard`) exempts this module by name. Answers whether GoTrue accepted it.
 */
export async function signOutOtherSessions(db: Pick<SupabaseClient, "auth">): Promise<boolean> {
  try {
    const { error } = await db.auth.signOut({ scope: "others" });
    return !error;
  } catch {
    return false;
  }
}

/**
 * Ends one session at GoTrue by its access token (`POST /auth/v1/logout?scope=local`; the token is its own credential, no
 * service role). Used for the session a password re-entry or an email-change verification replaces or creates, so no
 * orphan session stays live. Best effort. Lives here (V2-11 11-05) because the sign-out guard (ui-policy `signout-guard`) exempts this
 * server-only module by name; `features/auth/security.ts` calls it.
 */
export async function endSessionByToken(accessToken: string | undefined): Promise<void> {
  if (!accessToken) return;
  try {
    await fetch(`${publicEnv.NEXT_PUBLIC_SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: { apikey: publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${accessToken}` },
    });
  } catch (err) {
    log.warn({ event: "auth.session_end.failed", code: errorTag(err), requestId: await getRequestId() });
  }
}

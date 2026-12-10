import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { isPwnedPassword, type PwnedResult } from "@/lib/auth/pwned";
import { FRESH_MAILBOX_SESSION_SECONDS, assertFreshOtpSession } from "@/lib/auth/session-age";
import { enforce } from "@/lib/rate-limit/limit";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { en } from "@/messages/en";
import { AUTH_ERROR_MESSAGES, authErrorCodeOf } from "./errors";
import { emailSchema, setNewPasswordSchema } from "./schemas";
import { signOutOtherSessions } from "./service";

/**
 * Owner signup, server side (V2-13b 13B-02; AUTH-07, AUTH_REDESIGN §3.1).
 *
 * `signupVerifyGate(email)`: the per-account verify limiter (5 per 15 minutes per address, policy `signup.verify` of the shared
 * Postgres limiter, keyed by an HMAC of the normalised address so no address is stored). Public: the caller has no session yet.
 *
 * `completeSignup({ password })`: on the session the browser just established with the emailed signup code (at most 10 minutes
 * old, A00-5), with a confirmed address: the password the owner entered is set again (`updateUser`), which overwrites a password an
 * attacker set by calling signUp first with this address (pre-account hijack, T-13B-04), and every other session of the account
 * ends (`signOut({ scope: "others" })`, which also ends an attacker's session if one existed). `same_password` means the stored
 * password already is the owner's: success. Breached passwords are refused (FT-05).
 */

type AuthDb = Pick<SupabaseClient, "auth" | "rpc">;

export type CompleteSignupResult =
  | { ok: true; otherSessionsSignedOut: boolean }
  | { ok: false; code: "session_not_found" | "reauth_required" | "invalid_input" | "pwned_password" | "weak_password" | "unknown"; message: string };

export interface CompleteSignupDeps {
  db?: AuthDb;
  checkPwned?: (password: string) => Promise<PwnedResult>;
  now?: () => number;
}

export async function completeSignup(input: unknown, deps: CompleteSignupDeps = {}): Promise<CompleteSignupResult> {
  const db = deps.db ?? (await createClient());
  let userId: string | null = null;
  let amr: unknown = null;
  try {
    const { data, error } = await db.auth.getClaims();
    const claims = data?.claims as { sub?: unknown; amr?: unknown } | undefined;
    if (!error && typeof claims?.sub === "string" && claims.sub !== "") {
      userId = claims.sub;
      amr = claims.amr;
    }
  } catch {
    userId = null;
  }
  if (!userId) return { ok: false, code: "session_not_found", message: en.auth.signup.session_lost };

  const parsed = setNewPasswordSchema.safeParse({ newPassword: (input as { password?: unknown } | null)?.password });
  if (!parsed.success) return { ok: false, code: "invalid_input", message: parsed.error.issues[0]?.message ?? en.auth.signup.check_form };

  if (!assertFreshOtpSession(amr, FRESH_MAILBOX_SESSION_SECONDS, (deps.now ?? Date.now)())) {
    log.info({ event: "auth.signup.rejected", reason: "reauth_required", userId });
    return { ok: false, code: "reauth_required", message: en.auth.signup.session_lost };
  }

  try {
    const { data, error } = await db.auth.getUser();
    if (error || !data.user?.email_confirmed_at) {
      return { ok: false, code: "session_not_found", message: en.auth.signup.session_lost };
    }
  } catch {
    return { ok: false, code: "unknown", message: en.auth.signup.failed };
  }

  const checkPwned = deps.checkPwned ?? ((p: string) => isPwnedPassword(p));
  if ((await checkPwned(parsed.data.newPassword)) === "pwned") {
    log.info({ event: "auth.signup.rejected", reason: "pwned_password", userId });
    return { ok: false, code: "pwned_password", message: AUTH_ERROR_MESSAGES.pwned_password };
  }

  try {
    const { error } = await db.auth.updateUser({ password: parsed.data.newPassword });
    if (error) {
      const code = authErrorCodeOf(error);
      if (code === "weak_password") return { ok: false, code: "weak_password", message: AUTH_ERROR_MESSAGES.weak_password };
      if (code !== "same_password") {
        log.warn({ event: "auth.signup.password_failed", code: errorTag(error), userId, requestId: await getRequestId() });
        return { ok: false, code: "unknown", message: en.auth.signup.failed };
      }
    }
  } catch (err) {
    log.warn({ event: "auth.signup.password_failed", code: errorTag(err), userId, requestId: await getRequestId() });
    return { ok: false, code: "unknown", message: en.auth.signup.failed };
  }

  // 13B-08a (adv M-3): the server records the completed signup on this fresh emailed-code session; clinic creation requires it for a
  // signup-created account, so a password an attacker set before the owner verified can never create a clinic.
  try {
    const { error } = await (db.rpc as unknown as (fn: string) => PromiseLike<{ error: unknown }>)("mark_signup_completed");
    if (error) {
      log.warn({ event: "auth.signup.mark_failed", code: errorTag(error), userId, requestId: await getRequestId() });
      return { ok: false, code: "unknown", message: en.auth.signup.failed };
    }
  } catch (err) {
    log.warn({ event: "auth.signup.mark_failed", code: errorTag(err), userId, requestId: await getRequestId() });
    return { ok: false, code: "unknown", message: en.auth.signup.failed };
  }

  const otherSessionsSignedOut = await signOutOtherSessions(db);
  if (!otherSessionsSignedOut) log.warn({ event: "auth.signup.others_not_signed_out", userId, requestId: await getRequestId() });
  log.info({ event: "auth.signup.verified", userId, requestId: await getRequestId() });
  return { ok: true, otherSessionsSignedOut };
}

/** What `endOtherSessionsAfterSignup` answers (nothing about the account). */
export type EndOtherSessionsResult = { ok: true } | { ok: false; code: "unauthenticated" | "unknown"; message: string };

/**
 * CLQ-14 (AUTH §3.1): right after the signup page signed in with the password just set, the browser holds a password session and
 * the emailed-code session is no longer needed. On the caller's own verified session (no input), every OTHER session of the
 * account ends (`signOut({ scope: "others" })` through `signOutOtherSessions`, the server-only module the ui-policy
 * `signout-guard` exempts); the caller's own session stays. Best effort for the page: a failure is logged by tag and answered as
 * `unknown`, and the emailed-code session still ends FRESH_MAILBOX_SESSION_SECONDS after the code (proxy, token hook).
 */
export async function endOtherSessionsAfterSignup(deps: { db?: Pick<SupabaseClient, "auth"> } = {}): Promise<EndOtherSessionsResult> {
  const db = deps.db ?? (await createClient());
  let userId: string | null = null;
  try {
    const { data, error } = await db.auth.getClaims();
    const sub = (data?.claims as { sub?: unknown } | undefined)?.sub;
    if (!error && typeof sub === "string" && sub !== "") userId = sub;
  } catch {
    userId = null;
  }
  if (!userId) return { ok: false, code: "unauthenticated", message: "Unauthenticated" };
  if (!(await signOutOtherSessions(db))) {
    log.warn({ event: "auth.signup.code_session_not_ended", userId, requestId: await getRequestId() });
    return { ok: false, code: "unknown", message: en.auth.signup.failed };
  }
  log.info({ event: "auth.signup.code_session_ended", userId, requestId: await getRequestId() });
  return { ok: true };
}

/**
 * The gate's answer. `limited`: the database counted this address over its budget (the only answer the page shows as a limit);
 * `unavailable`: the limiter could not answer (fails closed; `enforce` logs `ratelimit.unavailable`); `invalid`: not an email.
 */
export type SignupVerifyGateResult = { ok: true } | { ok: false; reason: "limited" | "unavailable" | "invalid"; message: string };

/**
 * Allowed when the address may try another signup code (5 per 15 minutes per address). Not an email address: refused before any
 * data access. Fails closed on a limiter fault, answered as `unavailable` (a fault is never shown as a rate limit).
 */
export async function signupVerifyGate(email: unknown, deps: { db?: AuthDb } = {}): Promise<SignupVerifyGateResult> {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return { ok: false, reason: "invalid", message: en.auth.signup.check_form };
  let decision: Awaited<ReturnType<typeof enforce>>;
  try {
    const db = deps.db ?? (await createClient());
    decision = await enforce(db as never, "signup.verify", `signup-verify:${parsed.data}`);
  } catch (err) {
    log.warn({ event: "auth.signup.gate_failed", code: errorTag(err), requestId: await getRequestId() });
    return { ok: false, reason: "unavailable", message: en.auth.signup.verify_unavailable };
  }
  if (decision.ok) return { ok: true };
  if (decision.unavailable) return { ok: false, reason: "unavailable", message: en.auth.signup.verify_unavailable };
  return { ok: false, reason: "limited", message: en.auth.signup.verify_limited };
}

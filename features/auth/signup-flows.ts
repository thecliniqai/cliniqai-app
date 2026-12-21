import type { SupabaseClient } from "@supabase/supabase-js";
import { en } from "@/messages/en";
import { AUTH_ERROR_MESSAGES, authErrorCodeOf, isRateLimitCode } from "./errors";
import { signupCodeSchema, signupDetailsSchema, type SignupDetailsInput } from "./schemas";
import { signIn, type CaptchaInput } from "./password-flows";
import { reportClientError } from "@/lib/log/client";
import { LEGAL_LAST_UPDATED } from "@/lib/legal/business";

/**
 * Owner signup (V2-13b 13B-02; AUTH-07, AUTH_REDESIGN §3.1). Runs in the browser through the auth-page client (no device session
 * cookies), like the forgot-password flows, so Supabase's per-IP limits and CAPTCHA see the user's request:
 *
 * 1. `submitSignup`: `auth.signUp` with the CAPTCHA token, the full name and the accepted Terms version. The answer is the SAME
 *    "enter the code" step whatever happened at Auth (new address, existing confirmed address, unconfirmed address, or the Send
 *    Email hook failing): only invalid input, a missing/failed CAPTCHA and the rate limit are shown (T-13B-04 enumeration; 03-13
 *    D L-3). Nothing about the account is returned.
 * 2. `verifySignupCode`: the per-account limiter first (the `signupVerifyGate` server action: 5 per 15 minutes per address), then
 *    `verifyOtp({ type: "email" })` (AUTH-00 pinned value), which returns the first session.
 * 3. The server action `completeSignupAction` (features/auth/signup.ts) then sets the password just entered again (pre-account
 *    hijack guard: an attacker who called signUp first with this address cannot keep their password) and signs out every other
 *    session (`signOut({ scope: "others" })`).
 * 4. `finishSignup` (CLQ-14): after step 3 succeeds, the browser signs in with that password, so onboarding runs on a password
 *    session rather than the short-lived emailed-code one; the server action `endOtherSessionsAfterSignupAction` then ends the
 *    emailed-code session (`signOut({ scope: "others" })` on the server, keeping the password session). When that sign-in fails,
 *    the page ends the emailed-code session through `hardSignOut("recovery")` before offering Sign in. This module runs in the
 *    browser, so it never calls `auth.signOut` itself (ui-policy `signout-guard`); both exits are injected.
 * Errors are mapped by code only; Supabase's message is never shown, returned or logged (AD-7).
 */

type AuthClient = Pick<SupabaseClient, "auth">;

export type SignupFlowCode =
  | "invalid_input"
  | "captcha_required"
  | "captcha_failed"
  | "rate_limited"
  | "code_invalid"
  | "signup_closed"
  | "unknown";

export type SignupFlowResult = { ok: true } | { ok: false; code: SignupFlowCode; message: string };

/**
 * The Terms version the signup form shows; stored on the account (user metadata `terms_version`). CLQ-24: the date of the published
 * Terms of Service (`/legal/terms`), so an acceptance names the text that was live (was "2026-11-30" before the pages existed).
 */
export const TERMS_VERSION = LEGAL_LAST_UPDATED;

function fail(code: SignupFlowCode, message: string): SignupFlowResult {
  return { ok: false, code, message };
}

function captchaToken(captcha: CaptchaInput | undefined): string | null | SignupFlowResult {
  const token = typeof captcha?.token === "string" && captcha.token.length > 0 ? captcha.token : null;
  if (captcha?.required && token === null) return fail("captcha_required", en.auth.captcha.required);
  return token;
}

/**
 * Step 1. Every outcome other than invalid input, CAPTCHA and rate limits continues to the code step with one fixed text, so the
 * page cannot tell an existing account from a new one, nor an email that failed to send.
 */
export async function submitSignup(
  client: AuthClient,
  input: SignupDetailsInput,
  captcha?: CaptchaInput,
): Promise<SignupFlowResult> {
  const parsed = signupDetailsSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", parsed.error.issues[0]?.message ?? en.auth.signup.check_form);
  const token = captchaToken(captcha);
  if (token !== null && typeof token === "object") return token;

  try {
    const { error } = await client.auth.signUp({
      email: parsed.data.email,
      password: parsed.data.password,
      options: {
        ...(token ? { captchaToken: token } : {}),
        data: { full_name: parsed.data.fullName, terms_version: TERMS_VERSION },
      },
    });
    if (error) {
      const code = authErrorCodeOf(error);
      if (code === "captcha_failed") return fail("captcha_failed", AUTH_ERROR_MESSAGES.captcha_failed);
      if (isRateLimitCode(code)) return fail("rate_limited", AUTH_ERROR_MESSAGES.over_request_rate_limit);
      if (code === "weak_password") return fail("invalid_input", AUTH_ERROR_MESSAGES.weak_password);
      // Sign-ups switched off at Auth: the same answer for every address (global), so it is shown rather than a code step that
      // can never succeed.
      if (code === "signup_disabled") return fail("signup_closed", en.auth.signup.closed);
      // Anything else (an existing address, a send failure): the same code step (uniform answer).
    }
  } catch {
    // A transport failure is shown as the same code step too; "Resend code" is the way on.
  }
  return { ok: true };
}

/** Resend the signup code (60 s cooldown on the page). The same uniform answer. */
export async function resendSignupCode(client: AuthClient, email: string, captcha?: CaptchaInput): Promise<SignupFlowResult> {
  const token = captchaToken(captcha);
  if (token !== null && typeof token === "object") return token;
  try {
    const { error } = await client.auth.resend({
      type: "signup",
      email: email.trim().toLowerCase(),
      ...(token ? { options: { captchaToken: token } } : {}),
    });
    if (error) {
      const code = authErrorCodeOf(error);
      if (code === "captcha_failed") return fail("captcha_failed", AUTH_ERROR_MESSAGES.captcha_failed);
      if (isRateLimitCode(code)) return fail("rate_limited", AUTH_ERROR_MESSAGES.over_request_rate_limit);
    }
  } catch {
    // uniform
  }
  return { ok: true };
}

export interface VerifySignupDeps {
  /**
   * The per-account verify limiter (server action). Only `reason: "limited"` (the database counted the address over its budget) is
   * shown as a limit; a limiter fault, an unknown answer, or a call that throws or rejects (a network fault, a stale action id after a
   * deploy) is shown as "couldn't check the code, try again".
   */
  gate: (email: string) => Promise<{ ok: boolean; reason?: string }>;
}

/** Step 2: limiter, then the emailed code. On success the browser holds the first (aal1, emailed-code) session. */
export async function verifySignupCode(
  client: AuthClient,
  input: { email: string; code: string },
  deps: VerifySignupDeps,
): Promise<SignupFlowResult> {
  const parsed = signupCodeSchema.safeParse(input);
  if (!parsed.success) return fail("invalid_input", parsed.error.issues[0]?.message ?? en.auth.signup.check_form);
  let gate: { ok: boolean; reason?: string };
  try {
    gate = await deps.gate(parsed.data.email);
  } catch {
    // Nothing is logged here (browser): the address must not reach any log.
    return fail("unknown", en.auth.signup.verify_unavailable);
  }
  if (gate?.ok !== true) {
    if (gate?.reason === "limited") return fail("rate_limited", en.auth.signup.verify_limited);
    if (gate?.reason === "invalid") return fail("invalid_input", en.auth.signup.check_form);
    return fail("unknown", en.auth.signup.verify_unavailable);
  }
  try {
    const { data, error } = await client.auth.verifyOtp({ email: parsed.data.email, token: parsed.data.code, type: "email" });
    if (error) {
      const code = authErrorCodeOf(error);
      if (isRateLimitCode(code)) return fail("rate_limited", AUTH_ERROR_MESSAGES.over_request_rate_limit);
      return fail("code_invalid", en.auth.signup.code_invalid);
    }
    if (!data.session) return fail("code_invalid", en.auth.signup.code_invalid);
    return { ok: true };
  } catch {
    return fail("unknown", en.auth.signup.failed);
  }
}

/** Where a finished signup continues: clinic creation (AUTH §3.1). */
export const SIGNUP_CONTINUE_PATH = "/clinic/new";
/** The fallback when the password sign-in after the code fails: sign in, then clinic creation. */
export const SIGNUP_SIGN_IN_PATH = `/login?next=${encodeURIComponent(SIGNUP_CONTINUE_PATH)}`;

/** What `completeSignupAction` answers, as far as this flow needs it. */
type CompletionResult = { ok: true } | { ok: false; code: string; message: string };

export type FinishSignupResult<C extends CompletionResult = CompletionResult> =
  /** The account is complete and the device now holds a PASSWORD session: continue to clinic creation. */
  | { kind: "signed_in"; next: typeof SIGNUP_CONTINUE_PATH }
  /** The server step failed (nothing was signed in): the page shows the failure as before. */
  | { kind: "incomplete"; failure: Extract<C, { ok: false }> }
  /** The account is complete but the password sign-in failed: the page says so and links to `/login?next=/clinic/new`. */
  | { kind: "sign_in_needed"; next: typeof SIGNUP_SIGN_IN_PATH; message: string };

export interface FinishSignupDeps<C extends CompletionResult> {
  /** The server step (`completeSignupAction`): sets the password again and signs out other sessions. */
  complete: () => Promise<C>;
  /** A FRESH Turnstile token, asked for only after the server step succeeded (tokens are single-use). */
  captchaToken: () => Promise<string | null>;
  /** True when the page shows Turnstile (a site key is configured). */
  captchaRequired: boolean;
  /**
   * After the password sign-in: the server action `endOtherSessionsAfterSignupAction` (server `signOut({ scope: "others" })` on
   * the password session the device now holds), which ends the emailed-code session at Auth.
   */
  endOtherSessions: () => Promise<{ ok: boolean }>;
  /** When the password sign-in failed: `hardSignOut("recovery")` (this device and at Auth, device purge, no navigation). */
  endThisSession: () => Promise<void>;
}

/**
 * CLQ-14 (AUTH §3.1, PO approved 2026-12-10): the last signup step. The emailed-code session lives only
 * FRESH_MAILBOX_SESSION_SECONDS (lib/auth/session-age.ts; the proxy ends it and the token hook refuses to refresh it), which the
 * clinic, billing profile and AutoPay approval often outlast. So once the server step has succeeded, the browser signs in with the
 * password just set (`signInWithPassword` with a fresh CAPTCHA token, in the browser so Supabase's per-IP limits see the user, AUTH
 * §2 rule 4), and onboarding continues on that password session. A failed sign-in is never silent: the page sends the owner to
 * sign in. The email and password are never logged.
 */
export async function finishSignup<C extends CompletionResult>(
  client: AuthClient,
  credentials: { email: string; password: string },
  deps: FinishSignupDeps<C>,
): Promise<FinishSignupResult<C>> {
  const done = await deps.complete();
  if (!done.ok) return { kind: "incomplete", failure: done as Extract<C, { ok: false }> };
  let token: string | null = null;
  try {
    token = deps.captchaRequired ? await deps.captchaToken() : null;
  } catch {
    token = null;
  }
  const signedIn = await signIn(client, credentials, { required: deps.captchaRequired, token });
  if (signedIn.ok) {
    // The emailed-code session is not needed any more: revoke it at Auth (`others` keeps the password session just made). A
    // failure does not stop the owner (that session ends FRESH_MAILBOX_SESSION_SECONDS after the code anyway); tag-only report.
    try {
      const ended = await deps.endOtherSessions();
      if (ended?.ok !== true) reportClientError("auth.signup_end_code_session", new Error("not_ended"));
    } catch (err) {
      reportClientError("auth.signup_end_code_session", err);
    }
    return { kind: "signed_in", next: SIGNUP_CONTINUE_PATH };
  }
  // The owner signs in on /login: drop the emailed-code session now (this device and at Auth) instead of leaving it to run out.
  try {
    await deps.endThisSession();
  } catch (err) {
    reportClientError("auth.signup_end_this_session", err);
  }
  return { kind: "sign_in_needed", next: SIGNUP_SIGN_IN_PATH, message: en.auth.signup.sign_in_needed };
}

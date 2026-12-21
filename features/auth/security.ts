import "server-only";

import { hasRole } from "@/lib/permissions";
import { headers } from "next/headers";
import { z } from "zod";
import { createClient, createPublicClient } from "@/lib/supabase/server";
import { publicEnv } from "@/lib/env";
import { getSessionClaims, listActiveMemberships, UnauthenticatedError } from "@/lib/auth/tenant";
import type { ServiceContext } from "@/lib/auth/context";
import { callerHasTotp, requireRecentAuth } from "@/lib/auth/recent-auth";
import { newestAmr } from "@/lib/auth/recent-auth-rules";
import { uaClass } from "@/lib/auth/ua-class";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { getEmailSender } from "@/lib/email";
import { renderAccountNotice, type AccountNoticeKind } from "@/lib/email/templates/account-notice";
import { enforce } from "@/lib/rate-limit/limit";
import { authErrorCodeOf, isRateLimitCode } from "./errors";
import { endSessionByToken } from "./service";

/**
 * V2-11 11-04: the signed-in user's own account security (AUTH-08 clinic side, AUTH-09; D-10, D-11, D-16; AUTH_REDESIGN
 * §3.5, §3.6, §3.7, §4.5, §4.6). Every entry point reads the caller from the request's cookie session; no user id is taken
 * from input; no service-role client. The Server Actions are in `security-actions.ts` (guard kind `self`, the two listed
 * ones also `requireRecentAuth`).
 *
 * - Auth events (`ops.auth_events`, D-10) are written through `public.log_auth_event` with the caller's own session; a
 *   failed event write is logged and never fails the user's action (the action already happened at GoTrue).
 * - Notification emails (D-16: a sign-in factor added or removed, the email changed) go through the configured sender;
 *   a send failure is logged and never fails the action.
 * - TOTP, enrolment and step-up run through the cookie client's `auth.mfa` (GoTrue writes the upgraded session to the
 *   cookies); the email change through Supabase's secure change (codes to both addresses, 8 digits, code-only templates).
 */

export type AuthEvent =
  | "auth.sign_in"
  | "auth.sign_out_all"
  | "auth.password_changed"
  | "auth.password_reset_completed"
  | "auth.reauthenticated"
  | "auth.email_changed"
  | "auth.mfa_enrolled"
  | "auth.mfa_unenrolled";

type EventMethod = "password" | "totp" | "email_code";

/** Minimal client shape for the event write (the request client, or the sign-out route's). */
type RpcDb = { rpc: (fn: "log_auth_event", args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> };

async function currentUaClass(): Promise<string | null> {
  try {
    return uaClass((await headers()).get("user-agent"));
  } catch {
    return null;
  }
}

/** The newest method of the session (`totp` over `password` over an emailed code). */
function methodOf(amr: unknown): EventMethod | null {
  const totp = newestAmr(amr, ["totp", "mfa/totp"]);
  const password = newestAmr(amr, ["password"]);
  const any = newestAmr(amr, Array.isArray(amr) ? amr.map((e) => (e as { method?: string })?.method ?? "") : []);
  if (any === null) return null;
  if (totp !== null && totp === any) return "totp";
  if (password !== null && password === any) return "password";
  return "email_code";
}

/**
 * Writes one auth event for the caller. Never throws: the event is evidence, the action it records already happened.
 * `db` defaults to the request client; the sign-out route passes its own (it is about to end the session).
 */
export async function recordAuthEvent(
  event: AuthEvent,
  details: { userId: string; method?: EventMethod | null; aal?: string | null; tenantId?: string | null },
  db?: RpcDb,
): Promise<void> {
  try {
    const client = (db ?? (await createClient())) as unknown as RpcDb;
    const aal = details.aal === "aal1" || details.aal === "aal2" ? details.aal : null;
    const { error } = await client.rpc("log_auth_event", {
      p_user_id: details.userId,
      p_event: event,
      p_method: details.method ?? null,
      p_aal: aal,
      p_ua_class: await currentUaClass(),
      p_tenant_id: details.tenantId ?? null,
    });
    if (error) log.warn({ event: "auth.event.write_failed", reason: event, code: errorTag(error), requestId: await getRequestId() });
  } catch (err) {
    log.warn({ event: "auth.event.write_failed", reason: event, code: errorTag(err), requestId: await getRequestId() });
  }
}

/** The caller's clinic and role, from the action's membership guard (`resolveServiceContext`). */
export type AccountCtx = Pick<ServiceContext, "userId" | "tenantId" | "roles">;

async function sendNotice(to: string | null, kind: AccountNoticeKind): Promise<void> {
  if (!to) return;
  try {
    await getEmailSender().send({ to, ...renderAccountNotice(kind) });
  } catch (err) {
    log.warn({ event: "auth.notice.send_failed", reason: kind, code: errorTag(err), requestId: await getRequestId() });
  }
}

export type SecurityResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; code: "invalid_input" | "invalid_code" | "invalid_credentials" | "rate_limited" | "forbidden" | "unauthenticated" | "unavailable" | "recent_auth_required"; message: string };

const MESSAGES = {
  invalid_input: "Check the form and try again.",
  invalid_code: "That code didn't work. Check it and try again.",
  invalid_credentials: "That password is not right.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  forbidden: "Only the clinic owner can change the sign-in email here.",
  unauthenticated: "Please sign in again.",
  unavailable: "We could not finish that. Try again.",
} as const;

function failure(code: Exclude<Extract<SecurityResult, { ok: false }>["code"], "recent_auth_required">): Extract<SecurityResult, { ok: false }> {
  return { ok: false, code, message: MESSAGES[code] };
}

function authFailure(error: unknown, fallback: "invalid_code" | "invalid_credentials"): Extract<SecurityResult, { ok: false }> {
  const code = authErrorCodeOf(error);
  if (isRateLimitCode(code)) return failure("rate_limited");
  if (code === "session_not_found") return failure("unauthenticated");
  return failure(fallback);
}

async function guarded<T extends object>(work: () => Promise<SecurityResult<T>>): Promise<SecurityResult<T>> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof UnauthenticatedError) return failure("unauthenticated");
    log.warn({ event: "auth.security.failed", code: errorTag(err), requestId: await getRequestId() });
    return failure("unavailable");
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------------

export interface SecurityPageData {
  email: string | null;
  lastSignInAt: string | null;
  totp: { factorId: string; since: string } | null;
  aal: string | null;
  isOwner: boolean;
}

const accountSecuritySchema = z
  .object({
    last_sign_in_at: z.string().nullable(),
    totp: z.object({ factor_id: z.string().uuid(), since: z.string() }).nullable(),
  })
  .nullable();

/** Profile > Security: one database call (`my_account_security`) after the session; email and aal from the claims. */
export async function readSecurityPage(ctx: AccountCtx): Promise<SecurityPageData> {
  const claims = await getSessionClaims();
  const answer = await (await createClient()).rpc("my_account_security");
  if (answer.error) throw new Error("account security read failed");
  const parsed = accountSecuritySchema.parse(answer.data);
  return {
    email: claims.email,
    lastSignInAt: parsed?.last_sign_in_at ?? null,
    totp: parsed?.totp ? { factorId: parsed.totp.factor_id, since: parsed.totp.since } : null,
    aal: claims.aal,
    isOwner: hasRole(ctx.roles, "owner"),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sign-in record and the owner TOTP prompt
// ---------------------------------------------------------------------------------------------------------------------

/** Days a dismissed owner TOTP prompt stays away (AUTH §4.6). */
export const TOTP_PROMPT_DISMISS_DAYS = 30;
export const TOTP_PROMPT_DISMISSED_KEY = "totp_prompt_dismissed_at";

/**
 * After a successful sign-in (the login page, browser-side sign-in): writes `auth.sign_in` for the new session and tells the
 * page whether to show the owner TOTP prompt (an owner of an active clinic, no verified factor, not dismissed in 30 days).
 */
export async function recordSignIn(nowMs: number = Date.now()): Promise<SecurityResult<{ promptTotp: boolean }>> {
  return guarded(async () => {
    const claims = await getSessionClaims();
    const memberships = await listActiveMemberships(claims.userId);
    const owner = memberships.find((m) => hasRole(m.roles, "owner"));
    const tenantId = (owner ?? memberships[0])?.tenantId ?? null;
    await recordAuthEvent("auth.sign_in", { userId: claims.userId, method: methodOf(claims.amr), aal: claims.aal, tenantId });
    if (!owner) return { ok: true, promptTotp: false };
    const dismissed = claims.userMetadata[TOTP_PROMPT_DISMISSED_KEY];
    const dismissedMs = typeof dismissed === "string" ? Date.parse(dismissed) : NaN;
    if (Number.isFinite(dismissedMs) && nowMs - dismissedMs < TOTP_PROMPT_DISMISS_DAYS * 86_400_000) return { ok: true, promptTotp: false };
    return { ok: true, promptTotp: !(await callerHasTotp()) };
  });
}

/** "Not now" on the owner TOTP prompt: remembered on the account (user metadata) for 30 days. */
export async function dismissTotpPrompt(nowMs: number = Date.now()): Promise<SecurityResult> {
  return guarded(async () => {
    await getSessionClaims();
    const { error } = await (await createClient()).auth.updateUser({ data: { [TOTP_PROMPT_DISMISSED_KEY]: new Date(nowMs).toISOString() } });
    if (error) return isRateLimitCode(authErrorCodeOf(error)) ? failure("rate_limited") : failure("unavailable");
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Re-authentication (the dialog)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * V2-11 11-07 (review MEDIUM-1): proving the user again is limited per session and per user (the shared limiter; keys derived by
 * the database from the JWT), so one member looping wrong passwords cannot spend GoTrue's per-address bucket, which counts the
 * app server's address for these server-side calls, for everyone. Both buckets take a hit on every attempt; closed on a
 * limiter failure. Returns the refusal, or null.
 */
async function proofAttemptLimited(): Promise<Extract<SecurityResult, { ok: false }> | null> {
  const db = await createClient();
  const session = await enforce(db, "auth.reauth.session");
  if (!session.ok) return failure("rate_limited");
  const user = await enforce(db, "auth.reauth.user");
  if (!user.ok) return failure("rate_limited");
  return null;
}

const codeSchema = z.string().trim().regex(/^\d{6}$/);
const reauthSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("password"), password: z.string().min(1).max(200), captchaToken: z.string().max(4096).nullish() }),
  z.object({ method: z.literal("totp"), code: codeSchema }),
  // 11-07b: a TOTP user whose session predates the factor (its password is older than the enrolment - 600 s): both proofs.
  z.object({ method: z.literal("password_totp"), password: z.string().min(1).max(200), code: codeSchema, captchaToken: z.string().max(4096).nullish() }),
]);

/** The caller's newest verified TOTP factor id (GoTrue's own list for this session's user). */
async function verifiedTotpFactorId(client?: Awaited<ReturnType<typeof createClient>>): Promise<string | null> {
  const { data, error } = await (client ?? (await createClient())).auth.mfa.listFactors();
  if (error) throw error;
  return data?.totp?.find((f) => f.status === "verified")?.id ?? null;
}

/**
 * Proves the user again for the recent-auth gate (D-11). TOTP users with a code (`mfa.challengeAndVerify`: the same session
 * becomes aal2 with a fresh `totp` amr). Users without a factor with their password: a new password session replaces this
 * one in the cookies (fresh `password` amr) and the replaced session is ended. A TOTP user cannot use the password alone (it
 * would lower the session to aal1); 11-07b: `password_totp` (a session older than the factor) signs in with the password, then
 * verifies the code on the new session (aal2, both amr entries fresh). Writes `auth.reauthenticated` per proof.
 */
export async function reauthenticate(ctx: AccountCtx, input: unknown): Promise<SecurityResult> {
  return guarded(async () => {
    const parsed = reauthSchema.safeParse(input);
    if (!parsed.success) return failure("invalid_input");
    const limited = await proofAttemptLimited();
    if (limited) return limited;
    const claims = await getSessionClaims();
    const db = await createClient();
    const hasTotp = await callerHasTotp();

    if (parsed.data.method === "totp") {
      if (!hasTotp) return failure("invalid_input");
      const factorId = await verifiedTotpFactorId();
      if (!factorId) return failure("invalid_input");
      const { error } = await db.auth.mfa.challengeAndVerify({ factorId, code: parsed.data.code });
      if (error) return authFailure(error, "invalid_code");
      await recordAuthEvent("auth.reauthenticated", { userId: claims.userId, method: "totp", aal: "aal2", tenantId: ctx.tenantId });
      return { ok: true };
    }

    // A TOTP user re-enters the password only together with a code (`password_totp`): alone it would lower the session to aal1.
    if ((parsed.data.method === "password") === hasTotp || !claims.email) return failure("invalid_input");
    const { data: before } = await db.auth.getSession();
    const previousToken = before.session?.access_token;
    const captchaToken = parsed.data.captchaToken ?? undefined;
    const { data, error } = await db.auth.signInWithPassword({
      email: claims.email,
      password: parsed.data.password,
      ...(captchaToken ? { options: { captchaToken } } : {}),
    });
    if (error || !data.session) return authFailure(error, "invalid_credentials");
    if (data.user?.id !== claims.userId) return failure("unauthenticated");
    if (data.session.access_token !== previousToken) await endSessionByToken(previousToken);
    await recordAuthEvent("auth.reauthenticated", { userId: claims.userId, method: "password", aal: "aal1", tenantId: ctx.tenantId });
    if (parsed.data.method === "password") return { ok: true };

    // 11-07b: then the code on the NEW session (aal2; its password amr is now newer than the factor's enrolment). A wrong code
    // leaves the new aal1 session, whose next refusal asks for the code only.
    const factorId = await verifiedTotpFactorId(db);
    if (!factorId) return failure("invalid_input");
    const { error: codeError } = await db.auth.mfa.challengeAndVerify({ factorId, code: parsed.data.code });
    if (codeError) return authFailure(codeError, "invalid_code");
    await recordAuthEvent("auth.reauthenticated", { userId: claims.userId, method: "totp", aal: "aal2", tenantId: ctx.tenantId });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// TOTP enrolment
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Starts a TOTP enrolment: abandoned unverified factors are removed first; answers the QR (SVG data URL) and the secret.
 * V2-11 11-07 (review HIGH-2): recent authentication first (for a user without a factor: the password within 10 minutes), so
 * an unattended session cannot enrol an attacker's factor through the app.
 */
export async function startTotpEnrolment(): Promise<SecurityResult<{ factorId: string; qrCode: string; secret: string }>> {
  return guarded(async () => {
    const recent = await requireRecentAuth("account.mfa_enrol", "sensitive");
    if (!recent.ok) return recentAuthFailure(recent);
    await getSessionClaims();
    const db = await createClient();
    const { data: list, error: listError } = await db.auth.mfa.listFactors();
    if (listError) return failure("unavailable");
    if (list?.totp?.some((f) => f.status === "verified")) return failure("invalid_input");
    for (const factor of list?.all ?? []) {
      if (factor.status !== "verified") await db.auth.mfa.unenroll({ factorId: factor.id });
    }
    const { data, error } = await db.auth.mfa.enroll({ factorType: "totp", friendlyName: "Authenticator app" });
    if (error || !data) return isRateLimitCode(authErrorCodeOf(error)) ? failure("rate_limited") : failure("unavailable");
    return { ok: true, factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret };
  });
}

/**
 * Confirms the enrolment with the first code: the factor is verified, this session becomes aal2; event and notice. Recent
 * authentication again (11-07, HIGH-2): the password stays within 10 minutes of the verification, which the 24-hour rule of
 * a young factor relies on.
 */
export async function verifyTotpEnrolment(ctx: AccountCtx, input: unknown): Promise<SecurityResult> {
  return guarded(async () => {
    const parsed = z.object({ factorId: z.string().uuid(), code: codeSchema }).safeParse(input);
    if (!parsed.success) return failure("invalid_input");
    const recent = await requireRecentAuth("account.mfa_enrol", "sensitive");
    if (!recent.ok) return recentAuthFailure(recent);
    const claims = await getSessionClaims();
    const { error } = await (await createClient()).auth.mfa.challengeAndVerify({ factorId: parsed.data.factorId, code: parsed.data.code });
    if (error) return authFailure(error, "invalid_code");
    await recordAuthEvent("auth.mfa_enrolled", { userId: claims.userId, method: "totp", aal: "aal2", tenantId: ctx.tenantId });
    await sendNotice(claims.email, "factor_added");
    return { ok: true };
  });
}

/** Removes the TOTP factor (D-11: recent authentication first, i.e. a fresh code); event and notice. */
export async function unenrolTotp(ctx: AccountCtx, input: unknown): Promise<SecurityResult> {
  return guarded(async () => {
    const parsed = z.object({ factorId: z.string().uuid() }).safeParse(input);
    if (!parsed.success) return failure("invalid_input");
    const recent = await requireRecentAuth("account.mfa_unenrol", "sensitive");
    if (!recent.ok) return recentAuthFailure(recent);
    const claims = await getSessionClaims();
    const { error } = await (await createClient()).auth.mfa.unenroll({ factorId: parsed.data.factorId });
    if (error) return isRateLimitCode(authErrorCodeOf(error)) ? failure("rate_limited") : failure("unavailable");
    await recordAuthEvent("auth.mfa_unenrolled", { userId: claims.userId, method: "totp", aal: claims.aal, tenantId: ctx.tenantId });
    await sendNotice(claims.email, "factor_removed");
    return { ok: true };
  });
}

function recentAuthFailure(recent: Exclude<Awaited<ReturnType<typeof requireRecentAuth>>, { ok: true }>): Extract<SecurityResult, { ok: false }> {
  if (recent.reason === "RECENT_AUTH_REQUIRED") return { ok: false, code: "recent_auth_required", message: recent.error };
  if (recent.reason === "UNAUTHENTICATED") return failure("unauthenticated");
  return failure("unavailable");
}

// ---------------------------------------------------------------------------------------------------------------------
// Owner email change (AUTH §3.7: Supabase secure email change, codes to both addresses; staff are re-invited instead)
// ---------------------------------------------------------------------------------------------------------------------

const emailSchema = z.string().trim().toLowerCase().email().max(254);

/** Step 1: most-sensitive recent authentication, the owner role, then GoTrue sends a code to the current and the new address. */
export async function requestEmailChange(ctx: AccountCtx, input: unknown): Promise<SecurityResult> {
  return guarded(async () => {
    const parsed = z.object({ newEmail: emailSchema }).safeParse(input);
    if (!parsed.success) return failure("invalid_input");
    const recent = await requireRecentAuth("account.email_change", "most-sensitive");
    if (!recent.ok) return recentAuthFailure(recent);
    if (!hasRole(ctx.roles, "owner")) return failure("forbidden");
    const claims = await getSessionClaims();
    if (claims.email?.toLowerCase() === parsed.data.newEmail) return failure("invalid_input");
    const { error } = await (await createClient()).auth.updateUser({ email: parsed.data.newEmail });
    if (error) {
      const code = authErrorCodeOf(error);
      if (isRateLimitCode(code)) return failure("rate_limited");
      // An address already in use is answered like any refusal (no account enumeration).
      log.info({ event: "auth.email_change.refused", code: errorTag(error), requestId: await getRequestId() });
      return failure("invalid_input");
    }
    return { ok: true };
  });
}

/**
 * Step 2: both codes. Verified on a throwaway client (the verification signs in an emailed-code session, which the app
 * would end after 10 minutes, so it never replaces this device's session) whose session is ended at once; this device's
 * session is then refreshed so its claims carry the new address. Event `auth.email_changed` (the auth audit row, D-10) and
 * a notice to the old address.
 */
export async function confirmEmailChange(ctx: AccountCtx, input: unknown): Promise<SecurityResult> {
  return guarded(async () => {
    const parsed = z.object({ newEmail: emailSchema, currentCode: z.string().trim().regex(/^\d{6,10}$/), newCode: z.string().trim().regex(/^\d{6,10}$/) }).safeParse(input);
    if (!parsed.success) return failure("invalid_input");
    if (!hasRole(ctx.roles, "owner")) return failure("forbidden");
    const limited = await proofAttemptLimited();
    if (limited) return limited;
    const claims = await getSessionClaims();
    const oldEmail = claims.email;
    if (!oldEmail) return failure("invalid_input");
    // No cookie storage: the session the second verification returns never reaches this device's cookies.
    const verifier = createPublicClient();
    const first = await verifier.auth.verifyOtp({ email: oldEmail, token: parsed.data.currentCode, type: "email_change" });
    if (first.error) return authFailure(first.error, "invalid_code");
    const second = await verifier.auth.verifyOtp({ email: parsed.data.newEmail, token: parsed.data.newCode, type: "email_change" });
    if (second.error) return authFailure(second.error, "invalid_code");
    const changedTo = second.data.user?.email?.toLowerCase();
    await endSessionByToken(second.data.session?.access_token ?? first.data.session?.access_token);
    if (second.data.user?.id !== claims.userId || changedTo !== parsed.data.newEmail) return failure("invalid_code");
    await (await createClient()).auth.refreshSession();
    await recordAuthEvent("auth.email_changed", { userId: claims.userId, method: "email_code", aal: claims.aal, tenantId: ctx.tenantId });
    await sendNotice(oldEmail, "email_changed");
    return { ok: true };
  });
}

"use server";

import { markAction } from "@/lib/observability/db-timing";
import { resolveServiceContext, type ServiceContextResult } from "@/lib/auth/context";
import { AuthUnavailableError, getSessionClaims, type RequiredAccess } from "@/lib/auth/tenant";
import {
  confirmEmailChange,
  dismissTotpPrompt,
  reauthenticate,
  recordSignIn,
  requestEmailChange,
  startTotpEnrolment,
  unenrolTotp,
  verifyTotpEnrolment,
  type SecurityResult,
} from "./security";

/**
 * V2-11 11-04: account security actions on the session user's own Auth account (guard kind `member` in
 * tests/security/guard-manifest.ts): each resolves the caller's membership from the session (`resolveServiceContext()`, no
 * permission, `billing` access: a locked clinic's members can still secure their account) before reading any input; no
 * user id, tenant or `*Override` is taken from input; no service-role client. The ones on the D-11 list
 * (`requestEmailChangeAction`, `unenrolTotpAction`, and since 11-07 `startTotpEnrolmentAction` / `verifyTotpEnrolmentAction`) are sensitive actions (`session_is_live`, fresh membership and level;
 * lib/auth/sensitive-actions.ts) and call `requireRecentAuth` before acting. See features/auth/security.ts.
 */

type Failure = Extract<SecurityResult, { ok: false }>;

/** `billing` access (full, locked or onboarding): securing one's own account is not a clinic operation. Typed, not a literal (the inventory reads a literal as a permission). */
const ACCOUNT_ACCESS: RequiredAccess = "billing";

function refused(resolved: Extract<ServiceContextResult, { ok: false }>): Failure {
  if (resolved.reason === "unauthenticated") return { ok: false, code: "unauthenticated", message: "Unauthenticated" };
  if (resolved.reason === "unavailable") return { ok: false, code: "unavailable", message: resolved.error };
  return { ok: false, code: "forbidden", message: resolved.error };
}

/** The verified session only (no clinic needed: a user of several clinics, or of none yet, signs in too). */
async function signedIn(): Promise<Failure | null> {
  try {
    await getSessionClaims();
    return null;
  } catch (err) {
    if (err instanceof AuthUnavailableError) return { ok: false, code: "unavailable", message: "We could not finish that. Try again." };
    return { ok: false, code: "unauthenticated", message: "Unauthenticated" };
  }
}

/** After a browser sign-in: records `auth.sign_in` and answers whether to show the owner TOTP prompt (guard kind `authenticated`). */
export async function recordSignInAction(): Promise<SecurityResult<{ promptTotp: boolean }>> {
  await markAction("auth.record_sign_in_action");
  return (await signedIn()) ?? recordSignIn();
}

/** "Not now" on the owner TOTP prompt (30 days; guard kind `authenticated`). */
export async function dismissTotpPromptAction(): Promise<SecurityResult> {
  await markAction("auth.dismiss_totp_prompt_action");
  return (await signedIn()) ?? dismissTotpPrompt();
}

/** The re-auth dialog: `{ method: "totp", code }`, `{ method: "password", password, captchaToken }` or (11-07b) `password_totp` with both. */
export async function reauthenticateAction(input: { method: "totp" | "password" | "password_totp"; code?: string; password?: string; captchaToken?: string | null }): Promise<SecurityResult> {
  await markAction("auth.reauthenticate_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS);
  if (!resolved.ok) return refused(resolved);
  return reauthenticate(resolved.ctx, input);
}

/** D-11 (V2-11 11-07, review HIGH-2): enrolling a factor needs recent authentication (start and verify). */
export async function startTotpEnrolmentAction(): Promise<SecurityResult<{ factorId: string; qrCode: string; secret: string }>> {
  await markAction("auth.start_totp_enrolment_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS, { sensitive: "account.mfa_enrol" });
  if (!resolved.ok) return refused(resolved);
  return startTotpEnrolment();
}

export async function verifyTotpEnrolmentAction(input: { factorId: string; code: string }): Promise<SecurityResult> {
  await markAction("auth.verify_totp_enrolment_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS, { sensitive: "account.mfa_enrol" });
  if (!resolved.ok) return refused(resolved);
  return verifyTotpEnrolment(resolved.ctx, input);
}

/** D-11: recent authentication (a fresh code) first. */
export async function unenrolTotpAction(input: { factorId: string }): Promise<SecurityResult> {
  await markAction("auth.unenrol_totp_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS, { sensitive: "account.mfa_unenrol" });
  if (!resolved.ok) return refused(resolved);
  return unenrolTotp(resolved.ctx, input);
}

/** D-11, owners only (staff are re-invited, AUTH §3.7): most-sensitive recent authentication, then codes to both addresses. */
export async function requestEmailChangeAction(input: { newEmail: string }): Promise<SecurityResult> {
  await markAction("auth.request_email_change_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS, { sensitive: "account.email_change" });
  if (!resolved.ok) return refused(resolved);
  return requestEmailChange(resolved.ctx, input);
}

export async function confirmEmailChangeAction(input: { newEmail: string; currentCode: string; newCode: string }): Promise<SecurityResult> {
  await markAction("auth.confirm_email_change_action");
  const resolved = await resolveServiceContext(undefined, ACCOUNT_ACCESS);
  if (!resolved.ok) return refused(resolved);
  return confirmEmailChange(resolved.ctx, input);
}

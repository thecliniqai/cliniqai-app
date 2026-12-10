"use server";

import type { SetPasswordResult } from "./password-flows";
import { changePassword, setNewPassword } from "./service";
import { acceptInviteWithPassword, type AcceptInviteWithPasswordResult } from "./invite-flows";
import { markAction } from "@/lib/observability/db-timing";
import {
  completeSignup,
  endOtherSessionsAfterSignup,
  signupVerifyGate,
  type CompleteSignupResult,
  type EndOtherSessionsResult,
  type SignupVerifyGateResult,
} from "./signup";

/**
 * Password server actions (V2-03 03-12a: AUTH-04b, FT-05, A00-5). Guard kind `self` (tests/security/guard-manifest.ts):
 * each acts only on the session user's own account, authenticated from the request's cookie session; the input
 * carries passwords only (no user id, no `*Override`). See features/auth/service.ts for the order of checks.
 */

/** `/profile` change password: current + new password; other sessions are signed out on success. */
export async function changePasswordAction(input: {
  currentPassword: string;
  newPassword: string;
}): Promise<SetPasswordResult> {
  await markAction("auth.change_password_action");
  return changePassword(input);
}

/** Forgot-password final step, on the recovery session the browser just established with the emailed code (R-5). */
export async function setNewPasswordAction(input: { newPassword: string }): Promise<SetPasswordResult> {
  await markAction("auth.set_new_password_action");
  return setNewPassword(input);
}

/**
 * AUTH-06 (V2-05 05-07b): an invitee without an account sets a password from the `/join` link. Public by design (the
 * invitee has no session): the invitation token is the authorisation, checked after the server-side Turnstile check,
 * the password policy and FT-05 (features/auth/invite-flows.ts; guard kind `public-token` in the manifest). The account
 * is created only for the address the invitation names; nothing of the account or the clinic is returned.
 */
export async function acceptInviteWithPasswordAction(input: {
  token: string;
  password: string;
  turnstileToken: string;
}): Promise<AcceptInviteWithPasswordResult> {
  await markAction("auth.accept_invite_with_password_action");
  return acceptInviteWithPassword(input);
}

/**
 * V2-13b 13B-02 (AUTH-07, AUTH §3.1): the owner signup's last step, on the session the browser just established with the emailed
 * signup code: sets the entered password again (pre-account hijack guard) and signs out every other session. Guard kind `self`.
 */
export async function completeSignupAction(input: { password: string }): Promise<CompleteSignupResult> {
  await markAction("auth.complete_signup_action");
  return completeSignup(input);
}

/**
 * CLQ-14 (AUTH §3.1): after the signup page signed in with the password just set, ends every other session of the caller's own
 * account (the emailed-code one), keeping the caller's. No input; the verified session only (guard kind `authenticated`).
 */
export async function endOtherSessionsAfterSignupAction(): Promise<EndOtherSessionsResult> {
  await markAction("auth.end_other_sessions_after_signup_action");
  return endOtherSessionsAfterSignup();
}

/**
 * V2-13b 13B-02: the per-address signup code limiter (5 per 15 minutes), called before each code check. Public by design (no
 * session yet): it only spends the budget of the address it names and answers allowed or not.
 */
export async function signupVerifyGateAction(email: string): Promise<SignupVerifyGateResult> {
  await markAction("auth.signup_verify_gate_action");
  return signupVerifyGate(email);
}

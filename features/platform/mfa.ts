"use server";

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import { markAction } from "@/lib/observability/db-timing";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { recordAuthEvent } from "@/features/auth/security";
import { authErrorCodeOf, isRateLimitCode } from "@/features/auth/errors";
import { parseWhoami, REQUIRED_FACTORS } from "./guard";

/**
 * V2-13c 13C-01 (AUTH_REDESIGN §4.6 platform side, D-3; T-13C-01, T-13C-07): the platform admin's own TOTP factors. Guard kind
 * `platform` (tests/security/guard-manifest.ts): each action reads the caller from the cookie session, then asks
 * `platform.whoami()` (an active platform_admins row; any aal); anyone else is refused before any Auth call. No user id is taken
 * from input; no service-role client; GoTrue writes the upgraded (aal2) session to the cookies.
 *
 * - `platformMfaVerifyAction(code)`: an admin with a verified factor and an aal1 session steps up to aal2 with a code.
 * - `platformMfaStartAction()`: starts the next enrolment ("Phone" first, then "Backup"); abandoned unverified factors are
 *   removed first. The first factor needs a password sign-in within 10 minutes (`requireRecentAuth`, the 11-07 HIGH-2 rule: an
 *   unattended session must not enrol someone else's authenticator; the gate is the clinic enrolment's, `account.mfa_enrol`, reused
 *   for its rule and log name: this entry is not on the clinic lists, whose specs seed clinic members); a second one needs the aal2 session (GoTrue refuses an
 *   aal1 enrolment once a factor exists).
 * - `platformMfaConfirmAction(factorId, code)`: the first code verifies the factor (the session becomes aal2).
 * Answers carry no secrets but the enrolment's own QR and key (shown once to the admin).
 */
export type PlatformMfaResult<T = Record<never, never>> =
  | ({ ok: true; verifiedFactors: number; aal: "aal1" | "aal2" } & T)
  | { ok: false; code: "unauthenticated" | "forbidden" | "invalid_input" | "invalid_code" | "recent_auth_required" | "rate_limited" | "unavailable"; message?: string };

type Failure = Extract<PlatformMfaResult, { ok: false }>;
const fail = (code: Failure["code"], message?: string): Failure => ({ ok: false, code, ...(message ? { message } : {}) });

const codeSchema = z.string().trim().regex(/^\d{6}$/);

/** The caller as a platform admin (any aal), or a refusal. */
async function adminState(): Promise<{ userId: string; aal: "aal1" | "aal2"; verifiedFactors: number } | Failure> {
  let userId: string;
  try {
    userId = (await getSessionClaims()).userId;
  } catch (err) {
    return err instanceof UnauthenticatedError ? fail("unauthenticated") : fail("unavailable");
  }
  const { data, error } = await (await createClient()).rpc("platform_whoami");
  if (error) {
    log.warn({ event: "platform.mfa.whoami_failed", code: errorTag(error), requestId: await getRequestId() });
    return fail("unavailable");
  }
  const who = parseWhoami(data);
  if (!who) return fail("forbidden");
  return { userId, ...who };
}

function authFailure(error: unknown, fallback: Failure["code"]): Failure {
  return isRateLimitCode(authErrorCodeOf(error)) ? fail("rate_limited") : fail(fallback);
}

export async function platformMfaVerifyAction(input: unknown): Promise<PlatformMfaResult> {
  await markAction("platform.mfa_verify_action");
  const state = await adminState();
  if ("ok" in state) return state;
  const parsed = z.object({ code: codeSchema }).safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const db = await createClient();
  const { data: list, error: listError } = await db.auth.mfa.listFactors();
  if (listError) return fail("unavailable");
  // Either authenticator's code is accepted: GoTrue lists the factors in no fixed order.
  const verified = list?.totp?.filter((f) => f.status === "verified") ?? [];
  if (verified.length === 0) return fail("invalid_input");
  let error: unknown = null;
  for (const factor of verified) {
    ({ error } = await db.auth.mfa.challengeAndVerify({ factorId: factor.id, code: parsed.data.code }));
    if (!error) break;
  }
  if (error) return authFailure(error, "invalid_code");
  await recordAuthEvent("auth.reauthenticated", { userId: state.userId, method: "totp", aal: "aal2" });
  return { ok: true, verifiedFactors: state.verifiedFactors, aal: "aal2" };
}

export async function platformMfaStartAction(): Promise<PlatformMfaResult<{ factorId: string; qrCode: string; secret: string; name: string }>> {
  await markAction("platform.mfa_start_action");
  const state = await adminState();
  if ("ok" in state) return state;
  if (state.verifiedFactors >= REQUIRED_FACTORS) return fail("invalid_input");
  if (state.verifiedFactors > 0 && state.aal !== "aal2") return fail("invalid_input");
  // 13C-06a (adv M4): every enrolment, the second one too, needs recent authentication (no factor: a password within 10 minutes;
  // one factor: a code within 10 minutes), so an unattended session cannot add someone else's authenticator.
  const recent = await requireRecentAuth("account.mfa_enrol", "sensitive");
  if (!recent.ok) {
    return recent.reason === "RECENT_AUTH_REQUIRED" ? fail("recent_auth_required", recent.error) : fail("unavailable");
  }
  const db = await createClient();
  const { data: list, error: listError } = await db.auth.mfa.listFactors();
  if (listError) return fail("unavailable");
  for (const factor of list?.all ?? []) {
    if (factor.status !== "verified") await db.auth.mfa.unenroll({ factorId: factor.id });
  }
  const name = state.verifiedFactors === 0 ? "Phone" : "Backup";
  const { data, error } = await db.auth.mfa.enroll({ factorType: "totp", friendlyName: name });
  if (error || !data) return authFailure(error, "unavailable");
  return { ok: true, verifiedFactors: state.verifiedFactors, aal: state.aal, factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret, name };
}

export async function platformMfaConfirmAction(input: unknown): Promise<PlatformMfaResult> {
  await markAction("platform.mfa_confirm_action");
  const state = await adminState();
  if ("ok" in state) return state;
  const parsed = z.object({ factorId: z.string().uuid(), code: codeSchema }).safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const db = await createClient();
  const { error } = await db.auth.mfa.challengeAndVerify({ factorId: parsed.data.factorId, code: parsed.data.code });
  if (error) return authFailure(error, "invalid_code");
  await recordAuthEvent("auth.mfa_enrolled", { userId: state.userId, method: "totp", aal: "aal2" });
  return { ok: true, verifiedFactors: state.verifiedFactors + 1, aal: "aal2" };
}

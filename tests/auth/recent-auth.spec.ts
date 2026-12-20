/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5 / §4.6; D-8): the recent-authentication rule (`lib/auth/recent-auth-rules.ts`), the
 * refusal reader the re-auth dialog uses, the session-policy constants against the database's, the proxy's time-box check,
 * the idle screens and the coarse user-agent class. Pure; the database constants through psql on the local stack.
 */
import { describe, expect, it } from "vitest";
import {
  RECENT_AUTH_MESSAGES,
  RECENT_AUTH_REQUIRED,
  RECENT_AUTH_SECONDS,
  REAUTH_DISMISSED_MESSAGE,
  reauthOutcomeMessage,
  recentAuthRefusal,
  recentAuthVerdict,
  type RecentAuthFacts,
} from "@/lib/auth/recent-auth-rules";
import { SESSION_IDLE_SECONDS, SESSION_MAX_AGE_SECONDS, sessionPastTimeBox } from "@/lib/auth/session-policy";
import { IDLE_SIGN_OUT_MS, isIdleGuardedPath } from "@/lib/auth/idle";
import { idleSignOutTarget } from "@/lib/auth/hard-sign-out";
import { uaClass } from "@/lib/auth/ua-class";
import { RECENT_AUTH_ACTIONS, SENSITIVE_ACTIONS } from "@/lib/auth/sensitive-actions";
import { classifyAuthAnswer, isDefinitiveAuthRejection, TOKEN_HOOK_REFUSAL_MESSAGE } from "@/lib/auth/auth-failure";
import { psql } from "../helpers/sql";

const NOW = Date.UTC(2026, 10, 29, 10, 0, 0);
const at = (secondsAgo: number) => Math.floor(NOW / 1000) - secondsAgo;

function facts(over: Partial<RecentAuthFacts>): RecentAuthFacts {
  return { hasTotp: false, aal: "aal1", amr: [], sessionLive: true, level: "sensitive", nowMs: NOW, ...over };
}

describe("recentAuthVerdict: the D-11 matrix", () => {
  it("a user with a TOTP factor on an aal1 session is refused and asked for the code (the password alone is not enough)", () => {
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal1", amr: [{ method: "password", timestamp: at(10) }] }))).toEqual({ ok: false, method: "totp" });
  });

  it("aal2 with a code typed 9 minutes ago passes; 11 minutes ago is refused", () => {
    const amr = (age: number) => [{ method: "totp", timestamp: at(age) }, { method: "password", timestamp: at(3600) }];
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: amr(9 * 60) }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: amr(11 * 60) }))).toEqual({ ok: false, method: "totp" });
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [{ method: "mfa/totp", timestamp: at(30) }] }))).toEqual({ ok: true });
  });

  it("no factor: a password within 10 minutes passes (9 min), an older one is refused (11 min); the boundary is 600 s", () => {
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(9 * 60) }] }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(11 * 60) }] }))).toEqual({ ok: false, method: "password" });
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(RECENT_AUTH_SECONDS) }] }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(RECENT_AUTH_SECONDS + 1) }] }))).toEqual({ ok: false, method: "password" });
  });

  it("an emailed code never counts as a password; a missing or malformed amr is refused", () => {
    expect(recentAuthVerdict(facts({ amr: [{ method: "otp", timestamp: at(5) }] }))).toEqual({ ok: false, method: "password" });
    expect(recentAuthVerdict(facts({ amr: undefined }))).toEqual({ ok: false, method: "password" });
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: "now" }] }))).toEqual({ ok: false, method: "password" });
  });

  it("most-sensitive: a dead session is refused even with a fresh password or code; sensitive does not ask", () => {
    const fresh = [{ method: "password", timestamp: at(5) }];
    expect(recentAuthVerdict(facts({ amr: fresh, level: "most-sensitive", sessionLive: false }))).toEqual({ ok: false, method: "password" });
    expect(recentAuthVerdict(facts({ amr: fresh, level: "most-sensitive", sessionLive: true }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ amr: fresh, level: "sensitive", sessionLive: false }))).toEqual({ ok: true });
    expect(
      recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [{ method: "totp", timestamp: at(5) }], level: "most-sensitive", sessionLive: false })),
    ).toEqual({ ok: false, method: "totp" });
  });

  it("11-07 HIGH-2 / 11-07b: a factor counts only with a password no older than 600 s before its enrolment, at any factor age", () => {
    const enrolledAgo = (s: number) => NOW - s * 1000;
    const code = { method: "totp", timestamp: at(5) };
    const pw = (age: number) => ({ method: "password", timestamp: at(age) });
    // Enrolled 2 h ago; the session's password 2.5 h old (an unattended session, the attacker enrolled without it): password AND code.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(9000)], factorEnrolledAtMs: enrolledAgo(7200) }))).toEqual({
      ok: false,
      method: "password_totp",
    });
    // The same factor with the password 125 min old (within 600 s before the enrolment), or entered after it: passes.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(7500)], factorEnrolledAtMs: enrolledAgo(7200) }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(60)], factorEnrolledAtMs: enrolledAgo(7200) }))).toEqual({ ok: true });
    // No password at all: refused.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code], factorEnrolledAtMs: enrolledAgo(7200) }))).toEqual({ ok: false, method: "password_totp" });
    // 11-07b: no 24-hour escape. A factor 25 h / 3 days old on a session whose password predates it by more than 600 s: refused.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(26 * 3600)], factorEnrolledAtMs: enrolledAgo(25 * 3600) }))).toEqual({
      ok: false,
      method: "password_totp",
    });
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(4 * 86400)], factorEnrolledAtMs: enrolledAgo(3 * 86400) }))).toEqual({
      ok: false,
      method: "password_totp",
    });
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code], factorEnrolledAtMs: enrolledAgo(3 * 86400) }))).toEqual({ ok: false, method: "password_totp" });
    // A later sign-in on that device (any password after the enrolment) satisfies it; the code still has to be fresh.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal2", amr: [code, pw(2 * 86400)], factorEnrolledAtMs: enrolledAgo(3 * 86400) }))).toEqual({ ok: true });
    // The second device (signed in before the factor existed, aal1): asked for the password and a code, not the code alone.
    expect(recentAuthVerdict(facts({ hasTotp: true, aal: "aal1", amr: [pw(4 * 86400)], factorEnrolledAtMs: enrolledAgo(3 * 86400) }))).toEqual({
      ok: false,
      method: "password_totp",
    });
    expect(
      recentAuthVerdict(facts({ hasTotp: true, aal: "aal1", amr: [pw(4 * 86400)], factorEnrolledAtMs: enrolledAgo(3 * 86400), level: "most-sensitive", sessionLive: false })),
    ).toEqual({ ok: false, method: "password_totp" });
  });

  it("a timestamp far in the future is not fresh (only 30 s of clock skew is tolerated)", () => {
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(-20) }] }))).toEqual({ ok: true });
    expect(recentAuthVerdict(facts({ amr: [{ method: "password", timestamp: at(-3600) }] }))).toEqual({ ok: false, method: "password" });
  });
});

describe("recentAuthRefusal: what the re-auth dialog reads from each result shape", () => {
  it("reads the AppError shape, the string shape and the route's JSON; anything else is not a refusal", () => {
    expect(recentAuthRefusal({ ok: false, error: { code: "FORBIDDEN", message: RECENT_AUTH_MESSAGES.totp, reason: RECENT_AUTH_REQUIRED } })).toBe("totp");
    expect(recentAuthRefusal({ success: false, error: RECENT_AUTH_MESSAGES.password })).toBe("password");
    expect(recentAuthRefusal({ error: RECENT_AUTH_MESSAGES.totp, reason: RECENT_AUTH_REQUIRED })).toBe("totp");
    expect(recentAuthRefusal({ ok: false, error: { code: "FORBIDDEN", message: RECENT_AUTH_MESSAGES.totp } })).toBeNull();
    expect(recentAuthRefusal({ success: false, error: "You do not have permission to perform this action." })).toBeNull();
    expect(recentAuthRefusal({ ok: false, code: "recent_auth_required", message: RECENT_AUTH_MESSAGES.totp })).toBe("totp");
    expect(recentAuthRefusal({ ok: false, code: "invalid_code", message: RECENT_AUTH_MESSAGES.totp })).toBeNull();
    expect(recentAuthRefusal({ success: false, error: RECENT_AUTH_MESSAGES.password_totp })).toBe("password_totp");
    expect(recentAuthRefusal({ ok: false, code: "recent_auth_required", message: RECENT_AUTH_MESSAGES.password_totp })).toBe("password_totp");
    expect(recentAuthRefusal({ ok: true, value: 1 })).toBeNull();
    expect(recentAuthRefusal(null)).toBeNull();
  });
});

describe("CLQ-31 reauthOutcomeMessage: a dismissed re-auth dialog never leaves a step text that names a missing field", () => {
  it("the billing results' refusal shape (`code: recent_auth_required`) reads as the dismissed text; other refusals keep their own", () => {
    for (const method of ["password", "totp", "password_totp"] as const) {
      const refused = { ok: false, code: "recent_auth_required", message: RECENT_AUTH_MESSAGES[method] };
      expect(reauthOutcomeMessage(refused, refused.message)).toBe(REAUTH_DISMISSED_MESSAGE);
    }
    expect(reauthOutcomeMessage({ ok: false, message: "The subscription changed. Reload." }, "The subscription changed. Reload.")).toBe(
      "The subscription changed. Reload.",
    );
    expect(reauthOutcomeMessage({ ok: false, code: "not_available", message: "x" }, "fallback")).toBe("fallback");
    expect(REAUTH_DISMISSED_MESSAGE).not.toMatch(/password|code/i);
  });
});

describe("the D-11 list", () => {
  it("names only entry points that are on the sensitive list (each also gets the three fresh checks)", () => {
    for (const [action, spec] of Object.entries(RECENT_AUTH_ACTIONS)) {
      const listed = SENSITIVE_ACTIONS[action as keyof typeof SENSITIVE_ACTIONS] as readonly string[] | undefined;
      expect(listed, action).toBeDefined();
      for (const entry of spec.entries) expect(listed).toContain(entry);
    }
  });
});

describe("session policy (D-8): the app's numbers equal the token hook's", () => {
  it("14 days and 7 days, as private.session_policy_*", () => {
    const [maxAge, idle] = psql("select private.session_policy_max_age_seconds() || '|' || private.session_policy_idle_seconds()")[0]!.split("|");
    expect(Number(maxAge)).toBe(SESSION_MAX_AGE_SECONDS);
    expect(Number(idle)).toBe(SESSION_IDLE_SECONDS);
  });

  it("the proxy ends a token whose session is past 14 days (sess_iat); a token without the claim is left to the hook", () => {
    expect(sessionPastTimeBox(at(SESSION_MAX_AGE_SECONDS - 1), NOW)).toBe(false);
    expect(sessionPastTimeBox(at(SESSION_MAX_AGE_SECONDS + 1), NOW)).toBe(true);
    expect(sessionPastTimeBox(undefined, NOW)).toBe(false);
    expect(sessionPastTimeBox("1700000000", NOW)).toBe(false);
  });
});

describe("the token hook's refusal is a definitive sign-out (D-8)", () => {
  it("the hook's 403 text is the one the proxy and the transport treat as definitive; other 403 'unknown' answers stay retryable", () => {
    const hookText = psql(`select private.session_age_token_hook(jsonb_build_object('claims', jsonb_build_object('amr', '[]'::jsonb))) -> 'error' ->> 'message'`)[0];
    expect(hookText).toBe(TOKEN_HOOK_REFUSAL_MESSAGE);
    const err = (message: string, code: unknown = "unknown") => ({ __isAuthError: true, name: "AuthApiError", status: 403, code, message });
    expect(isDefinitiveAuthRejection(err(TOKEN_HOOK_REFUSAL_MESSAGE))).toBe(true);
    expect(isDefinitiveAuthRejection(err("Forbidden"))).toBe(false);
    expect(isDefinitiveAuthRejection({ ...err(TOKEN_HOOK_REFUSAL_MESSAGE), status: 500 })).toBe(false);
    expect(classifyAuthAnswer(403, { code: "unknown", message: TOKEN_HOOK_REFUSAL_MESSAGE }, "2024-01-01")).toBe("definitive");
    expect(classifyAuthAnswer(403, { code: "unknown", message: "Something else" }, "2024-01-01")).toBe("unavailable");
  });
});

describe("idle sign-out (D-9)", () => {
  it("guards the consultation and a patient's record (every tab), not Today, the patient list or settings", () => {
    const id = "6f1c2b6e-4a0b-4d8e-9a6b-3c2d1e0f9a8b";
    expect(isIdleGuardedPath(`/consultation/${id}`)).toBe(true);
    expect(isIdleGuardedPath(`/patients/${id}`)).toBe(true);
    expect(isIdleGuardedPath(`/patients/${id}/visits`)).toBe(true);
    for (const path of ["/today", "/patients", "/patients/new", "/schedule", "/settings/team", "/profile"]) expect(isIdleGuardedPath(path), path).toBe(false);
    expect(IDLE_SIGN_OUT_MS).toBe(600_000);
  });

  it("lands on /login with the email prefilled (this device only)", () => {
    // 11-07 (review A L-4): never the email in the URL (sessionStorage instead; tests/pwa/hard-sign-out.spec.ts).
    expect(idleSignOutTarget()).toBe("/login");
  });
});

describe("coarse user-agent class (D-10: no version, model or anything else of the header)", () => {
  it.each([
    ["Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1", "Safari on iOS"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 Edg/129.0.0.0", "Edge on Windows"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5; rv:130.0) Gecko/20100101 Firefox/130.0", "Firefox on macOS"],
    ["curl/8.5.0", "Other"],
  ])("%s -> %s", (ua, expected) => {
    expect(uaClass(ua)).toBe(expected);
    expect(uaClass(ua)).toMatch(/^[A-Za-z]{1,20}( on [A-Za-z ]{1,20})?$/);
  });
});

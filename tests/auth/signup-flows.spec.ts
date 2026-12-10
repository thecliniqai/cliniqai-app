/**
 * V2-13b 13B-02 (AUTH-07, AUTH §3.1; T-13B-04): owner signup flows with fake auth clients.
 * - submitSignup answers the SAME result for a new address, an existing confirmed address (GoTrue's obfuscated answer), any other
 *   Auth error and a transport failure (the Send Email hook failing, 03-13 D L-3); only CAPTCHA and the rate limit are shown;
 * - verifySignupCode spends the per-address limiter first and never reaches GoTrue when it refuses;
 * - completeSignup sets the entered password again (pre-account hijack guard) and signs the other sessions out; a stale or missing
 *   emailed-code session, an unconfirmed address and a breached password are refused before any update; `same_password` is success.
 * Synthetic addresses and passwords only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { finishSignup, resendSignupCode, submitSignup, verifySignupCode } from "@/features/auth/signup-flows";
import { completeSignup, endOtherSessionsAfterSignup, signupVerifyGate } from "@/features/auth/signup";
import { en } from "@/messages/en";

const EMAIL = "owner-13b02@example.test";
// Built at run time (no credential-looking literal in the source; gitleaks generic-api-key).
const PASSWORD = ["Synthetic", "owner", String(13_000 + 13)].join("-");
const details = { fullName: "Synthetic Owner", email: EMAIL, password: PASSWORD, acceptTerms: true as const };

function authClient(signUp: () => Promise<unknown>) {
  const auth = {
    signUp: vi.fn(signUp),
    resend: vi.fn(async () => ({ data: {}, error: null })),
    verifyOtp: vi.fn(async () => ({ data: { session: { access_token: "x" } }, error: null })),
  };
  return { client: { auth } as unknown as Pick<SupabaseClient, "auth">, auth };
}

describe("submitSignup: one answer whatever the address's state", () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["a new address", async () => ({ data: { user: { id: "u1" }, session: null }, error: null })],
    ["an existing confirmed address (obfuscated user)", async () => ({ data: { user: { id: "fake", identities: [] }, session: null }, error: null })],
    ["the email hook failing", async () => ({ data: { user: null, session: null }, error: { code: "hook_timeout", status: 500 } })],
    ["an unexpected Auth error", async () => ({ data: { user: null, session: null }, error: { code: "unexpected_failure", status: 500 } })],
    ["a transport failure", async () => Promise.reject(new Error("network"))],
  ];
  it.each(cases)("%s → the code step", async (_label, answer) => {
    const { client, auth } = authClient(answer);
    expect(await submitSignup(client, details)).toEqual({ ok: true });
    expect(auth.signUp).toHaveBeenCalledWith({
      email: EMAIL,
      password: PASSWORD,
      options: { data: { full_name: "Synthetic Owner", terms_version: expect.any(String) } },
    });
  });

  it("a failed CAPTCHA and the rate limit are shown", async () => {
    const captcha = authClient(async () => ({ data: {}, error: { code: "captcha_failed", status: 400 } }));
    expect(await submitSignup(captcha.client, details, { required: true, token: "t" })).toMatchObject({ ok: false, code: "captcha_failed" });
    const limited = authClient(async () => ({ data: {}, error: { code: "over_request_rate_limit", status: 429 } }));
    expect(await submitSignup(limited.client, details)).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("sign-ups switched off at Auth (signup_disabled, global) say so instead of a code step that cannot succeed", async () => {
    const closed = authClient(async () => ({ data: { user: null, session: null }, error: { code: "signup_disabled", status: 422 } }));
    expect(await submitSignup(closed.client, details)).toEqual({ ok: false, code: "signup_closed", message: en.auth.signup.closed });
  });

  it("refuses without Terms acceptance or a CAPTCHA token before calling Auth", async () => {
    const { client, auth } = authClient(async () => ({ data: {}, error: null }));
    expect(await submitSignup(client, { ...details, acceptTerms: false as never })).toMatchObject({ ok: false, code: "invalid_input" });
    expect(await submitSignup(client, details, { required: true, token: null })).toMatchObject({ ok: false, code: "captcha_required" });
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it("resend answers the same whatever Auth says", async () => {
    const { client, auth } = authClient(async () => ({}));
    auth.resend.mockResolvedValueOnce({ data: {}, error: { code: "user_not_found", status: 400 } } as never);
    expect(await resendSignupCode(client, EMAIL)).toEqual({ ok: true });
  });
});

describe("verifySignupCode", () => {
  it("the per-address limiter refuses before GoTrue is asked", async () => {
    const { client, auth } = authClient(async () => ({}));
    const gate = vi.fn(async () => ({ ok: false, reason: "limited" }));
    expect(await verifySignupCode(client, { email: EMAIL, code: "12345678" }, { gate })).toEqual({
      ok: false,
      code: "rate_limited",
      message: en.auth.signup.verify_limited,
    });
    expect(gate).toHaveBeenCalledWith(EMAIL);
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<{ ok: boolean; reason?: string }>]>([
    ["the action call rejects (network fault, stale action id)", () => Promise.reject(new Error("An unexpected response was received from the server."))],
    ["the action call throws synchronously", () => {
      throw new TypeError("Failed to fetch");
    }],
    ["the limiter could not answer", async () => ({ ok: false, reason: "unavailable" })],
    ["a refusal without a reason", async () => ({ ok: false })],
    ["an empty answer", async () => undefined as never],
  ])("%s: 'couldn't check the code', never the rate-limit text, and GoTrue is not asked", async (_label, answer) => {
    const { client, auth } = authClient(async () => ({}));
    const gate = vi.fn(answer);
    expect(await verifySignupCode(client, { email: EMAIL, code: "12345678" }, { gate })).toEqual({
      ok: false,
      code: "unknown",
      message: en.auth.signup.verify_unavailable,
    });
    expect(en.auth.signup.verify_unavailable).not.toBe(en.auth.signup.verify_limited);
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("an allowed code is verified as type email; a wrong one is code_invalid", async () => {
    const { client, auth } = authClient(async () => ({}));
    const gate = vi.fn(async () => ({ ok: true }));
    expect(await verifySignupCode(client, { email: EMAIL, code: "12345678" }, { gate })).toEqual({ ok: true });
    expect(auth.verifyOtp).toHaveBeenCalledWith({ email: EMAIL, token: "12345678", type: "email" });
    auth.verifyOtp.mockResolvedValueOnce({ data: { session: null }, error: { code: "otp_expired", status: 403 } } as never);
    expect(await verifySignupCode(client, { email: EMAIL, code: "87654321" }, { gate })).toMatchObject({ ok: false, code: "code_invalid" });
  });
});

describe("signupVerifyGate: a real limit and a limiter fault are told apart", () => {
  const rpcDb = (rpc: () => Promise<unknown>) => ({ db: { auth: {}, rpc: vi.fn(rpc) } as unknown as Pick<SupabaseClient, "auth" | "rpc"> });
  const later = () => new Date(Date.now() + 600_000).toISOString();

  it("allowed by the database → ok", async () => {
    expect(await signupVerifyGate(EMAIL, rpcDb(async () => ({ data: [{ allowed: true, remaining: 4, reset_at: later() }], error: null })))).toEqual({ ok: true });
  });

  it("refused by the database → limited (the only answer shown as a limit)", async () => {
    expect(await signupVerifyGate(EMAIL, rpcDb(async () => ({ data: [{ allowed: false, remaining: 0, reset_at: later() }], error: null })))).toEqual({
      ok: false,
      reason: "limited",
      message: en.auth.signup.verify_limited,
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    ["an RPC error", async () => ({ data: null, error: { code: "PGRST202", message: "x" } })],
    ["a transport failure", async () => Promise.reject(new Error("network"))],
    ["an unexpected result shape", async () => ({ data: [{ nope: 1 }], error: null })],
  ])("%s → unavailable (fails closed, not shown as a limit), address never logged", async (_label, rpc) => {
    const out = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await signupVerifyGate(EMAIL, rpcDb(rpc))).toEqual({ ok: false, reason: "unavailable", message: en.auth.signup.verify_unavailable });
      const lines = out.mock.calls.map((c) => String(c[0])).join("");
      expect(lines).toContain('"event":"ratelimit.unavailable"');
      expect(lines).not.toContain(EMAIL);
    } finally {
      out.mockRestore();
    }
  });

  it("not an email → invalid, before any data access", async () => {
    const d = rpcDb(async () => ({ data: null, error: null }));
    expect(await signupVerifyGate("not-an-email", d)).toMatchObject({ ok: false, reason: "invalid" });
    expect(d.db.rpc).not.toHaveBeenCalled();
  });
});

describe("completeSignup (pre-account hijack guard)", () => {
  const NOW = Date.UTC(2026, 10, 30, 6, 0, 0);
  const nowSec = Math.floor(NOW / 1000);
  const USER = "00000000-0000-4000-8000-0000000013b2";

  function db(opts: { amr?: unknown; confirmed?: boolean; updateError?: object | null } = {}) {
    const auth = {
      getClaims: vi.fn(async () => ({
        data: { claims: { sub: USER, amr: opts.amr ?? [{ method: "otp", timestamp: nowSec - 30 }] } },
        error: null,
      })),
      getUser: vi.fn(async () => ({ data: { user: { id: USER, email_confirmed_at: opts.confirmed === false ? null : "2026-11-30T05:59:30Z" } }, error: null })),
      updateUser: vi.fn(async () => ({ data: {}, error: opts.updateError ?? null })),
      signOut: vi.fn(async () => ({ error: null })),
    };
    return { db: { auth, rpc: vi.fn(async () => ({ data: true, error: null })) } as unknown as Pick<SupabaseClient, "auth" | "rpc">, auth };
  }
  const clear = vi.fn(async () => "clear" as const);
  beforeEach(() => clear.mockClear());

  it("sets the entered password again and signs out the other sessions", async () => {
    const { db: d, auth } = db();
    expect(await completeSignup({ password: PASSWORD }, { db: d, checkPwned: clear, now: () => NOW })).toEqual({
      ok: true,
      otherSessionsSignedOut: true,
    });
    expect(auth.updateUser).toHaveBeenCalledWith({ password: PASSWORD });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("same_password (the stored password already is the owner's) is success", async () => {
    const { db: d, auth } = db({ updateError: { code: "same_password", status: 422 } });
    expect(await completeSignup({ password: PASSWORD }, { db: d, checkPwned: clear, now: () => NOW })).toMatchObject({ ok: true });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("refuses a password session, a stale code session, an unconfirmed address and a breached password before any update", async () => {
    for (const [opts, pwned] of [
      [{ amr: [{ method: "password", timestamp: nowSec - 30 }] }, false],
      [{ amr: [{ method: "otp", timestamp: nowSec - 3_600 }] }, false],
      [{ confirmed: false }, false],
      [{}, true],
    ] as const) {
      const { db: d, auth } = db(opts);
      const check = vi.fn(async () => (pwned ? ("pwned" as const) : ("clear" as const)));
      const result = await completeSignup({ password: PASSWORD }, { db: d, checkPwned: check, now: () => NOW });
      expect(result.ok).toBe(false);
      expect(auth.updateUser).not.toHaveBeenCalled();
      expect(auth.signOut).not.toHaveBeenCalled();
    }
  });
});

describe("finishSignup (CLQ-14): a password session after the account is complete", () => {
  // The browser module never calls `auth.signOut` (ui-policy signout-guard): the client offers none, so a call would throw.
  function signInClient(answer: () => Promise<unknown>) {
    const auth = { signInWithPassword: vi.fn(answer) };
    return { client: { auth } as unknown as Pick<SupabaseClient, "auth">, auth };
  }
  function exits(other: () => Promise<{ ok: boolean }> = async () => ({ ok: true }), here: () => Promise<void> = async () => undefined) {
    return { endOtherSessions: vi.fn(other), endThisSession: vi.fn(here) };
  }
  const session = async () => ({ data: { session: { access_token: "x" }, user: { id: "u1" } }, error: null });
  const completed = async () => ({ ok: true as const, otherSessionsSignedOut: true });

  it("signs in with the password and a fresh CAPTCHA token only after the server step succeeded, then continues to /clinic/new", async () => {
    const order: string[] = [];
    const { client, auth } = signInClient(async () => {
      order.push("signIn");
      return session();
    });
    const ex = exits(async () => {
      order.push("endOthers");
      return { ok: true };
    });
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      {
        complete: async () => {
          order.push("complete");
          return { ok: true as const, otherSessionsSignedOut: true };
        },
        captchaToken: async () => {
          order.push("captcha");
          return "fresh-token";
        },
        captchaRequired: true,
        ...ex,
      },
    );
    expect(result).toEqual({ kind: "signed_in", next: "/clinic/new" });
    // The emailed-code session is ended on the server only after the password session exists; this device's session stays.
    expect(order).toEqual(["complete", "captcha", "signIn", "endOthers"]);
    expect(ex.endOtherSessions).toHaveBeenCalledTimes(1);
    expect(ex.endThisSession).not.toHaveBeenCalled();
    expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD, options: { captchaToken: "fresh-token" } });
  });

  it("never signs in when the server step failed, and hands its failure back", async () => {
    const { client, auth } = signInClient(session);
    const captchaToken = vi.fn(async () => "t");
    const ex = exits();
    const failure = { ok: false as const, code: "reauth_required" as const, message: en.auth.signup.session_lost };
    const result = await finishSignup(client, { email: EMAIL, password: PASSWORD }, { complete: async () => failure, captchaToken, captchaRequired: true, ...ex });
    expect(result).toEqual({ kind: "incomplete", failure });
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(ex.endOtherSessions).not.toHaveBeenCalled();
    expect(ex.endThisSession).not.toHaveBeenCalled();
    expect(captchaToken).not.toHaveBeenCalled();
  });

  const failures: Array<[string, () => Promise<unknown>]> = [
    ["refused credentials", async () => ({ data: { session: null }, error: { code: "invalid_credentials", status: 400 } })],
    ["a failed CAPTCHA", async () => ({ data: { session: null }, error: { code: "captcha_failed", status: 400 } })],
    ["the rate limit", async () => ({ data: { session: null }, error: { code: "over_request_rate_limit", status: 429 } })],
    ["no session in the answer", async () => ({ data: { session: null }, error: null })],
    ["a transport failure", async () => Promise.reject(new Error("network"))],
  ];
  it.each(failures)("%s → the sign-in fallback (/login?next=/clinic/new) with a message, never silent", async (_label, answer) => {
    const { client } = signInClient(answer);
    const ex = exits();
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      { complete: completed, captchaToken: async () => "t", captchaRequired: true, ...ex },
    );
    expect(result).toEqual({ kind: "sign_in_needed", next: "/login?next=%2Fclinic%2Fnew", message: en.auth.signup.sign_in_needed });
    // The emailed-code session is dropped (hardSignOut) before the owner is sent to sign in (not left to run its 600 s).
    expect(ex.endThisSession).toHaveBeenCalledTimes(1);
    expect(ex.endOtherSessions).not.toHaveBeenCalled();
  });

  const endFaults: Array<[string, () => Promise<{ ok: boolean }>]> = [
    ["answers a failure", async () => ({ ok: false })],
    ["throws", async () => Promise.reject(new Error("network"))],
  ];
  it.each(endFaults)("ending the emailed-code session %s → the owner still continues to /clinic/new", async (_label, other) => {
    const { client } = signInClient(session);
    const ex = exits(other);
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      { complete: completed, captchaToken: async () => "t", captchaRequired: true, ...ex },
    );
    expect(result).toEqual({ kind: "signed_in", next: "/clinic/new" });
    expect(ex.endOtherSessions).toHaveBeenCalledTimes(1);
    expect(ex.endThisSession).not.toHaveBeenCalled();
  });

  it("a failing sign-out on the fallback still sends the owner to sign in", async () => {
    const { client } = signInClient(async () => ({ data: { session: null }, error: { code: "invalid_credentials", status: 400 } }));
    const ex = exits(undefined, async () => Promise.reject(new Error("network")));
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      { complete: completed, captchaToken: async () => "t", captchaRequired: true, ...ex },
    );
    expect(result.kind).toBe("sign_in_needed");
    expect(ex.endThisSession).toHaveBeenCalledTimes(1);
  });

  it("no CAPTCHA token while the widget is on → the fallback, without a sign-in request", async () => {
    const { client, auth } = signInClient(session);
    const ex = exits();
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      { complete: completed, captchaToken: async () => null, captchaRequired: true, ...ex },
    );
    expect(result.kind).toBe("sign_in_needed");
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(ex.endThisSession).toHaveBeenCalledTimes(1);
  });

  it("without Turnstile configured, signs in with no CAPTCHA option", async () => {
    const { client, auth } = signInClient(session);
    const captchaToken = vi.fn(async () => "unused");
    const result = await finishSignup(
      client,
      { email: EMAIL, password: PASSWORD },
      { complete: async () => ({ ok: true as const, otherSessionsSignedOut: false }), captchaToken, captchaRequired: false, ...exits() },
    );
    expect(result.kind).toBe("signed_in");
    expect(captchaToken).not.toHaveBeenCalled();
    expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD });
  });
});

describe("endOtherSessionsAfterSignup (CLQ-14): the server ends the emailed-code session, keeping the caller's", () => {
  function db(opts: { sub?: string | null; signOutError?: object | null } = {}) {
    const auth = {
      getClaims: vi.fn(async () => ({ data: opts.sub === null ? null : { claims: { sub: opts.sub ?? "00000000-0000-4000-8000-0000000c1014" } }, error: null })),
      signOut: vi.fn(async () => ({ error: opts.signOutError ?? null })),
    };
    return { db: { auth } as unknown as Pick<SupabaseClient, "auth">, auth };
  }

  it("signs out the OTHER sessions of the caller's own account (scope others)", async () => {
    const { db: d, auth } = db();
    expect(await endOtherSessionsAfterSignup({ db: d })).toEqual({ ok: true });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("no session → unauthenticated, nothing signed out", async () => {
    const { db: d, auth } = db({ sub: null });
    expect(await endOtherSessionsAfterSignup({ db: d })).toMatchObject({ ok: false, code: "unauthenticated" });
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("Auth refuses the sign-out → unknown (the page continues; the code session ends on its own)", async () => {
    const { db: d } = db({ signOutError: { code: "unexpected_failure", status: 500 } });
    expect(await endOtherSessionsAfterSignup({ db: d })).toMatchObject({ ok: false, code: "unknown" });
  });
});

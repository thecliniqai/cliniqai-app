"use client";

import { focusOnMount } from "@/lib/ui/focus-on-mount";
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { en } from "@/messages/en";
import { LogIn } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { signIn } from "@/features/auth/password-flows";
import { ClinicShowcasePanel } from "@/components/auth/clinic-showcase-panel";
import { TurnstileField, type TurnstileFieldHandle } from "@/components/auth/turnstile-field";
import { AuthMobileBrand, FormMessage, PasswordInput } from "@/components/auth/auth-form-parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { useHydrated } from "@/lib/hooks/use-hydrated";
import { safeNextPath } from "@/lib/auth/safe-next";
import { publicEnv } from "@/lib/env";
import { afterSignIn, hasSessionCookie, onLoginArrival } from "@/lib/pwa/session-arrival";
import { IDLE_LOGIN_EMAIL_KEY, PARTIAL_SIGN_OUT_NOTICE } from "@/lib/auth/hard-sign-out";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { recordSignInAction } from "@/features/auth/security-actions";
import { TOTP_PROMPT_FLAG } from "@/components/shell/totp-prompt";
import { LegalLinks } from "@/components/legal/legal-links";

/** 06-09a (M-EVERYWHERE): `?signout=partial` (from hardSignOut or the no-JS form) shows PARTIAL_SIGN_OUT_NOTICE. */
const noSubscription = () => () => undefined;
const partialSignOut = () => new URLSearchParams(window.location.search).get("signout") === "partial";
const notOnServer = () => false;
/**
 * V2-11 11-04 (D-9): after an idle sign-out this device's user only types the password. 11-07 (review A L-4): the email comes from
 * this tab's sessionStorage (written by the sign-out after its purge), read once and removed; never from the URL.
 */
let idleEmail: string | null = null;
const prefilledEmail = () => {
  // Read once per page load (a stable snapshot for useSyncExternalStore), then removed from storage.
  if (idleEmail !== null) return idleEmail;
  try {
    idleEmail = window.sessionStorage.getItem(IDLE_LOGIN_EMAIL_KEY) ?? "";
    window.sessionStorage.removeItem(IDLE_LOGIN_EMAIL_KEY);
  } catch {
    idleEmail = "";
  }
  return idleEmail;
};
const noEmailOnServer = () => "";

/** Where to go after sign-in: the `next` the proxy set if it is a same-origin path (03-12c, T-03-04), else `/today` (R-14). */
function afterSignInPath(): string {
  return safeNextPath(new URLSearchParams(window.location.search).get("next")) ?? "/today";
}

export default function LoginPage() {
  const prefill = useSyncExternalStore(noSubscription, prefilledEmail, noEmailOnServer);
  const [typedEmail, setEmail] = useState<string | null>(null);
  const email = typedEmail ?? prefill;
  // V2-11 11-04 (AUTH §4.6): a user with a verified TOTP factor is asked for its code after the password (aal2).
  const [step, setStep] = useState<"password" | "totp">("password");
  const [code, setCode] = useState("");
  const replacedRef = useRef(false);
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hydrated = useHydrated();
  // 03-12c (C43): Turnstile on sign-in when a site key is configured; Supabase verifies the token.
  const siteKey = publicEnv.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const turnstile = useRef<TurnstileFieldHandle>(null);
  const partial = useSyncExternalStore(noSubscription, partialSignOut, notOnServer);

  // 06-09a (IND L-6): a session the server ended (proxy revocation, reset sign-out) reaches this page without
  // hardSignOut(): purge the device and send the other tabs away when no session cookie is left.
  useEffect(() => {
    void onLoginArrival();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setLoading(true);

    const captchaToken = siteKey ? ((await turnstile.current?.token()) ?? null) : null;
    const replacingSession = hasSessionCookie(document.cookie);
    const result = await signIn(createClient(), { email, password }, { required: Boolean(siteKey), token: captchaToken });
    // Turnstile tokens are single-use: every attempt that used one needs a new one.
    if (captchaToken) turnstile.current?.reset();
    if (!result.ok) {
      setError(result.message);
      // A missing security check keeps the typed password; a refused sign-in clears it.
      if (result.code !== "captcha_required") setPassword("");
      setLoading(false);
      return;
    }

    replacedRef.current = replacingSession;
    // V2-11 11-04: a verified TOTP factor means the password alone is not the whole sign-in: ask for the code (no call when
    // the user has none: the level is read from the session the sign-in returned).
    try {
      const { data: level } = await createClient().auth.mfa.getAuthenticatorAssuranceLevel();
      if (level?.nextLevel === "aal2" && level.currentLevel !== "aal2") {
        setStep("totp");
        setLoading(false);
        return;
      }
    } catch {
      // No level readable: continue; the sensitive actions still ask for the code (requireRecentAuth).
    }
    await finishSignIn();
  };

  const finishSignIn = async () => {
    // 06-09a: signing in over a live session replaced the previous user's cookies; their other tabs leave and the
    // device is purged before the new user's pages load.
    const arrival = afterSignIn(replacedRef.current);
    // V2-11 11-04 (D-10, AUTH §4.6): the sign-in event, and whether to show the owner TOTP prompt in the shell.
    let promptTotp = false;
    try {
      const recorded = await recordSignInAction();
      promptTotp = recorded.ok && recorded.promptTotp;
    } catch {
      // The event is evidence only; the sign-in stands.
    }
    await arrival.catch(() => undefined);
    try {
      if (promptTotp) window.sessionStorage.setItem(TOTP_PROMPT_FLAG, "1");
    } catch {
      // no storage: no prompt this time
    }
    // `/` lets the dashboard layout pick the role's page (membership checks); a safe `next` goes back where the
    // proxy sent the user from. CLQ-6: a full-document navigation, not `router.replace` + `refresh`: the client router
    // cache can still hold prefetched redirects to /login from while the session was gone, and a soft landing keeps
    // them, so a link such as Open consult did nothing until a reload. `replace` keeps /login out of the back stack,
    // as `router.replace` did.
    window.location.replace(afterSignInPath());
  };

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setLoading(true);
    try {
      const client = createClient();
      const { data: factors, error: listError } = await client.auth.mfa.listFactors();
      // V2-13c: a user may have several verified factors (platform admins have two, D-3); GoTrue lists them in no fixed order, so
      // the code is tried against each until one accepts it.
      const verified = factors?.totp?.filter((f) => f.status === "verified") ?? [];
      if (listError || verified.length === 0) throw new Error("no factor");
      let verifyError: unknown = null;
      for (const factor of verified) {
        ({ error: verifyError } = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: code.trim() }));
        if (!verifyError) break;
      }
      if (verifyError) {
        setError("That code didn't work. Check your authenticator app and try again.");
        setCode("");
        setLoading(false);
        return;
      }
    } catch {
      setError("We couldn't check the code. Try again.");
      setLoading(false);
      return;
    }
    await finishSignIn();
  };

  return (
    <main className="min-h-app w-full flex flex-col lg:flex-row bg-surface">
      <ClinicShowcasePanel />

      <div className="w-full lg:w-1/2 min-h-app flex items-center justify-center p-6 sm:p-12 xl:p-16 bg-surface">
        <div className="w-full max-w-md mx-auto space-y-7">
          <AuthMobileBrand />

          <div>
            <div className="w-11 h-11 rounded-2xl bg-accent-tint border border-accent-border text-accent flex items-center justify-center mb-4 shadow-2xs">
              <LogIn className="w-5 h-5" aria-hidden="true" />
            </div>
            <h1 className="font-display text-title-1 sm:text-display text-fg">Sign in to {PRODUCT_NAME}</h1>
            <p className="text-sm text-fg-muted mt-1.5">Use your clinic email and password.</p>
          </div>

          <FormMessage id="login-signout" tone="error" message={partial ? PARTIAL_SIGN_OUT_NOTICE : null} />
          <FormMessage id="login-error" tone="error" message={error} />

          {step === "totp" ? (
            <form onSubmit={handleCode} className="space-y-4" noValidate aria-describedby="login-error" data-login-totp="">
              <Field label="Authenticator code" htmlFor="login-code" hint="Open your authenticator app and enter the 6-digit code for ClinicOS." required>
                <Input
                  id="login-code"
                  name="code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  invalid={Boolean(error)}
                  className="h-11"
                />
              </Field>
              <Button type="submit" variant="primary" loading={loading} disabled={code.length !== 6} className="w-full h-11 text-sm font-semibold">
                Verify
              </Button>
            </form>
          ) : (
          <form method="post" onSubmit={handleSubmit} className="space-y-4" noValidate aria-describedby="login-error">
            <Field label="Email" htmlFor="email" required>
              <Input
                id="email"
                name="email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@clinic.com"
                required
                ref={prefill ? undefined : focusOnMount}
                invalid={Boolean(error)}
                className="h-11"
              />
            </Field>

            <Field label="Password" htmlFor="password" required>
              <PasswordInput
                id="password"
                name="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                invalid={Boolean(error)}
              />
            </Field>

            <div className="flex justify-end">
              <Link
                href="/forgot-password"
                className="text-sm font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                Forgot password?
              </Link>
            </div>

            <TurnstileField ref={turnstile} siteKey={siteKey} id="login-turnstile" action="sign-in" />

            <Button type="submit" variant="primary" loading={loading} disabled={!hydrated} className="w-full h-11 text-sm font-semibold">
              Sign in
            </Button>
          </form>
          )}

          <p className="pt-4 border-t border-border-subtle text-center text-sm text-fg-muted">
            Staff join by invitation from their clinic.{" "}
            <Link
              href="/signup"
              data-testid="login-signup-link"
              className="font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {en.auth.signup.new_clinic}
            </Link>
          </p>
          {/* CLQ-24: the public legal pages. */}
          <LegalLinks />
        </div>
      </div>
    </main>
  );
}

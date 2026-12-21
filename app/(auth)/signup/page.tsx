"use client";

import { focusOnMount } from "@/lib/ui/focus-on-mount";
import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createAuthPageClient } from "@/lib/supabase/client";
import { SIGNUP_SIGN_IN_PATH, finishSignup, resendSignupCode, submitSignup, verifySignupCode } from "@/features/auth/signup-flows";
import { completeSignupAction, endOtherSessionsAfterSignupAction, signupVerifyGateAction } from "@/features/auth/actions";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { PASSWORDS_DO_NOT_MATCH_MESSAGE, RECOVERY_CODE_LENGTH } from "@/features/auth/schemas";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { fill } from "@/components/onboarding/steps";
import { TurnstileField, type TurnstileFieldHandle } from "@/components/auth/turnstile-field";
import { FormMessage, PasswordInput } from "@/components/auth/auth-form-parts";
import { Button, buttonClassName } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { useHydrated } from "@/lib/hooks/use-hydrated";
import { publicEnv } from "@/lib/env";
import { en } from "@/messages/en";
import { LegalLinks } from "@/components/legal/legal-links";

const RESEND_COOLDOWN_SECONDS = 60;
const NOTICE_LINK = "font-semibold text-accent underline underline-offset-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/**
 * `/signup` (V2-13b 13B-02; AUTH-07, AUTH_REDESIGN §3.1): owner signup. Step 1 (name, email, password, Terms, the separate DPDP
 * notice, Turnstile) answers with the same "check your email" step whatever the address's state; step 2 takes the 8-digit code,
 * then the server sets the password again and signs out other sessions (pre-account hijack guard), and the owner goes on to
 * create the clinic. Staff never sign up here (invitations only).
 *
 * CLQ-22 (PO 2026-12-19, D1-D4): the page sits in the CLQ-13 onboarding shell, so signup and the four setup steps read as one flow.
 * From 720 px the rail lists the four steps to come (none current), a short "Good to know" note and who signs up here; phones show
 * the top bar and one line, then the form. Both steps (details and the emailed code) use the same frame; the form is unchanged.
 */
export default function SignupPage() {
  const router = useRouter();
  const client = useRef<ReturnType<typeof createAuthPageClient> | null>(null);
  const supabase = () => (client.current ??= createAuthPageClient());
  const t = en.auth.signup;

  const [step, setStep] = useState<"details" | "code">("details");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  // 13B-08a (iso #10): the code was accepted but the server step failed (e.g. a breached password): retry only the server step.
  const [codeAccepted, setCodeAccepted] = useState(false);
  const hydrated = useHydrated();
  const siteKey = publicEnv.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const detailsTurnstile = useRef<TurnstileFieldHandle>(null);
  const resendTurnstile = useRef<TurnstileFieldHandle>(null);
  const signInTurnstile = useRef<TurnstileFieldHandle>(null);
  // CLQ-14: the account is complete but the password sign-in failed: the owner signs in to continue.
  const [signInNeeded, setSignInNeeded] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => setCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const handleDetails = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setNotice(null);
    if (password !== confirmPassword) {
      setError(PASSWORDS_DO_NOT_MATCH_MESSAGE);
      return;
    }
    if (!acceptTerms) {
      setError(t.terms_required);
      return;
    }
    setLoading(true);
    const captchaToken = siteKey ? ((await detailsTurnstile.current?.token()) ?? null) : null;
    const result = await submitSignup(
      supabase(),
      { fullName, email, password, acceptTerms: true },
      { required: Boolean(siteKey), token: captchaToken },
    );
    if (captchaToken) detailsTurnstile.current?.reset();
    setLoading(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setNotice(t.code_sent);
    setCooldown(RESEND_COOLDOWN_SECONDS);
    setStep("code");
  };

  const handleResend = async () => {
    if (loading || cooldown > 0) return;
    setError(null);
    setLoading(true);
    const captchaToken = siteKey ? ((await resendTurnstile.current?.token()) ?? null) : null;
    const result = await resendSignupCode(supabase(), email, { required: Boolean(siteKey), token: captchaToken });
    if (captchaToken) resendTurnstile.current?.reset();
    setLoading(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setNotice(t.code_sent);
    setCooldown(RESEND_COOLDOWN_SECONDS);
  };

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError(null);
    setLoading(true);
    if (!codeAccepted) {
      const verified = await verifySignupCode(supabase(), { email, code }, { gate: signupVerifyGateAction });
      if (!verified.ok) {
        setLoading(false);
        setError(verified.message);
        return;
      }
      setCodeAccepted(true);
    }
    // CLQ-14 (AUTH §3.1): complete the account, then sign in with the password just set (fresh CAPTCHA token), so onboarding runs
    // on a password session; the emailed-code session ends 10 minutes after the code.
    const finished = await finishSignup(
      supabase(),
      { email, password },
      {
        complete: () => completeSignupAction({ password }),
        captchaToken: async () => (await signInTurnstile.current?.token()) ?? null,
        captchaRequired: Boolean(siteKey),
        endOtherSessions: () => endOtherSessionsAfterSignupAction(),
        // The sanctioned exit (signout-guard): server sign-out of this session, device purge, no navigation.
        endThisSession: () => hardSignOut("recovery"),
      },
    );
    if (siteKey) signInTurnstile.current?.reset();
    if (finished.kind === "incomplete") {
      const done = finished.failure;
      setLoading(false);
      if (done.code === "reauth_required" || done.code === "session_not_found") {
        // The emailed-code session is gone: start again from the details step (a new code).
        setCodeAccepted(false);
        setStep("details");
      }
      setError(done.message);
      return;
    }
    if (finished.kind === "sign_in_needed") {
      setLoading(false);
      setNotice(null);
      setSignInNeeded(finished.message);
      return;
    }
    router.replace(finished.next);
  };

  return (
    <OnboardingShell
      step="preview"
      showSignOut={false}
      testId="signup-page"
      title={step === "details" ? t.title : t.code_title}
      lead={step === "details" ? t.intro : email.trim()}
      phoneNote={
        <>
          <span className="font-semibold text-fg">{t.rail_next_lead}</span> {t.rail_next}
        </>
      }
      stepPreviewLabel={t.rail_steps_label}
      aside={{ title: t.rail_aside_title, items: t.rail_aside.map((item) => fill(item, { digits: RECOVERY_CODE_LENGTH })) }}
      railFoot={t.rail_foot}
    >
      {/* The form sits 24 px (32 px from 720) under the lead, as in the mock: the two live regions stay in the DOM but take no
          space while empty. */}
      <div className="mt-6 min-[45rem]:mt-8">
        <div className="[&>div:not(:empty)]:mb-4">
          <FormMessage id="signup-error" tone="error" message={error} />
          <FormMessage id="signup-notice" tone="info" message={notice} />
        </div>

        {step === "details" && (
          <form method="post" onSubmit={handleDetails} className="space-y-4" noValidate aria-describedby="signup-error">
            <Field label="Full name" htmlFor="full-name" required>
              <Input
                id="full-name"
                name="name"
                autoComplete="name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                required
                ref={focusOnMount}
                className="h-11"
              />
            </Field>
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
                className="h-11"
              />
            </Field>
            <Field label="Password" htmlFor="password" required help="At least 10 characters.">
              <PasswordInput
                id="password"
                name="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <Field label="Confirm password" htmlFor="confirm-password" required>
              <PasswordInput
                id="confirm-password"
                name="confirm-password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </Field>

            {/* CLQ-24: the notice and the Terms link the public legal pages in a new tab, so the typed form is kept. */}
            <p className="text-xs text-fg-muted leading-relaxed" data-testid="signup-privacy-notice">
              {t.privacy_notice} {t.privacy_more_before}{" "}
              <Link href="/legal/privacy" target="_blank" rel="noopener" className={NOTICE_LINK} data-testid="signup-privacy-link">
                {t.privacy_more_link}
                <span className="sr-only"> {t.new_tab}</span>
              </Link>{" "}
              {t.privacy_more_after}
            </p>
            <label className="flex items-start gap-3 text-sm text-fg-secondary min-h-11">
              <input
                type="checkbox"
                name="accept-terms"
                checked={acceptTerms}
                onChange={(e) => setAcceptTerms(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
              />
              <span>
                {t.terms_before}{" "}
                <Link href="/legal/terms" target="_blank" rel="noopener" className={NOTICE_LINK} data-testid="signup-terms-link">
                  {t.terms_link}
                  <span className="sr-only"> {t.new_tab}</span>
                </Link>
                .
              </span>
            </label>

            <TurnstileField ref={detailsTurnstile} siteKey={siteKey} id="signup-turnstile" action="sign-up" />

            <Button type="submit" variant="primary" loading={loading} disabled={!hydrated} className="w-full h-11 text-sm font-semibold">
              Create account
            </Button>
          </form>
        )}

        {signInNeeded ? (
          <div className="space-y-4" data-testid="signup-sign-in-needed">
            <FormMessage id="signup-sign-in-needed-message" tone="info" message={signInNeeded} />
            <Link
              href={SIGNUP_SIGN_IN_PATH}
              ref={focusOnMount}
              className={buttonClassName({ variant: "primary", className: "w-full h-11 text-sm font-semibold" })}
            >
              {t.sign_in_continue}
            </Link>
          </div>
        ) : null}

        {step === "code" && !signInNeeded && (
          <form method="post" onSubmit={handleCode} className="space-y-4" noValidate aria-describedby="signup-error signup-notice">
            <Field label={`${RECOVERY_CODE_LENGTH}-digit code`} htmlFor="code" required>
              <Input
                id="code"
                name="code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern={`[0-9]{${RECOVERY_CODE_LENGTH}}`}
                maxLength={RECOVERY_CODE_LENGTH}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, RECOVERY_CODE_LENGTH))}
                required
                ref={focusOnMount}
                className="h-11 text-center text-lg tabular-nums tracking-[0.3em]"
              />
            </Field>
            {codeAccepted ? (
              <Field label="Choose another password" htmlFor="retry-password" required help="At least 10 characters.">
                <PasswordInput id="retry-password" name="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              </Field>
            ) : null}
            <Button type="submit" variant="primary" loading={loading} disabled={!hydrated} className="w-full h-11 text-sm font-semibold">
              Verify and continue
            </Button>
            <TurnstileField ref={resendTurnstile} siteKey={siteKey} id="signup-resend-turnstile" action="sign-up-resend" appearance="interaction-only" />
            {/* CLQ-14: the password sign-in after the code (its own single-use token). */}
            <TurnstileField ref={signInTurnstile} siteKey={siteKey} id="signup-sign-in-turnstile" action="sign-up-sign-in" appearance="interaction-only" />
            <div className="flex items-center justify-between gap-3 text-sm">
              <button
                type="button"
                onClick={() => {
                  setStep("details");
                  setError(null);
                  setNotice(null);
                  setCode("");
                }}
                className="min-h-11 font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                Change email
              </button>
              <button
                type="button"
                onClick={handleResend}
                disabled={cooldown > 0 || loading}
                className="min-h-11 font-semibold text-accent hover:underline disabled:text-fg-muted disabled:no-underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                {cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
              </button>
            </div>
          </form>
        )}

        <p className="mt-6 pt-4 border-t border-border-subtle text-center text-sm text-fg-muted">
          {t.have_account}{" "}
          <Link
            href="/login"
            className="font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Sign in
          </Link>
        </p>
        {/* CLQ-24: the public legal pages. */}
        <LegalLinks />
      </div>
    </OnboardingShell>
  );
}

"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  refreshCheckoutAction,
  saveBillingProfileAction,
  startTrialCheckoutAction,
  verifyCheckoutAction,
} from "@/features/subscriptions/commands";
import { Button, buttonClassName } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { NativeSelect } from "@/components/ui/native-select";
import { FormMessage } from "@/components/auth/auth-form-parts";
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";
import { CheckoutModal, type CheckoutResult } from "@/components/subscription/checkout-modal";
import { focusOnMount } from "@/lib/ui/focus-on-mount";
import { CodeField } from "./code-field";

/**
 * V2-13b 13B-02: the onboarding billing steps (SUB §5.1 steps 3-4, §5.4). Step 1: billing profile. Step 2: "Start free trial" (or
 * "Set up AutoPay" for a repeat owner) opens the checkout modal (D-19: Razorpay Standard Checkout in-page, or the Fake's same-shaped
 * modal). The modal's result only triggers the server check; a close without a result polls the server every 3 s for 2 minutes
 * ("Confirming your AutoPay…"). The start step is never shown while a created checkout exists (SUB §5.4).
 */

type Profile = {
  legalName: string;
  gstin: string | null;
  stateCode: string;
  address: string | null;
  billingEmail: string | null;
  whatsappBillingOptIn: boolean;
  plansBranches: boolean;
  version: number;
} | null;

const POLL_MS = 3_000;
const POLL_FOR_MS = 120_000;
/** CLQ-14: how long the success status shows before the move to Today. */
const SUCCESS_REDIRECT_MS = 3_000;
/** CLQ-14: a check that found no session (the payment is still applied by the webhook): sign in, then Today. */
const SIGN_IN_PATH = `/login?next=${encodeURIComponent("/today")}`;
/** `resolveServiceContext`'s fixed answer when the request carried no session. */
const UNAUTHENTICATED = "Unauthenticated";

// A hard navigation (V2-06 D-8): the clinic's pages load with the new access level and a fresh client state.
// eslint-disable-next-line @next/next/no-location-assign-relative-destination
const goHome = () => window.location.assign("/today");
// eslint-disable-next-line @next/next/no-location-assign-relative-destination
const goSignIn = () => window.location.assign(SIGN_IN_PATH);

function istDate(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

export function OnboardingBilling(props: {
  isOwner: boolean;
  provider: "razorpay" | "fake";
  states: ReadonlyArray<{ code: string; name: string }>;
  profile: Profile;
  chargePaise: number | null;
  trialEligible: boolean;
  firstChargeIso: string;
  checkoutPending: boolean;
  signupOpen: boolean;
}) {
  const t = en.subscription.checkout;
  const [profile, setProfile] = useState<Profile>(props.profile);
  const [editing, setEditing] = useState(props.profile === null);
  const [phase, setPhase] = useState<"start" | "confirming" | "closed" | "success" | "sign_in">(
    props.checkoutPending ? "confirming" : !props.signupOpen ? "closed" : "start",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkout, setCheckout] = useState<{ subscriptionId: string; keyId: string | null } | null>(null);
  // 13B-06: a code the server accepted in the preview; sent with Start (and reserved there, under the coupon locks).
  const [code, setCode] = useState<string | null>(null);
  const pollUntil = useRef<number>(0);

  // CLQ-14: the AutoPay is confirmed (verify or the confirming poll): say so, then Today. The session is gone: say the payment was
  // received and send the owner to sign in (never a silent bounce to /login).
  const settle = useCallback((result: Awaited<ReturnType<typeof verifyCheckoutAction>>): boolean => {
    if (result.ok && result.status !== "incomplete") {
      setPhase("success");
      return true;
    }
    if (!result.ok && result.message === UNAUTHENTICATED) {
      setPhase("sign_in");
      return true;
    }
    return false;
  }, []);

  const poll = useCallback(async () => {
    settle(await refreshCheckoutAction());
  }, [settle]);

  useEffect(() => {
    if (phase !== "success" && phase !== "sign_in") return;
    const timer = setTimeout(phase === "success" ? goHome : goSignIn, SUCCESS_REDIRECT_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  useEffect(() => {
    if (phase !== "confirming") return;
    if (pollUntil.current === 0) pollUntil.current = Date.now() + POLL_FOR_MS;
    const timer = setInterval(() => {
      if (Date.now() > pollUntil.current) {
        clearInterval(timer);
        return;
      }
      void poll();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [phase, poll]);

  const charge = props.chargePaise !== null ? formatINR(props.chargePaise) : "";

  const onStart = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await startTrialCheckoutAction(code ? { code } : undefined);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    if (result.state === "started") return goHome();
    if (result.state === "signup_closed") return setPhase("closed");
    if (result.state === "profile_required") return setEditing(true);
    if (result.state !== "checkout") {
      pollUntil.current = Date.now() + POLL_FOR_MS;
      return setPhase("confirming");
    }
    setCheckout({ subscriptionId: result.subscriptionId, keyId: result.keyId });
  };

  const onCheckoutDone = async (outcome: CheckoutResult) => {
    setCheckout(null);
    pollUntil.current = Date.now() + POLL_FOR_MS;
    setPhase("confirming");
    if (outcome.kind === "paid") {
      const verified = await verifyCheckoutAction(outcome.result);
      if (settle(verified)) return;
      if (!verified.ok) setError(verified.message);
    }
  };

  return (
    <div className="space-y-6" data-testid="onboarding-billing-steps">
      <FormMessage id="onboarding-billing-error" tone="error" message={error} />
      {editing || !profile ? (
        <ProfileForm
          states={props.states}
          profile={profile}
          onSaved={(saved) => {
            setProfile(saved);
            setEditing(false);
          }}
        />
      ) : (
        <section aria-labelledby="billing-profile-heading" className="rounded-xl border border-border p-4">
          <div className="flex items-center justify-between gap-3">
            <h2 id="billing-profile-heading" className="text-base font-semibold text-fg">
              {t.profile_title}
            </h2>
            <Button variant="ghost" onClick={() => setEditing(true)} data-testid="billing-profile-edit">
              Edit
            </Button>
          </div>
          <p className="mt-1 text-fg" data-testid="billing-profile-summary">
            {profile.legalName}
            {profile.gstin ? ` · GSTIN ${profile.gstin}` : ""}
          </p>
        </section>
      )}

      {phase === "success" ? (
        <section aria-labelledby="checkout-success-heading" className="rounded-xl border border-border bg-surface p-4 space-y-3" data-testid="checkout-success">
          <div role="status" className="space-y-1">
            <h2 id="checkout-success-heading" className="text-base font-semibold text-fg">
              {t.success_title}
            </h2>
            <p id="checkout-success-body" className="text-fg">
              {props.trialEligible
                ? t.success_trial_body.replace("{date}", istDate(props.firstChargeIso)).replace("{charge}", charge)
                : t.success_plan_body.replace("{charge}", charge)}
            </p>
            <p className="text-fg-muted">{t.success_redirecting}</p>
          </div>
          <Button variant="primary" ref={focusOnMount} onClick={goHome} aria-describedby="checkout-success-body" className="w-full h-11" data-testid="checkout-success-go-today">
            {t.success_go_today}
          </Button>
        </section>
      ) : phase === "sign_in" ? (
        <section className="rounded-xl border border-border bg-surface p-4 space-y-3" data-testid="checkout-sign-in">
          <p id="checkout-sign-in-body" role="status" className="text-fg">
            {t.success_sign_in}
          </p>
          <a href={SIGN_IN_PATH} ref={focusOnMount} aria-describedby="checkout-sign-in-body" className={buttonClassName({ variant: "primary", className: "w-full h-11" })}>
            {en.auth.signup.sign_in_continue}
          </a>
        </section>
      ) : null}

      {profile && !editing && phase !== "success" && phase !== "sign_in" ? (
        <section aria-labelledby="trial-heading" className="space-y-3" data-testid="trial-step" data-phase={phase}>
          <h2 id="trial-heading" className="text-base font-semibold text-fg">
            {phase === "closed" ? t.signup_closed_title : phase === "confirming" ? t.confirming : t.trial_title}
          </h2>
          {phase === "closed" ? (
            <>
              <p data-testid="signup-closed">{t.signup_closed_body}</p>
              {/* D-10: a UAT tester's code opens the checkout while sign-ups are closed (the server decides). */}
              {props.isOwner ? <CodeField onChange={setCode} disabled={busy} /> : null}
              {props.isOwner && code ? (
                <Button variant="primary" loading={busy} onClick={onStart} className="w-full h-11" data-testid="start-trial">
                  {t.start_trial}
                </Button>
              ) : null}
            </>
          ) : phase === "confirming" ? (
            <>
              <p role="status" data-testid="checkout-confirming">
                {t.confirming_body}
              </p>
              {props.isOwner ? (
                <Button variant="secondary" loading={busy} onClick={onStart} className="w-full h-11" data-testid="checkout-try-again">
                  {t.try_again}
                </Button>
              ) : null}
            </>
          ) : !props.isOwner ? (
            <p>{t.owner_only}</p>
          ) : (
            <>
              <p data-testid="trial-copy">
                {props.trialEligible
                  ? t.trial_body.replace("{date}", istDate(props.firstChargeIso)).replace("{charge}", charge)
                  : t.no_trial_body.replace("{charge}", charge)}
              </p>
              <CodeField onChange={setCode} disabled={busy} />
              <Button variant="primary" loading={busy} onClick={onStart} className="w-full h-11" data-testid="start-trial">
                {props.trialEligible ? t.start_trial : t.start_plan}
              </Button>
            </>
          )}
        </section>
      ) : null}

      {checkout ? (
        <CheckoutModal
          provider={props.provider}
          keyId={checkout.keyId}
          subscriptionId={checkout.subscriptionId}
          onDone={onCheckoutDone}
        />
      ) : null}
    </div>
  );
}

function ProfileForm(props: {
  states: ReadonlyArray<{ code: string; name: string }>;
  profile: Profile;
  onSaved: (p: NonNullable<Profile>) => void;
}) {
  const t = en.subscription.checkout;
  const p = props.profile;
  const [legalName, setLegalName] = useState(p?.legalName ?? "");
  const [stateCode, setStateCode] = useState(p?.stateCode ?? "");
  const [gstin, setGstin] = useState(p?.gstin ?? "");
  const [address, setAddress] = useState(p?.address ?? "");
  const [billingEmail, setBillingEmail] = useState(p?.billingEmail ?? "");
  const [plansBranches, setPlansBranches] = useState(p?.plansBranches ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const input = {
      legalName,
      stateCode,
      gstin: gstin || null,
      address: address || null,
      billingEmail: billingEmail || null,
      whatsappBillingOptIn: false,
      plansBranches,
      expectedVersion: p?.version ?? null,
    };
    const result = await saveBillingProfileAction(input);
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    props.onSaved({
      legalName: legalName.trim(),
      stateCode,
      gstin: gstin ? gstin.trim().toUpperCase() : null,
      address: address.trim() || null,
      billingEmail: billingEmail.trim().toLowerCase() || null,
      whatsappBillingOptIn: false,
      plansBranches,
      version: result.version,
    });
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate aria-describedby="billing-profile-error" data-testid="billing-profile-form">
      <div>
        <h2 className="text-base font-semibold text-fg">{t.profile_title}</h2>
        <p className="text-fg-muted">{t.profile_intro}</p>
      </div>
      <FormMessage id="billing-profile-error" tone="error" message={error} />
      <Field label="Legal name" htmlFor="bp-legal-name" required>
        <Input id="bp-legal-name" value={legalName} onChange={(e) => setLegalName(e.target.value)} autoComplete="organization" required />
      </Field>
      <Field label="State (place of supply)" htmlFor="bp-state" required>
        <NativeSelect id="bp-state" value={stateCode} onChange={(e) => setStateCode(e.target.value)} required>
          <option value="">Choose a state</option>
          {props.states.map((s) => (
            <option key={s.code} value={s.code}>
              {s.name}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="GSTIN (optional)" htmlFor="bp-gstin" help="15 characters, if your clinic is registered for GST.">
        <Input
          id="bp-gstin"
          value={gstin}
          onChange={(e) => setGstin(e.target.value.toUpperCase().slice(0, 15))}
          autoCapitalize="characters"
          spellCheck={false}
        />
      </Field>
      <Field label="Billing address (optional)" htmlFor="bp-address">
        <Input id="bp-address" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="street-address" />
      </Field>
      <Field label="Billing email (optional)" htmlFor="bp-email" help="Invoices and billing notices go here; otherwise to the owner.">
        <Input id="bp-email" type="email" inputMode="email" value={billingEmail} onChange={(e) => setBillingEmail(e.target.value)} />
      </Field>
      <label className="flex items-start gap-3 min-h-11 text-fg-secondary">
        <input
          type="checkbox"
          checked={plansBranches}
          onChange={(e) => setPlansBranches(e.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
          data-testid="bp-branches"
        />
        <span>{t.branches_question}</span>
      </label>
      <Button type="submit" variant="primary" loading={busy} className="w-full h-11" data-testid="billing-profile-save">
        Save and continue
      </Button>
    </form>
  );
}

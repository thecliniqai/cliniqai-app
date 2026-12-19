"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Lock } from "lucide-react";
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
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { PlanSummary } from "@/components/onboarding/plan-summary";
import { TrialTimeline } from "@/components/onboarding/trial-timeline";
import { TrustNotes } from "@/components/onboarding/trust-notes";
import { billingStep, fill, istDate, type BillingPhase } from "@/components/onboarding/steps";
import { formatINR } from "@/lib/money/format";
import { useStepFocus } from "@/lib/ui/use-step-focus";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { CheckoutModal, type CheckoutResult } from "@/components/subscription/checkout-modal";
import { focusOnMount } from "@/lib/ui/focus-on-mount";
import { CodeField } from "./code-field";

/**
 * V2-13b 13B-02: the onboarding billing steps (SUB §5.1 steps 3-4, §5.4). Billing profile, then "Start free trial" (or "Set up
 * AutoPay" for a repeat owner) opens the checkout modal (D-19: Razorpay Standard Checkout in-page, or the Fake's same-shaped
 * modal). The modal's result only triggers the server check; a close without a result polls the server every 3 s for 2 minutes
 * ("Confirming your AutoPay…"). The start step is never shown while a created checkout exists (SUB §5.4).
 * CLQ-13: steps 2 (billing details), 3 (plan and AutoPay) and 4 (ready) of the onboarding shell, derived by `billingStep()`. On a
 * step change focus moves to the h1 and the document title follows (`useStepFocus`); the content enters with E1 (motion-safe).
 * The state machine, the actions, the polling and CLQ-14's success and session-gone phases are unchanged.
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
/** CLQ-14: a check that found no session (the payment is still applied by the webhook): sign in, then Today. */
const SIGN_IN_PATH = `/login?next=${encodeURIComponent("/today")}`;
/** CLQ-14: the statuses that mean the AutoPay is set up ("You're all set"). */
const SET_UP_STATUSES: ReadonlySet<string> = new Set(["trialing", "active"]);

// A hard navigation (V2-06 D-8): the clinic's pages load with the new access level and a fresh client state.
// eslint-disable-next-line @next/next/no-location-assign-relative-destination
const goHome = () => window.location.assign("/today");

export function OnboardingBilling(props: {
  isOwner: boolean;
  provider: "razorpay" | "fake";
  states: ReadonlyArray<{ code: string; name: string }>;
  profile: Profile;
  basePaise: number | null;
  chargePaise: number | null;
  trialDays: number;
  trialEligible: boolean;
  todayIso: string;
  firstChargeIso: string;
  checkoutPending: boolean;
  signupOpen: boolean;
  tenantName: string | null;
  signedInAs: string | null;
}) {
  const t = en.subscription.checkout;
  const o = en.onboarding;
  const [profile, setProfile] = useState<Profile>(props.profile);
  const [editing, setEditing] = useState(props.profile === null);
  const [phase, setPhase] = useState<BillingPhase>(props.checkoutPending ? "confirming" : !props.signupOpen ? "closed" : "start");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkout, setCheckout] = useState<{ subscriptionId: string; keyId: string | null } | null>(null);
  // 13B-06: a code the server accepted in the preview; sent with Start (and reserved there, under the coupon locks).
  const [code, setCode] = useState<string | null>(null);
  const pollUntil = useRef<number>(0);

  // CLQ-14: the AutoPay is confirmed (verify or the confirming poll): say so; the owner moves on with "Go to Today" (no timed
  // redirect, WCAG 2.2.1). The session is gone: ask the owner to sign in (never a silent bounce to /login, never a claim about
  // the payment). Any other status the clinic left `incomplete` for (e.g. past_due): Today, where the access check routes it, as
  // the page itself does on load.
  const settle = useCallback((result: Awaited<ReturnType<typeof verifyCheckoutAction>>): boolean => {
    if (result.ok && SET_UP_STATUSES.has(result.status)) {
      setPhase("success");
      return true;
    }
    if (result.ok && result.status !== "incomplete") {
      goHome();
      return true;
    }
    if (!result.ok && result.code === "unauthenticated") {
      setPhase("sign_in");
      return true;
    }
    return false;
  }, []);

  const poll = useCallback(async () => {
    settle(await refreshCheckoutAction());
  }, [settle]);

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
  const firstDate = istDate(props.firstChargeIso);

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

  const step = billingStep({ hasProfile: profile !== null, editing, phase });
  const stateName = (stateCode: string) => props.states.find((s) => s.code === stateCode)?.name ?? stateCode;

  const profileForm = (
    <ProfileForm
      states={props.states}
      profile={profile}
      onSaved={(saved) => {
        setProfile(saved);
        setEditing(false);
      }}
    />
  );
  const billedTo = profile ? (
    <div className="flex items-center justify-between gap-3 border-y border-border py-1">
      <p className="min-w-0 text-body-sm text-fg-secondary">
        {o.plan.billed_to}
        <span className="block font-semibold text-fg wrap-anywhere" data-testid="billing-profile-summary">
          {profile.legalName} · {stateName(profile.stateCode)}
          {profile.gstin ? ` · GSTIN ${profile.gstin}` : ""}
        </span>
      </p>
      <button
        type="button"
        onClick={() => setEditing(true)}
        className="inline-flex min-h-control min-w-control shrink-0 items-center justify-center rounded-sm px-1 font-semibold text-accent hover:underline focus-visible:focus-ring"
        aria-label={`${o.plan.edit} ${o.billing.title.toLowerCase()}`}
        data-testid="billing-profile-edit"
      >
        {o.plan.edit}
      </button>
    </div>
  ) : null;
  const errorMessage = <FormMessage id="onboarding-billing-error" tone="error" message={error} />;
  const modal = checkout ? (
    <CheckoutModal provider={props.provider} keyId={checkout.keyId} subscriptionId={checkout.subscriptionId} onDone={onCheckoutDone} />
  ) : null;

  // Step title per view (the one h1; also the document title after a client step change).
  const title = !props.isOwner
    ? o.member.title
    : step === 2
      ? o.billing.title
      : step === 4
        ? props.tenantName
          ? fill(o.ready.title, { clinic: props.tenantName })
          : o.ready.title_fallback
        : phase === "sign_in"
          ? o.plan.sign_in_title
          : phase === "closed"
            ? t.signup_closed_title
            : phase === "confirming"
              ? t.confirming
              : props.trialEligible
                ? fill(o.plan.title_trial, { days: props.trialDays })
                : o.plan.title_no_trial;
  const { headingRef, moved } = useStepFocus(props.isOwner ? step : "member", title, { focusHeading: step !== 4 });

  // An admin of a clinic in setup (plan §2.3): no numbered steps; may keep the billing details current; only the owner pays.
  if (!props.isOwner) {
    return (
      <>
        <OnboardingShell
          step={null}
          testId="onboarding-billing"
          title={title}
          headingRef={headingRef}
          lead={props.tenantName ? fill(o.member.body, { clinic: props.tenantName }) : o.member.body_no_name}
          signedInAs={props.signedInAs}
        >
          <div className="mt-6 grid gap-4 min-[45rem]:mt-8" data-testid="onboarding-billing-steps">
            {editing || !profile ? profileForm : billedTo}
            {profile && !editing ? (
              <section aria-label={t.trial_title} className="grid gap-3" data-testid="trial-step" data-phase={phase}>
                {errorMessage}
                {phase === "closed" ? (
                  <p data-testid="signup-closed">{t.signup_closed_body}</p>
                ) : phase === "confirming" ? (
                  <p role="status" data-testid="checkout-confirming">
                    {t.confirming_body}
                  </p>
                ) : (
                  <p className="text-body text-fg-secondary">{t.owner_only}</p>
                )}
              </section>
            ) : null}
          </div>
        </OnboardingShell>
        {modal}
      </>
    );
  }

  const aside =
    step === 2
      ? { title: o.billing.aside_title, items: o.billing.aside }
      : step === 4
        ? { title: o.ready.aside_title, items: o.ready.aside }
        : {
            title: o.plan.aside_title,
            items: props.trialEligible ? o.plan.aside_trial.map((line) => fill(line, { date: firstDate })) : o.plan.aside_no_trial,
          };

  let lead: React.ReactNode = null;
  let leadTestId: string | undefined;
  if (step === 2) lead = o.billing.lead;
  else if (step === 3 && phase === "start") {
    leadTestId = "trial-copy";
    if (props.trialEligible) {
      const [before, after] = o.plan.lead_trial.split("{date}");
      lead = (
        <>
          {before}
          <strong className="font-semibold text-fg tabular-nums">{firstDate}</strong>
          {after}
        </>
      );
    } else lead = t.no_trial_body.replace("{charge}", charge);
  } else if (step === 3 && phase === "closed") {
    lead = t.signup_closed_body;
    leadTestId = "signup-closed";
  }

  const tick =
    step === 4 ? (
      <div className="mb-4 grid size-11 place-items-center rounded-pill bg-success-bg text-success-fg" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 12.5l4.5 4.5L19 7.5" className={cn(moved && "motion-safe:tick-draw")} />
        </svg>
      </div>
    ) : null;

  return (
    <>
      <OnboardingShell
        step={step === 4 ? "complete" : step}
        testId="onboarding-billing"
        title={title}
        headingRef={headingRef}
        lead={lead}
        leadTestId={leadTestId}
        eyebrow={tick}
        aside={aside}
        signedInAs={props.signedInAs}
        enter={moved}
        contentKey={step}
      >
        <div className="mt-6 grid gap-4 min-[45rem]:mt-8" data-testid="onboarding-billing-steps">
          {step === 2 ? profileForm : null}

          {step === 4 ? (
            <div className="grid gap-4" data-testid="checkout-success">
              <p id="checkout-success-body" role="status" className="text-body-lg text-fg-secondary">
                {props.trialEligible
                  ? t.success_trial_body.replace("{date}", firstDate).replace("{charge}", charge)
                  : t.success_plan_body.replace("{charge}", charge)}
              </p>
              <dl className="border-t border-border text-body">
                {props.basePaise !== null ? (
                  <Fact label={o.ready.plan} value={fill(o.ready.plan_value, { price: formatINR(props.basePaise) })} />
                ) : null}
                {props.trialEligible ? (
                  <>
                    <Fact label={o.ready.trial_until} value={fill(o.ready.trial_until_value, { date: firstDate })} />
                    {charge ? <Fact label={o.ready.first_payment} value={fill(o.ready.first_payment_value, { charge, date: firstDate })} /> : null}
                    <Fact label={o.ready.verification} value={o.ready.verification_value} />
                  </>
                ) : null}
              </dl>
              <Button
                variant="primary"
                ref={focusOnMount}
                onClick={goHome}
                aria-describedby="checkout-success-body"
                className="w-full min-h-control"
                data-testid="checkout-success-go-today"
              >
                {t.success_go_today}
                <ArrowRight aria-hidden="true" className="size-4" />
              </Button>
              <p className="text-body-sm text-fg-muted">{o.ready.foot}</p>
            </div>
          ) : null}

          {step === 3 && phase === "sign_in" ? (
            <div className="grid gap-4" data-testid="checkout-sign-in">
              <p id="checkout-sign-in-body" role="status" className="text-body-lg text-fg-secondary">
                {t.success_sign_in}
              </p>
              <a
                href={SIGN_IN_PATH}
                ref={focusOnMount}
                aria-describedby="checkout-sign-in-body"
                className={buttonClassName({ variant: "primary", className: "w-full min-h-control" })}
              >
                {en.auth.signup.sign_in_continue}
              </a>
            </div>
          ) : null}

          {step === 3 && phase !== "sign_in" ? (
            <section aria-labelledby="onboarding-step-title" className="grid gap-4" data-testid="trial-step" data-phase={phase}>
              {phase === "start" ? (
                <>
                  <PlanSummary
                    basePaise={props.basePaise}
                    chargePaise={props.chargePaise}
                    trialEligible={props.trialEligible}
                    firstChargeIso={props.firstChargeIso}
                  />
                  {props.trialEligible && charge ? (
                    <TrialTimeline todayIso={props.todayIso} firstChargeIso={props.firstChargeIso} charge={charge} />
                  ) : null}
                  {billedTo}
                  <CodeField onChange={setCode} disabled={busy} collapsible />
                  {errorMessage}
                  <Button variant="primary" loading={busy} onClick={onStart} className="w-full min-h-control" data-testid="start-trial">
                    <Lock aria-hidden="true" className="size-4" />
                    {props.trialEligible ? t.start_trial : t.start_plan}
                  </Button>
                  <TrustNotes trialEligible={props.trialEligible} />
                </>
              ) : phase === "confirming" ? (
                <>
                  <div role="status" className="rounded-md border border-accent-border bg-info-bg px-3.5 py-3 text-body-sm text-info-fg" data-testid="checkout-confirming">
                    {t.confirming_body} {o.plan.confirming_more}
                  </div>
                  {props.trialEligible && charge ? (
                    <TrialTimeline todayIso={props.todayIso} firstChargeIso={props.firstChargeIso} charge={charge} />
                  ) : null}
                  {errorMessage}
                  <Button variant="secondary" loading={busy} onClick={onStart} className="w-full min-h-control" data-testid="checkout-try-again">
                    {t.try_again}
                  </Button>
                  <p className="text-body-sm text-fg-muted">{o.plan.confirming_foot}</p>
                </>
              ) : (
                <>
                  {/* D-10: a UAT tester's code opens the checkout while sign-ups are closed (the server decides). */}
                  <CodeField onChange={setCode} disabled={busy} />
                  {errorMessage}
                  {code ? (
                    <Button variant="primary" loading={busy} onClick={onStart} className="w-full min-h-control" data-testid="start-trial">
                      <Lock aria-hidden="true" className="size-4" />
                      {t.start_trial}
                    </Button>
                  ) : null}
                </>
              )}
            </section>
          ) : null}
        </div>
      </OnboardingShell>
      {modal}
    </>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border py-2.75">
      <dt className="text-fg-secondary">{label}</dt>
      <dd className="text-right font-semibold text-fg tabular-nums wrap-anywhere">{value}</dd>
    </div>
  );
}

function ProfileForm(props: {
  states: ReadonlyArray<{ code: string; name: string }>;
  profile: Profile;
  onSaved: (p: NonNullable<Profile>) => void;
}) {
  const t = en.subscription.checkout;
  const b = en.onboarding.billing;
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
    <form onSubmit={onSubmit} className="grid gap-4" noValidate aria-describedby="billing-profile-error" data-testid="billing-profile-form">
      <FormMessage id="billing-profile-error" tone="error" message={error} />
      <Field label={b.legal_name} htmlFor="bp-legal-name" hint={b.legal_name_hint}>
        <Input id="bp-legal-name" value={legalName} onChange={(e) => setLegalName(e.target.value)} autoComplete="organization" required />
      </Field>
      <div className="grid gap-4 lg:grid-cols-2">
        <Field label={b.state} htmlFor="bp-state" className="content-start">
          <NativeSelect id="bp-state" value={stateCode} onChange={(e) => setStateCode(e.target.value)} required>
            <option value="">{b.state_placeholder}</option>
            {props.states.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label={b.gstin} htmlFor="bp-gstin" hint={b.gstin_hint} optional className="content-start">
          <Input
            id="bp-gstin"
            value={gstin}
            onChange={(e) => setGstin(e.target.value.toUpperCase().slice(0, 15))}
            autoCapitalize="characters"
            spellCheck={false}
          />
        </Field>
      </div>
      <Field label={b.address} htmlFor="bp-address" optional>
        <Input id="bp-address" value={address} onChange={(e) => setAddress(e.target.value)} autoComplete="street-address" />
      </Field>
      <Field label={b.email} htmlFor="bp-email" hint="Invoices and billing notices go here; otherwise to the owner." optional>
        <Input id="bp-email" type="email" inputMode="email" value={billingEmail} onChange={(e) => setBillingEmail(e.target.value)} />
      </Field>
      <label className="flex min-h-control items-start gap-3 py-2.5 text-body text-fg-secondary">
        <input
          type="checkbox"
          checked={plansBranches}
          onChange={(e) => setPlansBranches(e.target.checked)}
          className="mt-0.5 h-5 w-5 shrink-0 accent-accent"
          data-testid="bp-branches"
        />
        <span>{t.branches_question}</span>
      </label>
      <Button type="submit" variant="primary" loading={busy} className="w-full min-h-control" data-testid="billing-profile-save">
        {b.submit}
        <ArrowRight aria-hidden="true" className="size-4" />
      </Button>
    </form>
  );
}

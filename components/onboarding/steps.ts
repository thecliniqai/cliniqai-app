import { en } from "@/messages/en";

/**
 * CLQ-13 (PO 2026-12-10, D1): the owner's four onboarding steps. Step 1 is `/clinic/new`; steps 2-4 are client states of
 * `/onboarding/billing` (its own document, so the Razorpay policy applies). Members who are not the owner never see numbers.
 */
export type OnboardingStep = 1 | 2 | 3 | 4;

/** The phases of the billing page (CLQ-14 added `success` and `sign_in`). */
export type BillingPhase = "start" | "confirming" | "closed" | "success" | "sign_in";

export const ONBOARDING_STEPS: ReadonlyArray<{ step: OnboardingStep; label: string; sub: string }> = [
  { step: 1, ...en.onboarding.steps.clinic },
  { step: 2, ...en.onboarding.steps.billing },
  { step: 3, ...en.onboarding.steps.plan },
  { step: 4, ...en.onboarding.steps.ready },
];

/**
 * The billing page's step: the AutoPay is confirmed → 4; no saved profile, or the owner is editing it → 2; otherwise 3 (start,
 * confirming, sign-ups closed, or the session ended after the checkout: the payment is not confirmed on this page).
 */
export function billingStep(s: { hasProfile: boolean; editing: boolean; phase: BillingPhase }): 2 | 3 | 4 {
  if (s.phase === "success") return 4;
  if (!s.hasProfile || s.editing) return 2;
  return 3;
}

/** Fills `{name}` placeholders of a fixed text. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}

/** SUB §10.3: subscription dates in IST, "24 Dec 2026". */
export function istDate(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

/** "24 Dec" (IST), for a range inside one sentence. */
export function istDayMonth(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
}

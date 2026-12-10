/**
 * CLQ-13 (plan §2.5): the billing page's step is one pure function of (saved profile, editing, phase). Truth table over every
 * combination; plus the step list the progress renders.
 */
import { describe, expect, it } from "vitest";
import { billingStep, fill, ONBOARDING_STEPS, type BillingPhase } from "@/components/onboarding/steps";

const PHASES: BillingPhase[] = ["start", "confirming", "closed", "success", "sign_in"];

describe("billingStep", () => {
  for (const hasProfile of [false, true]) {
    for (const editing of [false, true]) {
      for (const phase of PHASES) {
        const expected = phase === "success" ? 4 : !hasProfile || editing ? 2 : 3;
        it(`profile=${hasProfile} editing=${editing} phase=${phase} → step ${expected}`, () => {
          expect(billingStep({ hasProfile, editing, phase })).toBe(expected);
        });
      }
    }
  }

  it("a confirmed AutoPay is the ready step even while the profile form was open", () => {
    expect(billingStep({ hasProfile: true, editing: true, phase: "success" })).toBe(4);
  });
});

describe("ONBOARDING_STEPS", () => {
  it("are the four approved steps in order", () => {
    expect(ONBOARDING_STEPS.map((s) => [s.step, s.label])).toEqual([
      [1, "Clinic"],
      [2, "Billing details"],
      [3, "Plan and AutoPay"],
      [4, "Ready"],
    ]);
  });
});

describe("fill", () => {
  it("replaces known placeholders and keeps unknown ones", () => {
    expect(fill("Step {n} of 4 {x}", { n: 2 })).toBe("Step 2 of 4 {x}");
  });
});

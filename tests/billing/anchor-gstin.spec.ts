/**
 * V2-13b 13B-02: the trial anchor (SUB §4: IST date of the authorisation + 14 days, 10:00 IST) across IST midnight, month ends and
 * the year end, and the GSTIN check character / GST state list (lib/billing/gstin.ts; SQL twin billing_internal.gstin_valid, whose
 * cases owner_onboarding.test.sql repeats).
 */
import { describe, expect, it } from "vitest";
import { trialFirstChargeAt } from "@/lib/billing/anchor";
import { gstinValid, gstStateCodeValid } from "@/lib/billing/gstin";
import { billingProfileSchema } from "@/features/subscriptions/schemas";

describe("trialFirstChargeAt", () => {
  const cases: Array<[string, string, string]> = [
    ["SUB §4 worked example: 10 Nov 15:20 IST", "2026-11-10T09:50:00Z", "2026-11-24T04:30:00.000Z"],
    ["23:59 IST is still that IST date", "2026-11-10T18:29:00Z", "2026-11-24T04:30:00.000Z"],
    ["00:01 IST is the next IST date (UTC still the day before)", "2026-11-10T18:31:00Z", "2026-11-25T04:30:00.000Z"],
    ["month end: 20 Feb → 6 Mar", "2026-02-20T06:00:00Z", "2026-03-06T04:30:00.000Z"],
    ["year end: 25 Dec → 8 Jan", "2026-12-25T06:00:00Z", "2027-01-08T04:30:00.000Z"],
  ];
  it.each(cases)("%s", (_label, now, expected) => {
    expect(trialFirstChargeAt(new Date(now), 14).toISOString()).toBe(expected);
  });
});

describe("GSTIN", () => {
  it.each([
    ["27AAPFU0939F1ZV", true],
    ["07AAACB2894G1ZP", true],
    ["27AAPFU0939F1ZW", false],
    ["27aapfu0939f1zv", false],
    ["27AAPFU0939F1Z", false],
    ["27AAPFU0939F10V", false],
  ] as const)("%s → %s", (gstin, ok) => {
    expect(gstinValid(gstin)).toBe(ok);
  });

  it("state codes: live codes pass, retired 25/28 and unknown codes fail", () => {
    expect(["01", "27", "29", "37", "38", "97"].every(gstStateCodeValid)).toBe(true);
    expect(["25", "28", "39", "00", "7"].some(gstStateCodeValid)).toBe(false);
  });

  it("the profile form needs the GSTIN's state prefix to match the place of supply", () => {
    const base = { legalName: "Synthetic Clinic", stateCode: "27", whatsappBillingOptIn: false, plansBranches: false };
    expect(billingProfileSchema.safeParse({ ...base, gstin: "27aapfu0939f1zv" }).success).toBe(true);
    expect(billingProfileSchema.safeParse({ ...base, stateCode: "29", gstin: "27AAPFU0939F1ZV" }).success).toBe(false);
    expect(billingProfileSchema.safeParse({ ...base, gstin: "" }).success).toBe(true);
  });
});

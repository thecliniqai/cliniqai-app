/**
 * V2-13b 13B-06 (SUB §14.5 step 1-2, SUB-COUPON-07): the owner-facing coupon words (formatted from what the database decided, never
 * the code) and the onboarding pages' `Referrer-Policy: no-referrer` (a UAT invite link's `?code=` never leaves the origin).
 */
import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";
import { couponLine, describeCoupon, COUPON_CODE_INPUT } from "@/features/subscriptions/coupon-copy";

describe("describeCoupon", () => {
  it("free cycles: the months, the first debit and the price label", () => {
    expect(describeCoupon({ kind: "free_cycles", startAt: "2027-01-24T04:30:00Z", firstAmountPaise: 176_882, freeCycles: 2 })).toBe(
      "2 free months after your trial. First debit ₹1,768.82 on 24 Jan 2027, then ₹1,499 + GST per month. Cancel anytime.",
    );
  });
  it("one free month reads in the singular", () => {
    expect(describeCoupon({ kind: "free_cycles", startAt: "2027-01-24T04:30:00Z", firstAmountPaise: 176_882, freeCycles: 1 })).toMatch(/^1 free month after/);
  });
  it("a repeating discount: the taxable price + GST (SUB §14.5 step 2)", () => {
    expect(
      describeCoupon({ kind: "percent", duration: "repeating", cyclesTotal: 3, startAt: "2026-11-24T04:30:00Z", firstAmountPaise: 141_506, taxablePaise: 119_920 }),
    ).toBe("3 months at ₹1,199.20 + GST, then ₹1,499 + GST. First debit ₹1,415.06 on 24 Nov 2026.");
  });
  it("UAT: free during the pilot until the date", () => {
    expect(describeCoupon({ kind: "uat", startAt: "2027-03-01T04:30:00Z", firstAmountPaise: 176_882 })).toBe(
      "Free during the pilot until 1 Mar 2027, then ₹1,499 + GST per month. Cancel anytime.",
    );
  });
});

describe("couponLine (billing page)", () => {
  const base = { name: "Launch offer", status: "applied", freeUntil: null, cyclesTotal: 3, cyclesUsed: 1, reconfirm: false };
  it("a discount in progress: the next cycle of N", () => {
    expect(couponLine({ ...base, kind: "percent" })).toBe("Discount 2 of 3 (Launch offer)");
  });
  it("free time: Free until … (name)", () => {
    expect(couponLine({ ...base, kind: "free_cycles", freeUntil: "2027-02-24T04:30:00Z" })).toBe("Free until 24 Feb 2027 (Launch offer)");
  });
  it("nothing for a coupon that is not applied", () => {
    expect(couponLine({ ...base, kind: "percent", status: "reserved" })).toBeNull();
    expect(couponLine(null)).toBeNull();
  });
});

describe("code input shape", () => {
  it("letters, digits, spaces and hyphens only (refused before any data access otherwise)", () => {
    expect(COUPON_CODE_INPUT.test("uat-ab12")).toBe(true);
    expect(COUPON_CODE_INPUT.test("x'; drop")).toBe(false);
    expect(COUPON_CODE_INPUT.test("a".repeat(41))).toBe(false);
  });
});

describe("onboarding headers", () => {
  it("/onboarding/* and /login answer Referrer-Policy: no-referrer (13B-08b ADV-10)", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    for (const source of ["/onboarding/:path*", "/login"]) {
      expect(rules.find((r) => r.source === source)?.headers, source).toContainEqual({ key: "Referrer-Policy", value: "no-referrer" });
    }
  });
});

/**
 * V2-13b 13B-06 (SUB §14.4, §14.9 "Pure unit"): the `couponPricing` case table (percent, amount, rounding half-up, the ₹1 floor,
 * per-supply-type totals and offers) and the start_at shift (`couponStartAt`, IST months), each row also run against the SQL twins
 * `billing_internal.coupon_pricing` and `billing_internal.add_ist_months` (migration 000192) on the local stack.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { addIstMonths, couponPricing, couponStartAt, type CouponDiscount } from "@/lib/billing/coupon-pricing";
import { psql } from "../helpers/sql";

const STANDARD = { basePaise: 149_900, rateBp: 1_800, chargePaise: 176_882 };

interface Row {
  name: string;
  coupon: CouponDiscount;
  expect: Partial<ReturnType<typeof couponPricing>>;
}

const ROWS: Row[] = [
  { name: "20 % off: ₹1,415.06 both ways, offer ₹353.76", coupon: { kind: "percent", percentBp: 2_000 },
    expect: { discountBase: 29_980, taxable: 119_920, totalIntra: 141_506, totalInter: 141_506, offerIntra: 35_376, offerInter: 35_376, valid: true } },
  { name: "50 % off: ₹884.42 intra, ₹884.41 inter (two offers)", coupon: { kind: "percent", percentBp: 5_000 },
    expect: { discountBase: 74_950, taxable: 74_950, totalIntra: 88_442, totalInter: 88_441, offerIntra: 88_440, offerInter: 88_441, valid: true } },
  { name: "15 % off: the discount rounds half-up (22485)", coupon: { kind: "percent", percentBp: 1_500 },
    expect: { discountBase: 22_485, taxable: 127_415 } },
  { name: "33.33 % off: 49961.67 → 49962", coupon: { kind: "percent", percentBp: 3_333 }, expect: { discountBase: 49_962 } },
  { name: "₹300 off", coupon: { kind: "amount", amountOffPaise: 30_000 },
    expect: { discountBase: 30_000, taxable: 119_900, totalIntra: 141_482, totalInter: 141_482, valid: true } },
  { name: "99 % off is still above the ₹1 floor", coupon: { kind: "percent", percentBp: 9_900 }, expect: { discountBase: 148_401, valid: true } },
  { name: "₹1,498.50 off leaves less than ₹1: refused", coupon: { kind: "amount", amountOffPaise: 149_850 }, expect: { valid: false } },
  { name: "more than the base: refused", coupon: { kind: "amount", amountOffPaise: 150_000 }, expect: { valid: false } },
  { name: "free cycles: no discount on a charged cycle", coupon: { kind: "free_cycles" },
    expect: { discountBase: 0, taxable: 149_900, totalIntra: 176_882, totalInter: 176_882, offerIntra: 0, valid: true } },
];

describe("couponPricing (TypeScript)", () => {
  it.each(ROWS.map((r) => [r.name, r] as const))("%s", (_n, r) => {
    expect(couponPricing(r.coupon, STANDARD)).toMatchObject(r.expect);
  });
});

describe("couponPricing = billing_internal.coupon_pricing (SQL)", () => {
  let sql: Array<Record<string, unknown>> = [];
  beforeAll(() => {
    const values = ROWS.map(
      (r, i) => `(${i}, '${r.coupon.kind}', ${r.coupon.percentBp ?? "null"}::int, ${r.coupon.amountOffPaise ?? "null"}::bigint)`,
    ).join(", ");
    const [line] = psql(
      `select jsonb_agg(billing_internal.coupon_pricing(v.k, v.p, v.a, 149900, 1800, 176882) order by v.i) from (values ${values}) v(i, k, p, a)`,
    );
    sql = JSON.parse(line);
  });
  it.each(ROWS.map((r, i) => [r.name, r, i] as const))("%s", (_n, r, i) => {
    const ts = couponPricing(r.coupon, STANDARD);
    const s = sql[i];
    expect(s.valid).toBe(ts.valid);
    expect(Number(s.discount_base)).toBe(ts.discountBase);
    if (ts.taxable >= 0) {
      expect([s.taxable, s.total_intra, s.total_inter, s.offer_intra, s.offer_inter].map(Number)).toEqual([
        ts.taxable, ts.totalIntra, ts.totalInter, ts.offerIntra, ts.offerInter,
      ]);
    }
  });
});

const SHIFTS = [
  { base: "2026-11-24T04:30:00Z", months: 2, want: "2027-01-24T04:30:00.000Z" },
  { base: "2027-01-31T04:30:00Z", months: 1, want: "2027-02-28T04:30:00.000Z" },
  { base: "2028-01-31T04:30:00Z", months: 1, want: "2028-02-29T04:30:00.000Z" },
  { base: "2026-12-31T20:00:00Z", months: 3, want: "2027-03-31T20:00:00.000Z" },
  { base: "2026-03-31T04:30:00Z", months: 12, want: "2027-03-31T04:30:00.000Z" },
];

describe("couponStartAt and addIstMonths", () => {
  it.each(SHIFTS.map((s) => [`${s.base} + ${s.months} IST months`, s] as const))("%s (TS = SQL)", (_n, s) => {
    expect(addIstMonths(new Date(s.base), s.months).toISOString()).toBe(s.want);
    const [sqlValue] = psql(
      `select to_char(billing_internal.add_ist_months('${s.base}'::timestamptz, ${s.months}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"')`,
    );
    expect(sqlValue).toBe(s.want);
  });

  const base = new Date("2026-11-24T04:30:00Z");
  it("free cycles defer the first debit and fund the gap", () => {
    expect(couponStartAt({ kind: "free_cycles", freeCycles: 2 }, base)).toEqual({
      startAt: new Date("2027-01-24T04:30:00Z"),
      fundedUntil: new Date("2027-01-24T04:30:00Z"),
    });
  });
  it("a trial extension moves the first debit, no funded period", () => {
    expect(couponStartAt({ kind: "trial_extension", trialExtraDays: 10 }, base)).toEqual({
      startAt: new Date("2026-12-04T04:30:00Z"),
      fundedUntil: null,
    });
  });
  it("UAT: start_at = max(trial end, free_until); a late admission keeps the full trial", () => {
    expect(couponStartAt({ kind: "uat", freeUntil: new Date("2027-03-01T04:30:00Z") }, base).fundedUntil?.toISOString()).toBe(
      "2027-03-01T04:30:00.000Z",
    );
    expect(couponStartAt({ kind: "uat", freeUntil: new Date("2026-11-20T04:30:00Z") }, base)).toEqual({ startAt: base, fundedUntil: null });
  });
  it("percent and amount never move the first debit", () => {
    expect(couponStartAt({ kind: "percent" }, base)).toEqual({ startAt: base, fundedUntil: null });
  });
});

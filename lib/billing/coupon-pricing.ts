/**
 * Coupon pricing (V2-13b 13B-06; SUBSCRIPTIONS_AND_PLANS §14.2, §14.4). The TypeScript twin of `billing_internal.coupon_pricing` and the
 * start_at shift of `billing_internal.coupon_terms` (migration 000187); tests/billing/coupon-pricing.spec.ts runs one case table against
 * both. The server decides every price: the client never computes one (§14.5 step 2); this module exists for that parity and for the
 * preview copy, which formats what the database returned.
 *
 * All money is integer paise on the GST-exclusive base (PO-20). A percent or fixed discount comes off the base, half-up; GST is taken on
 * the taxable value for BOTH supply types (CGST+SGST half-up per line, or IGST), which can differ by a paisa; the Razorpay flat offer is
 * the plan charge minus the discounted total, one per supply type. Offers need a chargeable amount above ₹1.
 */
import { taxSplit } from "./tax";

export type CouponKind = "percent" | "amount" | "free_cycles" | "trial_extension" | "uat";

export interface CouponDiscount {
  kind: CouponKind;
  percentBp?: number | null;
  amountOffPaise?: number | null;
}

export interface PriceFacts {
  basePaise: number;
  rateBp: number;
  chargePaise: number;
}

export interface CouponPricing {
  discountBase: number;
  taxable: number;
  totalIntra: number;
  totalInter: number;
  offerIntra: number;
  offerInter: number;
  /** Both totals above ₹1 (and, for an offer, at least one paisa off). */
  valid: boolean;
}

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

export function couponPricing(coupon: CouponDiscount, price: PriceFacts): CouponPricing {
  const discountBase =
    coupon.kind === "percent"
      ? Number(roundHalfUp(BigInt(price.basePaise) * BigInt(coupon.percentBp ?? 0), 10_000n))
      : coupon.kind === "amount"
        ? (coupon.amountOffPaise ?? 0)
        : 0;
  const taxable = price.basePaise - discountBase;
  if (taxable < 0) {
    return { discountBase, taxable, totalIntra: 0, totalInter: 0, offerIntra: 0, offerInter: 0, valid: false };
  }
  const intra = taxSplit(taxable, price.rateBp, true);
  const inter = taxSplit(taxable, price.rateBp, false);
  const totalIntra = taxable + intra.cgst + intra.sgst;
  const totalInter = taxable + inter.igst;
  const offerIntra = price.chargePaise - totalIntra;
  const offerInter = price.chargePaise - totalInter;
  const isOffer = coupon.kind === "percent" || coupon.kind === "amount";
  return {
    discountBase,
    taxable,
    totalIntra,
    totalInter,
    offerIntra,
    offerInter,
    valid: Math.min(totalIntra, totalInter) > 100 && (!isOffer || Math.min(offerIntra, offerInter) >= 1),
  };
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** `at` plus `months` IST calendar months, same IST wall time; the 31st clamps to the month's last day (PostgreSQL's rule). */
export function addIstMonths(at: Date, months: number): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(ist.getUTCDate(), lastDay);
  const shifted = Date.UTC(y, m, day, ist.getUTCHours(), ist.getUTCMinutes(), ist.getUTCSeconds(), ist.getUTCMilliseconds());
  return new Date(shifted - IST_OFFSET_MS);
}

export interface CouponShift {
  kind: CouponKind;
  freeCycles?: number | null;
  trialExtraDays?: number | null;
  freeUntil?: Date | null;
}

/**
 * The first debit of a checkout with this coupon (§14.4): free cycles → base + N IST months; trial extension → base + X days;
 * UAT → max(base, free_until) (a late admission keeps the full trial); percent/amount → base. `fundedUntil` is the deferred debit
 * when a free period follows the trial (free cycles, UAT), else null.
 */
export function couponStartAt(coupon: CouponShift, base: Date): { startAt: Date; fundedUntil: Date | null } {
  let startAt = base;
  if (coupon.kind === "free_cycles") startAt = addIstMonths(base, coupon.freeCycles ?? 0);
  else if (coupon.kind === "trial_extension") startAt = new Date(base.getTime() + (coupon.trialExtraDays ?? 0) * 86_400_000);
  else if (coupon.kind === "uat" && coupon.freeUntil) startAt = coupon.freeUntil > base ? coupon.freeUntil : base;
  const fundedUntil = (coupon.kind === "free_cycles" || coupon.kind === "uat") && startAt > base ? startAt : null;
  return { startAt, fundedUntil };
}

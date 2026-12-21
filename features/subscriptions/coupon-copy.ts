/**
 * The owner-facing words for a coupon (V2-13b 13B-06; SUB §14.5 step 2, §14.6; SUB-COUPON-07). Pure: it formats what the database
 * decided (terms from billing_internal.coupon_terms, or the `coupon` of my_billing_overview) and never computes a price. Never the code.
 */
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";

const t = () => en.subscription.coupon;

export function istDay(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

export interface PreviewFacts {
  kind: "percent" | "amount" | "free_cycles" | "trial_extension" | "uat";
  duration?: "once" | "repeating" | "forever";
  startAt: string;
  firstAmountPaise: number;
  taxablePaise?: number;
  cyclesTotal?: number | null;
  freeCycles?: number | null;
  trialExtraDays?: number | null;
}

/** "2 free months after your trial. First debit ₹1,768.82 on 24 Jan 2027, then ₹1,499 + GST per month. Cancel anytime." */
export function describeCoupon(f: PreviewFacts): string {
  const date = istDay(f.startAt);
  const amount = formatINR(f.firstAmountPaise);
  const fill = (s: string, n: number | null | undefined) =>
    s
      .replace("{n}", String(n ?? ""))
      .replace("{amount}", amount)
      .replace("{date}", date)
      .replace("{taxable}", formatINR(f.taxablePaise ?? 0))
      // One month / one day reads in the singular.
      .replace(/^1 (free month|more free trial day|month)s(?= )/, "1 $1");
  switch (f.kind) {
    case "free_cycles":
      return fill(t().free_cycles, f.freeCycles);
    case "trial_extension":
      return fill(t().trial_extension, f.trialExtraDays);
    case "uat":
      return fill(t().uat, null);
    default:
      if (f.duration === "forever") return fill(t().discount_forever, null);
      if (f.duration === "repeating" && (f.cyclesTotal ?? 0) > 1) return fill(t().discount_repeating, f.cyclesTotal);
      return fill(t().discount_once, null);
  }
}

export interface OverviewCoupon {
  name: string;
  kind: PreviewFacts["kind"];
  status: string;
  freeUntil: string | null;
  cyclesTotal: number | null;
  cyclesUsed: number;
  reconfirm: boolean;
}

/** The billing page's coupon line: "Free until 24 Jan 2027 (Launch offer)" or "Discount 1 of 3 (Launch offer)"; null when none. */
export function couponLine(c: OverviewCoupon | null): string | null {
  if (!c || c.status !== "applied") return null;
  if ((c.kind === "free_cycles" || c.kind === "uat") && c.freeUntil) {
    return t().free_until.replace("{date}", istDay(c.freeUntil)).replace("{name}", c.name);
  }
  if (c.kind === "percent" || c.kind === "amount") {
    if (c.cyclesTotal === null) return t().discount_forever_line.replace("{name}", c.name);
    return t()
      .discount_progress.replace("{used}", String(Math.min(c.cyclesUsed + 1, c.cyclesTotal)))
      .replace("{total}", String(c.cyclesTotal))
      .replace("{name}", c.name);
  }
  return null;
}

/** A code as the owner may type it (letters, digits, spaces, hyphens); anything else is refused before any data access. */
export const COUPON_CODE_INPUT = /^[A-Za-z0-9 -]{4,40}$/;

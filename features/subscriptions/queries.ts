import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The caller-bound billing read (V2-13b 13B-02): `public.my_billing_overview()` for owner/admin of the session's active clinic
 * (NULL for anyone else). No provider ids reach the client. CLQ-23: the status and dates are the clinic's EFFECTIVE state (every due time
 * rule applied at read time), so a late lifecycle job never shows "Free trial" after the trial ended.
 */

export interface BillingProfileView {
  legalName: string;
  gstin: string | null;
  stateCode: string;
  address: string | null;
  billingEmail: string | null;
  whatsappBillingOptIn: boolean;
  plansBranches: boolean;
  version: number;
}

/** 13B-06: the clinic's live coupon as the owner may see it (no code, no id). */
export interface CouponView {
  name: string;
  kind: "percent" | "amount" | "free_cycles" | "trial_extension" | "uat";
  duration: "once" | "repeating" | "forever";
  status: string;
  freeUntil: string | null;
  startAt: string | null;
  cyclesTotal: number | null;
  cyclesUsed: number;
  reconfirm: boolean;
}

export type SubscriptionStatus = "incomplete" | "trialing" | "active" | "past_due" | "expired" | "archived" | "purged";

export interface BillingOverview {
  tenantId: string;
  status: SubscriptionStatus;
  accessLevel: string;
  trialStart: string | null;
  trialEnd: string | null;
  currentPeriodEnd: string | null;
  accessEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  graceUntil: string | null;
  /** CLQ-23: when the unpaid debit was due (the anchor of the grace) and when access ended. */
  pastDueSince: string | null;
  expiredAt: string | null;
  compUntil: string | null;
  mandateMethod: "upi" | "card" | null;
  mandateDisplay: string | null;
  trialEligible: boolean;
  checkoutPending: boolean;
  checkoutStartedAt: string | null;
  version: number;
  profile: BillingProfileView | null;
  /** The purchasable Standard price: what a new subscription (pay now, renew) charges. */
  price: { id: string; basePaise: number; chargePaise: number; trialDays: number; planName: string } | null;
  signupOpen: boolean;
  /** 13B-06: the coupon-deferred first debit and whether the current period is coupon-funded. */
  fundedUntil: string | null;
  fundedBy: "coupon" | null;
  coupon: CouponView | null;
}

type Rpc = Pick<SupabaseClient, "rpc">;

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export function parseBillingOverview(raw: unknown): BillingOverview | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.tenant_id !== "string" || typeof r.status !== "string") return null;
  const p = (typeof r.profile === "object" ? r.profile : null) as Record<string, unknown> | null;
  const pr = (typeof r.price === "object" ? r.price : null) as Record<string, unknown> | null;
  const cp = (typeof r.coupon === "object" ? r.coupon : null) as Record<string, unknown> | null;
  return {
    tenantId: r.tenant_id,
    status: r.status as SubscriptionStatus,
    accessLevel: str(r.access_level) ?? "none",
    trialStart: str(r.trial_start),
    trialEnd: str(r.trial_end),
    currentPeriodEnd: str(r.current_period_end),
    accessEndsAt: str(r.access_ends_at),
    cancelAtPeriodEnd: r.cancel_at_period_end === true,
    canceledAt: str(r.canceled_at),
    graceUntil: str(r.grace_until),
    pastDueSince: str(r.past_due_since),
    expiredAt: str(r.expired_at),
    compUntil: str(r.comp_until),
    mandateMethod: r.mandate_method === "upi" || r.mandate_method === "card" ? r.mandate_method : null,
    mandateDisplay: str(r.mandate_display),
    trialEligible: r.trial_eligible !== false,
    checkoutPending: r.checkout_pending === true,
    checkoutStartedAt: str(r.checkout_started_at),
    version: Number(r.version ?? 1),
    profile: p
      ? {
          legalName: String(p.legal_name ?? ""),
          gstin: str(p.gstin),
          stateCode: String(p.state_code ?? ""),
          address: str(p.address),
          billingEmail: str(p.billing_email),
          whatsappBillingOptIn: p.whatsapp_billing_opt_in === true,
          plansBranches: p.plans_branches === true,
          version: Number(p.version ?? 1),
        }
      : null,
    price: pr
      ? {
          id: String(pr.id),
          basePaise: Number(pr.base_paise),
          chargePaise: Number(pr.charge_paise),
          trialDays: Number(pr.trial_days ?? 14),
          planName: typeof pr.plan_name === "string" ? pr.plan_name : "Standard",
        }
      : null,
    signupOpen: r.signup_open === true,
    fundedUntil: str(r.funded_until),
    fundedBy: r.funded_by === "coupon" ? "coupon" : null,
    coupon: cp
      ? {
          name: String(cp.name ?? ""),
          kind: String(cp.kind) as CouponView["kind"],
          duration: String(cp.duration) as CouponView["duration"],
          status: String(cp.status ?? ""),
          freeUntil: str(cp.free_until),
          startAt: str(cp.start_at),
          cyclesTotal: typeof cp.cycles_total === "number" ? cp.cycles_total : null,
          cyclesUsed: Number(cp.cycles_used ?? 0),
          reconfirm: cp.reconfirm === true,
        }
      : null,
  };
}

export async function readBillingOverview(db: Rpc): Promise<BillingOverview | null> {
  const { data, error } = await db.rpc("my_billing_overview");
  if (error) return null;
  return parseBillingOverview(data);
}

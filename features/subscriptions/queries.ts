import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The caller-bound billing read (V2-13b 13B-02): `public.my_billing_overview()` for owner/admin of the session's active clinic
 * (NULL for anyone else). No provider ids reach the client.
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
  compUntil: string | null;
  mandateMethod: "upi" | "card" | null;
  mandateDisplay: string | null;
  trialEligible: boolean;
  checkoutPending: boolean;
  checkoutStartedAt: string | null;
  version: number;
  profile: BillingProfileView | null;
  price: { id: string; basePaise: number; chargePaise: number; trialDays: number } | null;
  signupOpen: boolean;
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
      ? { id: String(pr.id), basePaise: Number(pr.base_paise), chargePaise: Number(pr.charge_paise), trialDays: Number(pr.trial_days ?? 14) }
      : null,
    signupOpen: r.signup_open === true,
  };
}

export async function readBillingOverview(db: Rpc): Promise<BillingOverview | null> {
  const { data, error } = await db.rpc("my_billing_overview");
  if (error) return null;
  return parseBillingOverview(data);
}

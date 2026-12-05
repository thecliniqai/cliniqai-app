import "server-only";

import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-13c 13C-05 (SUB-COUPON-06): the Coupons screen's reads (`platform.coupon_list`, `platform.coupon_detail`, closed keys). A code is
 * never returned here: codes are shown once, when they are generated.
 */
export interface CouponTerms {
  id: string;
  name: string;
  purpose: string;
  kind: string;
  status: string;
  percentBp: number | null;
  amountOffPaise: number | null;
  freeCycles: number | null;
  trialExtraDays: number | null;
  freeUntil: string | null;
  validFrom: string | null;
  validTo: string | null;
  maxRedemptions: number | null;
  createdAt: string;
}

export interface CouponRow extends CouponTerms {
  codes: number;
  redemptions: number;
}

export interface CouponDetail {
  coupon: CouponTerms;
  codes: Record<string, number>;
  assignedCodes: number;
  /** All redemptions of the campaign; `redemptions` lists the newest 500. */
  redemptionsTotal: number;
  offers: Array<{ id: string; supplyType: string; providerOfferId: string; offerAmountPaise: number; redemptionType: string; cycles: number | null }>;
  redemptions: Array<{ id: string; tenantId: string; clinicName: string; status: string; channel: string | null; appliedAt: string | null; freeUntil: string | null }>;
}

const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : []);

function terms(r: Record<string, unknown>): CouponTerms {
  return {
    id: String(r.id ?? ""),
    name: s(r.name) ?? "",
    purpose: s(r.purpose) ?? "",
    kind: s(r.kind) ?? "",
    status: s(r.status) ?? "",
    percentBp: n(r.percent_bp),
    amountOffPaise: n(r.amount_off_paise),
    freeCycles: n(r.free_cycles),
    trialExtraDays: n(r.trial_extra_days),
    freeUntil: s(r.free_until),
    validFrom: s(r.valid_from),
    validTo: s(r.valid_to),
    maxRedemptions: n(r.max_redemptions),
    createdAt: s(r.created_at) ?? "",
  };
}

export function parseCouponList(raw: unknown): CouponRow[] {
  return list(raw).map((r) => ({ ...terms(r), codes: n(r.codes) ?? 0, redemptions: n(r.redemptions) ?? 0 }));
}

export function parseCouponDetail(raw: unknown): CouponDetail | null {
  const r = rec(raw);
  if (!r.coupon) return null;
  return {
    coupon: terms(rec(r.coupon)),
    codes: Object.fromEntries(Object.entries(rec(r.codes)).map(([k, v]) => [k, n(v) ?? 0])),
    assignedCodes: n(r.assigned_codes) ?? 0,
    redemptionsTotal: n(r.redemptions_total) ?? 0,
    offers: list(r.offers).map((o) => ({
      id: String(o.id ?? ""),
      supplyType: s(o.supply_type) ?? "",
      providerOfferId: s(o.provider_offer_id) ?? "",
      offerAmountPaise: n(o.offer_amount_paise) ?? 0,
      redemptionType: s(o.redemption_type) ?? "",
      cycles: n(o.cycles),
    })),
    redemptions: list(r.redemptions).map((x) => ({
      id: String(x.id ?? ""),
      tenantId: String(x.tenant_id ?? ""),
      clinicName: s(x.clinic_name) ?? "",
      status: s(x.status) ?? "",
      channel: s(x.channel),
      appliedAt: s(x.applied_at),
      freeUntil: s(x.free_until),
    })),
  };
}

export async function couponList(): Promise<CouponRow[]> {
  const { data, error } = await (await createClient()).rpc("platform_coupon_list");
  if (error) {
    log.warn({ event: "platform.coupon_list.failed", code: errorTag(error), requestId: await getRequestId() });
    throw new Error("The coupons could not be loaded.");
  }
  return parseCouponList(data);
}

export async function couponDetail(id: string): Promise<CouponDetail | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data, error } = await (await createClient()).rpc("platform_coupon_detail", { p_coupon: id });
  if (error) {
    if (error.code === "P0002") return null;
    log.warn({ event: "platform.coupon_detail.failed", code: errorTag(error), requestId: await getRequestId() });
    throw new Error("The coupon could not be loaded.");
  }
  return parseCouponDetail(data);
}

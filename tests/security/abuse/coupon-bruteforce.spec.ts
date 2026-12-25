/**
 * V2-14 14-04 step 2 (plan 14-04; SUB §14.5 step 2, §14.10 item 1; T-13B-08): coupon enumeration against `validateCouponAction` and
 * `startTrialCheckoutAction` with real owner session clients (resolveServiceContext and the client address are the only seams, as in
 * tests/billing/coupon-validation-db.spec.ts, which already covers valid / unknown / paused / malformed / already-used and one owner on one
 * address tripping at the sixth check).
 *
 * Gaps covered here (policy lib/rate-limit/policies.ts: coupon.user 5 / 15 min, coupon.ip 5 / 15 min, coupon.tenant 20 / day):
 * - every unusable code (unknown, paused, expired, exhausted, not applicable to the plan) answers the identical refusal, and the time of
 *   an existing-but-unusable code is within a fixed bound of an unknown one (no timing oracle);
 * - the per-ADDRESS limiter trips on the sixth check from one address across five different owners (the user limiter alone cannot);
 * - the per-USER limiter trips on the sixth check of one owner across six different addresses (the address limiter alone cannot);
 * - the clinic's daily budget, spent inside the database, answers the same uniform refusal through the action;
 * - Start trial with a typed code is limited the same way, and refuses an unusable code with the same words, reserving nothing.
 * Synthetic data only; everything this file creates is removed.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServiceContext } from "@/lib/auth/context";

const state = vi.hoisted(() => ({ ctx: null as unknown, ip: "2001:db8::1" }));

vi.mock("@/lib/auth/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/context")>();
  return { ...actual, resolveServiceContext: async () => ({ ok: true, ctx: state.ctx }) };
});
vi.mock("next/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/headers")>();
  return { ...actual, headers: async () => new Headers({ "x-forwarded-for": state.ip }) };
});

import { startTrialCheckoutAction, validateCouponAction } from "@/features/subscriptions/commands";
import { en } from "@/messages/en";
import { psql } from "../../helpers/sql";
import { awaitWindowRoom, clearBucket, fillBucket, uniqueSyntheticIp } from "../../helpers/rate-limit";
import { seedTenantWithOwner, type SeededTenant } from "../../helpers/tenants";

const UNIFORM = { ok: false, message: en.subscription.coupon.invalid };
const tag = randomBytes(3).toString("hex").toUpperCase();
const CODES = {
  good: `BFGOOD${tag}`,
  paused: `BFPAUSE${tag}`,
  expired: `BFEXP${tag}`,
  exhausted: `BFFULL${tag}`,
  otherPlan: `BFPLAN${tag}`,
};
const owners: SeededTenant[] = [];
const coupons: string[] = [];
let settings = "";

function as(owner: SeededTenant, ip = uniqueSyntheticIp()): void {
  state.ctx = { userId: owner.userId, tenantId: owner.tenantId, roles: ["owner"], actorType: "user", db: owner.client } satisfies ServiceContext;
  state.ip = ip;
}

function coupon(code: string, opts: { status?: string; validTo?: string; max?: number; plan?: string } = {}): void {
  const [id] = psql(
    `insert into billing_internal.coupons (name, purpose, kind, free_cycles, duration, duration_cycles, valid_from, valid_to, status, max_redemptions, first_subscription_only) ` +
      `values ('Synthetic 14-04 brute', 'marketing', 'free_cycles', 1, 'repeating', 1, now() - interval '2 days', ${opts.validTo ?? "now() + interval '30 days'"}, ` +
      `'${opts.status ?? "active"}', ${opts.max ?? "null"}, false) returning id`,
  );
  if (opts.plan !== "none") {
    psql(`insert into billing_internal.coupon_applicability (coupon_id, plan_id) select '${id}', p.id from public.plans p where p.code = '${opts.plan ?? "standard"}'`);
  }
  psql(`insert into billing_internal.coupon_codes (coupon_id, code, single_use) values ('${id}', '${code}', false)`);
  coupons.push(id);
}

const reservations = (tenant: string) => psql(`select count(*) from billing_internal.coupon_redemptions where tenant_id = '${tenant}'`)[0];

beforeAll(async () => {
  settings = psql("select public_signup_open || '|' || coalesce(supplier_gstin, '') from public.platform_settings")[0];
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC')");
  for (let i = 0; i < 6; i++) owners.push(await seedTenantWithOwner(`Synthetic 14-04 brute ${tag} ${i}`, { subscription: false }));
  coupon(CODES.good);
  coupon(CODES.paused, { status: "paused" });
  coupon(CODES.expired, { validTo: "now() - interval '1 day'" });
  coupon(CODES.exhausted, { max: 1 });
  coupon(CODES.otherPlan, { plan: "none" });
  // The exhausted campaign's one redemption belongs to another (synthetic) clinic.
  const [other] = psql(`insert into public.tenants (name) values ('Synthetic 14-04 brute holder ${tag}') returning id`);
  psql(
    `insert into billing_internal.coupon_redemptions (coupon_id, coupon_code_id, tenant_id, channel, status) ` +
      `select k.coupon_id, k.id, '${other}', 'checkout', 'applied' from billing_internal.coupon_codes k where k.code = '${CODES.exhausted}'`,
  );
}, 120_000);

afterAll(() => {
  const [open, gstin] = settings.split("|");
  psql(`update public.platform_settings set public_signup_open = ${open === "t"}, supplier_gstin = ${gstin ? `'${gstin}'` : "null"}`);
  for (const id of coupons) {
    psql(`delete from billing_internal.coupon_redemptions where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupon_codes where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupon_applicability where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupons where id = '${id}'`);
  }
  psql(`delete from public.tenants where name = 'Synthetic 14-04 brute holder ${tag}'`);
  for (const o of owners) {
    clearBucket("coupon.user", o.userId);
    clearBucket("coupon.tenant", o.tenantId);
  }
});

describe("enumeration: one refusal for every unusable code", () => {
  it("unknown, paused, expired, exhausted and other-plan codes answer the identical refusal; nothing is reserved", async () => {
    await awaitWindowRoom(900, 60);
    const owner = owners[0];
    const answers = [];
    for (const code of [`BFNONE${tag}`, CODES.paused, CODES.expired, CODES.exhausted, CODES.otherPlan]) {
      as(owner); // a fresh address per check: only the user budget (5) is spent
      answers.push(await validateCouponAction({ code }));
    }
    expect(answers).toEqual(Array(5).fill(UNIFORM));
    expect(reservations(owner.tenantId)).toBe("0");
  }, 120_000); // awaitWindowRoom(900, 60) may wait 60 s

  it("an existing-but-unusable code takes about as long as an unknown one (median gap under 150 ms)", async () => {
    const samples: Record<"unknown" | "exists", number[]> = { unknown: [], exists: [] };
    // Five owners, alternating, each within its own user budget; a fresh address for every call.
    for (let i = 0; i < 8; i++) {
      const kind = i % 2 === 0 ? "unknown" : "exists";
      const owner = owners[1 + (i % 4)];
      clearBucket("coupon.user", owner.userId);
      as(owner);
      const started = performance.now();
      const res = await validateCouponAction({ code: kind === "unknown" ? `BFT${i}${tag}` : CODES.exhausted });
      samples[kind].push(performance.now() - started);
      expect(res).toEqual(UNIFORM);
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    expect(Math.abs(median(samples.unknown) - median(samples.exists))).toBeLessThan(150);
    for (const o of owners) {
      clearBucket("coupon.user", o.userId);
      clearBucket("coupon.tenant", o.tenantId);
    }
  }, 60_000);
});

describe("the limiters trip at the documented thresholds", () => {
  it("coupon.ip: five owners on one address; the sixth check from that address is refused even for a valid code", async () => {
    await awaitWindowRoom(900, 60);
    const ip = uniqueSyntheticIp();
    for (let i = 0; i < 5; i++) {
      as(owners[i], ip);
      expect(await validateCouponAction({ code: CODES.good })).toMatchObject({ ok: true });
    }
    as(owners[5], ip);
    expect(await validateCouponAction({ code: CODES.good })).toEqual(UNIFORM);
    // Control: the same sixth owner from another address is allowed (it is the address budget that tripped).
    as(owners[5]);
    expect(await validateCouponAction({ code: CODES.good })).toMatchObject({ ok: true });
    for (const o of owners) {
      clearBucket("coupon.user", o.userId);
      clearBucket("coupon.tenant", o.tenantId);
    }
  }, 120_000); // awaitWindowRoom(900, 60) may wait 60 s

  it("coupon.user: one owner on six addresses; the sixth check is refused even for a valid code", async () => {
    await awaitWindowRoom(900, 60);
    const owner = owners[2];
    for (let i = 0; i < 5; i++) {
      as(owner);
      expect(await validateCouponAction({ code: CODES.good })).toMatchObject({ ok: true });
    }
    as(owner);
    expect(await validateCouponAction({ code: CODES.good })).toEqual(UNIFORM);
    clearBucket("coupon.user", owner.userId);
    clearBucket("coupon.tenant", owner.tenantId);
  }, 120_000); // awaitWindowRoom(900, 60) may wait 60 s

  it("coupon.tenant: with the clinic's 20 a day spent, a fresh user and address get the same uniform refusal", async () => {
    const owner = owners[3];
    fillBucket("coupon.tenant", owner.tenantId);
    try {
      as(owner);
      expect(await validateCouponAction({ code: CODES.good })).toEqual(UNIFORM);
    } finally {
      clearBucket("coupon.tenant", owner.tenantId);
      clearBucket("coupon.user", owner.userId);
    }
  }, 60_000);
});

describe("Start trial with a typed code", () => {
  it("an unusable code is refused with the same words and reserves nothing; the limiter applies to Start as well", async () => {
    await awaitWindowRoom(900, 60);
    const owner = owners[4];
    psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${owner.tenantId}', 'Synthetic Brute Clinic Pvt Ltd', '29') on conflict do nothing`);
    as(owner);
    expect(await startTrialCheckoutAction({ code: CODES.paused })).toEqual(UNIFORM);
    expect(reservations(owner.tenantId)).toBe("0");
    fillBucket("coupon.user", owner.userId);
    try {
      as(owner);
      expect(await startTrialCheckoutAction({ code: CODES.good })).toEqual(UNIFORM);
      expect(reservations(owner.tenantId)).toBe("0");
      expect(psql(`select coalesce(provider_subscription_id, '-') from public.tenant_subscriptions where tenant_id = '${owner.tenantId}'`)[0]).toBe("-");
    } finally {
      clearBucket("coupon.user", owner.userId);
      clearBucket("coupon.tenant", owner.tenantId);
    }
  }, 120_000); // awaitWindowRoom(900, 60) may wait 60 s
});

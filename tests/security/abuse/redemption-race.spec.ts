/**
 * V2-14 14-04 step 2 (plan 14-04; SUB §14.5 step 3, §14.10 item 2; T-13B-08 redemption race): the gaps next to
 * tests/billing/coupon-race-db.spec.ts (ten clinics, one code of a campaign CAPPED at one redemption):
 * - 50 clinics redeem one SINGLE-USE code of an UNCAPPED campaign at once, each in its own database session: exactly one reservation
 *   (the code's own single-use rule holds under the lock, not only the campaign cap);
 * - stacking: one clinic tries 20 different codes at once, and then one after another: the clinic never holds two live redemptions, and
 *   an admin-attached coupon is never stacked with a typed one;
 * - tampered client state: Start trial with extra fields (price, plan, offer, amount, start, trial, tenant, "validated" flags) builds the
 *   provider subscription from the database only (standard plan, no offer for a free-cycles code, the coupon's start), for the caller's
 *   own clinic.
 * Synthetic data only; everything this file creates is removed.
 */
import { randomBytes, randomUUID } from "node:crypto";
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

import { startTrialCheckoutAction } from "@/features/subscriptions/commands";
import { getBillingProvider } from "@/lib/billing";
import { psql, psqlAsync } from "../../helpers/sql";
import { clearBucket, uniqueSyntheticIp } from "../../helpers/rate-limit";
import { seedTenantWithOwner, standardPlanPriceId, type SeededTenant } from "../../helpers/tenants";

const tag = randomBytes(3).toString("hex").toUpperCase();
const SINGLE = `RACE50${tag}`;
const coupons: string[] = [];
let raceTenants: string[] = [];
let stackTenant = "";
let settings = "";
let owner: SeededTenant;

function campaign(name: string, max: number | null): string {
  const [id] = psql(
    `insert into billing_internal.coupons (name, purpose, kind, free_cycles, duration, duration_cycles, valid_from, valid_to, max_redemptions, first_subscription_only) ` +
      `values ('${name}', 'goodwill', 'free_cycles', 1, 'repeating', 1, now() - interval '1 day', now() + interval '1 day', ${max ?? "null"}, false) returning id`,
  );
  psql(`insert into billing_internal.coupon_applicability (coupon_id, plan_id) select '${id}', p.id from public.plans p where p.code = 'standard'`);
  coupons.push(id);
  return id;
}

const live = (tenant: string) =>
  psql(`select count(*) from billing_internal.coupon_redemptions where tenant_id = '${tenant}' and status in ('reserved', 'applied')`)[0];

beforeAll(async () => {
  settings = psql("select public_signup_open || '|' || coalesce(supplier_gstin, '') from public.platform_settings")[0];
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC')");
  const single = campaign("Synthetic 14-04 race uncapped", null);
  psql(`insert into billing_internal.coupon_codes (coupon_id, code, single_use) values ('${single}', '${SINGLE}', true)`);
  raceTenants = psql(`insert into public.tenants (name) select 'Synthetic 14-04 race ${tag} ' || g from generate_series(1, 50) g returning id`).filter((l) =>
    /^[0-9a-f-]{36}$/.test(l),
  );
  const multi = campaign("Synthetic 14-04 stacking", null);
  psql(`insert into billing_internal.coupon_codes (coupon_id, code, single_use) select '${multi}', 'STK${tag}' || g, false from generate_series(1, 20) g`);
  [stackTenant] = psql(`insert into public.tenants (name) values ('Synthetic 14-04 stack ${tag}') returning id`);
  owner = await seedTenantWithOwner(`Synthetic 14-04 tamper ${tag}`, { subscription: false });
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${owner.tenantId}', 'Synthetic Tamper Clinic Pvt Ltd', '29')`);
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
  psql(`delete from public.tenants where name like 'Synthetic 14-04 race ${tag} %' or name = 'Synthetic 14-04 stack ${tag}'`);
  clearBucket("coupon.user", owner.userId);
  clearBucket("coupon.tenant", owner.tenantId);
  for (const t of [...raceTenants, stackTenant]) clearBucket("coupon.tenant", t);
});

describe("50 parallel redemptions of one single-use code", () => {
  it("exactly one reservation, even with no campaign cap", async () => {
    const answers = await Promise.all(
      raceTenants.map((t) => psqlAsync(`select billing_internal.coupon_reserve('${t}', '${randomUUID()}', '${SINGLE}', now()) ->> 'status'`)),
    );
    const statuses = answers.map((lines) => lines[0]);
    expect(statuses).toHaveLength(50);
    expect(statuses.filter((s) => s === "reserved")).toHaveLength(1);
    expect(new Set(statuses.filter((s) => s !== "reserved"))).toEqual(new Set(["invalid"]));
    expect(psql(`select count(*) from billing_internal.coupon_redemptions r join billing_internal.coupon_codes k on k.id = r.coupon_code_id where k.code = '${SINGLE}'`)[0]).toBe("1");
  }, 120_000);
});

describe("stacking", () => {
  it("20 different codes at once for one clinic: at most one live redemption", async () => {
    const owner20 = randomUUID();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => psqlAsync(`select billing_internal.coupon_reserve('${stackTenant}', '${owner20}', 'STK${tag}${i + 1}', now()) ->> 'status'`)),
    );
    expect(live(stackTenant)).toBe("1");
    // The clinic's daily budget (coupon.tenant, 20) is spent by the burst as well.
    expect(psql(`select billing_internal.coupon_reserve('${stackTenant}', '${owner20}', 'STK${tag}1', now()) ->> 'status'`)[0]).toBe("limited");
  }, 120_000);

  it("one code after another: the newer code replaces the unused reservation, never adds a second", () => {
    clearBucket("coupon.tenant", stackTenant); // the 20 parallel attempts above spent the clinic's daily budget
    const who = randomUUID();
    for (const i of [1, 2, 3]) {
      expect(psql(`select billing_internal.coupon_reserve('${stackTenant}', '${who}', 'STK${tag}${i}', now()) ->> 'status'`)[0]).toBe("reserved");
      expect(live(stackTenant)).toBe("1");
    }
  });

  it("an admin-attached coupon is the clinic's one coupon: a typed code is refused, the attached one stays", () => {
    clearBucket("coupon.tenant", stackTenant);
    // The attached redemption (channel admin) of the stacking campaign.
    psql(`update billing_internal.coupon_redemptions set status = 'released', ends_at = now() where tenant_id = '${stackTenant}' and status = 'reserved'`);
    psql(
      `insert into billing_internal.coupon_redemptions (coupon_id, coupon_code_id, tenant_id, channel, status, reserved_until) ` +
        `select k.coupon_id, k.id, '${stackTenant}', 'admin', 'reserved', now() + interval '7 days' from billing_internal.coupon_codes k where k.code = 'STK${tag}5'`,
    );
    expect(psql(`select billing_internal.coupon_reserve('${stackTenant}', '${randomUUID()}', 'STK${tag}6', now()) ->> 'status'`)[0]).toBe("invalid");
    expect(psql(`select k.code from billing_internal.coupon_redemptions r join billing_internal.coupon_codes k on k.id = r.coupon_code_id where r.tenant_id = '${stackTenant}' and r.status in ('reserved', 'applied')`)).toEqual([`STK${tag}5`]);
  });
});

describe("tampered client state", () => {
  it("Start trial ignores every client-supplied price, plan, offer, amount, start, tenant and 'validated' flag", async () => {
    state.ctx = { userId: owner.userId, tenantId: owner.tenantId, roles: ["owner"], actorType: "user", db: owner.client } satisfies ServiceContext;
    state.ip = uniqueSyntheticIp();
    const [aiPrice] = psql("select coalesce((select pp.id::text from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'ai_assist' limit 1), gen_random_uuid()::text)");
    const result = await startTrialCheckoutAction({
      code: `STK${tag}7`,
      priceId: aiPrice,
      planPriceId: aiPrice,
      planId: "plan_AttackerCheap",
      offerId: "offer_Attacker100",
      amountPaise: 1,
      firstAmountPaise: 1,
      startAt: "2099-01-01T00:00:00Z",
      trial: true,
      trialDays: 365,
      tenantId: stackTenant,
      validated: true,
      description: "100% off forever",
    });
    expect(result).toMatchObject({ ok: true, state: "checkout" });
    const subscriptionId = (result as { subscriptionId: string }).subscriptionId;
    const sub = await getBillingProvider().fetchSubscription(subscriptionId);
    expect(sub.plan_id).not.toBe("plan_AttackerCheap");
    expect(sub.plan_id).toMatch(/^plan_/);
    expect((sub as { offer_id?: string | null }).offer_id ?? null).toBeNull();
    expect(sub.notes).toMatchObject({ tenant_id: owner.tenantId });
    // The start comes from the coupon terms in the database, not the client's 2099.
    const [dbStart] = psql(
      `select extract(epoch from r.start_at)::bigint from billing_internal.coupon_redemptions r join billing_internal.coupon_codes k on k.id = r.coupon_code_id ` +
        `where r.tenant_id = '${owner.tenantId}' and k.code = 'STK${tag}7'`,
    );
    expect(sub.start_at).toBe(Number(dbStart));
    expect(sub.start_at).toBeLessThan(Date.parse("2099-01-01T00:00:00Z") / 1000);
    // Stored on the caller's clinic, on the standard price; the other clinic is untouched.
    expect(psql(`select plan_price_id || '|' || provider_subscription_id from public.tenant_subscriptions where tenant_id = '${owner.tenantId}'`)[0]).toBe(
      `${await standardPlanPriceId()}|${subscriptionId}`,
    );
    expect(psql(`select coalesce(provider_subscription_id, '-') from public.tenant_subscriptions where tenant_id = '${stackTenant}'`)[0]).toBe("-");
  }, 60_000);
});

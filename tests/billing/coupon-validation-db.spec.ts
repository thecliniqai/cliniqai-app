/**
 * V2-13b 13B-06 (SUB §14.5 step 2, §14.10 item 1; T-13B-08): `validateCouponAction` against the local stack, with the owner's real
 * session client (the limiter's `user` key comes from it) and a fixed client address:
 * - a valid code → the description and first debit from the database (nothing reserved);
 * - an unknown code, a paused campaign's code and a malformed input all answer the same "This code can't be used";
 * - a code this owner already redeemed → "You have already used this offer" (only to that owner);
 * - the sixth check inside 15 minutes is refused by the limiter with the same uniform message, even for a valid code;
 * - the clinic's daily budget (20, `coupon.tenant`, spent inside billing_internal.coupon_preview) answers `limited`.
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

import { validateCouponAction } from "@/features/subscriptions/commands";
import { en } from "@/messages/en";
import { psql } from "../helpers/sql";
import { awaitWindowRoom, uniqueSyntheticIp } from "../helpers/rate-limit";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const UNIFORM = en.subscription.coupon.invalid;
const tag = randomBytes(3).toString("hex").toUpperCase();
const GOOD = `GOOD${tag}`;
const PAUSED = `PAUSE${tag}`;
const USED = `USED${tag}`;
let owner: SeededTenant;
let settings = "";
const coupons: string[] = [];

function coupon(status: string): string {
  const [id] = psql(
    `insert into billing_internal.coupons (name, purpose, kind, free_cycles, duration, duration_cycles, valid_from, valid_to, status, first_subscription_only) ` +
      `values ('Synthetic validation ${status}', 'marketing', 'free_cycles', 2, 'repeating', 2, now() - interval '1 day', now() + interval '30 days', '${status}', false) returning id`,
  );
  psql(`insert into billing_internal.coupon_applicability (coupon_id, plan_id) select '${id}', p.id from public.plans p where p.code = 'standard'`);
  coupons.push(id);
  return id;
}

beforeAll(async () => {
  owner = await seedTenantWithOwner(`Synthetic 13B-06 validation ${tag}`, { subscription: false });
  state.ctx = { userId: owner.userId, tenantId: owner.tenantId, roles: ["owner"], actorType: "user", db: owner.client } satisfies ServiceContext;
  state.ip = uniqueSyntheticIp();
  settings = psql("select public_signup_open || '|' || coalesce(supplier_gstin, '') from public.platform_settings")[0];
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC')");
  const active = coupon("active");
  const paused = coupon("paused");
  const redeemed = coupon("active");
  psql(`insert into billing_internal.coupon_codes (coupon_id, code, single_use) values ('${active}', '${GOOD}', false), ('${paused}', '${PAUSED}', true), ('${redeemed}', '${USED}', false)`);
  // This owner already redeemed the campaign on an earlier clinic (ended).
  const [other] = psql(`insert into public.tenants (name) values ('Synthetic 13B-06 validation old ${tag}') returning id`);
  psql(
    `insert into billing_internal.coupon_redemptions (coupon_id, coupon_code_id, tenant_id, owner_user_id, channel, status) ` +
      `select '${redeemed}', k.id, '${other}', '${owner.userId}', 'checkout', 'ended' from billing_internal.coupon_codes k where k.code = '${USED}'`,
  );
}, 60_000);

afterAll(() => {
  const [open, gstin] = settings.split("|");
  psql(`update public.platform_settings set public_signup_open = ${open === "t"}, supplier_gstin = ${gstin ? `'${gstin}'` : "null"}`);
  for (const id of coupons) {
    psql(`delete from billing_internal.coupon_redemptions where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupon_codes where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupon_applicability where coupon_id = '${id}'`);
    psql(`delete from billing_internal.coupons where id = '${id}'`);
  }
  psql(`delete from public.tenants where name = 'Synthetic 13B-06 validation old ${tag}'`);
});

describe("validateCouponAction", () => {
  it("valid, unknown, paused, malformed, already used, then the limiter (one 15-minute window)", async () => {
    await awaitWindowRoom(900, 60);

    const ok = await validateCouponAction({ code: GOOD.toLowerCase() });
    expect(ok).toMatchObject({ ok: true });
    expect(ok.ok && ok.description).toMatch(/^2 free months after your trial\. First debit ₹1,768\.82 on .+, then ₹1,499 \+ GST per month\. Cancel anytime\.$/);
    expect(psql(`select count(*) from billing_internal.coupon_redemptions r join billing_internal.coupon_codes k on k.id = r.coupon_code_id where k.code = '${GOOD}'`)[0]).toBe("0");

    expect(await validateCouponAction({ code: `NOPE${tag}` })).toEqual({ ok: false, message: UNIFORM });
    expect(await validateCouponAction({ code: PAUSED })).toEqual({ ok: false, message: UNIFORM });
    expect(await validateCouponAction({ code: "x'; select 1" })).toEqual({ ok: false, message: UNIFORM });
    expect(await validateCouponAction({ code: USED })).toEqual({ ok: false, message: en.subscription.coupon.already_used });

    // The malformed input was refused before the limiter: this is the fifth counted check, the sixth is limited.
    expect(await validateCouponAction({ code: GOOD })).toMatchObject({ ok: true });
    expect(await validateCouponAction({ code: GOOD })).toEqual({ ok: false, message: UNIFORM });
  }, 120_000); // awaitWindowRoom(900, 60) may wait 60 s

  it("the clinic's daily budget: the 21st preview of the day answers limited", () => {
    const answers = psql(
      `select billing_internal.coupon_preview('${owner.tenantId}', '${owner.userId}', '${GOOD}', now()) ->> 'status' from generate_series(1, 21)`,
    );
    // Earlier checks of this file already spent part of today's 20.
    expect(answers.at(-1)).toBe("limited");
    expect(answers.filter((a) => a === "limited").length).toBeGreaterThanOrEqual(1);
  });
});

/**
 * V2-13b 13B-06 (SUB §14.10 item 2; T-13B-08, High: redemption race): ten clinics start their checkout with the same single-use code of
 * a campaign capped at one redemption, each in its own database session at once. Exactly one reservation is made; the other nine are
 * refused with the uniform `invalid`. The coupon and code rows are locked before the caps are counted (billing_internal.coupon_reserve),
 * so every reservation committed first is counted. Fails without the lock (13B-NOTES: both, and more, apply).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { psql, psqlAsync } from "../helpers/sql";

const N = 10;
const tag = randomBytes(3).toString("hex").toUpperCase();
const CODE = `RACE${tag}`;
let couponId = "";
let tenants: string[] = [];

beforeAll(() => {
  [couponId] = psql(
    `insert into billing_internal.coupons (name, purpose, kind, free_cycles, duration, duration_cycles, valid_from, valid_to, max_redemptions, first_subscription_only) ` +
      `values ('Synthetic race', 'goodwill', 'free_cycles', 1, 'repeating', 1, now() - interval '1 day', now() + interval '1 day', 1, false) returning id`,
  );
  psql(`insert into billing_internal.coupon_applicability (coupon_id, plan_id) select '${couponId}', p.id from public.plans p where p.code = 'standard'`);
  psql(`insert into billing_internal.coupon_codes (coupon_id, code, single_use) values ('${couponId}', '${CODE}', true)`);
  tenants = psql(
    `insert into public.tenants (name) select 'Synthetic 13B-06 race ${tag} ' || g from generate_series(1, ${N}) g returning id`,
  ).filter((line) => /^[0-9a-f-]{36}$/.test(line));
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC')");
});

afterAll(() => {
  psql(`delete from billing_internal.coupon_redemptions where coupon_id = '${couponId}'`);
  psql(`delete from public.tenants where name like 'Synthetic 13B-06 race ${tag} %'`);
  psql(`delete from billing_internal.coupon_codes where coupon_id = '${couponId}'`);
  psql(`delete from billing_internal.coupon_applicability where coupon_id = '${couponId}'`);
  psql(`delete from billing_internal.coupons where id = '${couponId}'`);
});

describe("one single-use code, ten parallel checkouts", () => {
  it("exactly one reservation; the caps count it under the row locks", async () => {
    const answers = await Promise.all(
      tenants.map((t) => psqlAsync(`select billing_internal.coupon_reserve('${t}', '${randomUUID()}', '${CODE}', now()) ->> 'status'`)),
    );
    const statuses = answers.map((lines) => lines[0]);
    expect(statuses.filter((s) => s === "reserved")).toHaveLength(1);
    expect(statuses.filter((s) => s === "invalid")).toHaveLength(N - 1);
    expect(psql(`select count(*) from billing_internal.coupon_redemptions where coupon_id = '${couponId}' and status = 'reserved'`)[0]).toBe("1");
  }, 60_000);
});

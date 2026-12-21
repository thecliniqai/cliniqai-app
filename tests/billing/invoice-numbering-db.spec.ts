/**
 * V2-13b 13B-04 (T-13B-07): 50 captured charges recorded in parallel, each in its own database session, get 50 distinct invoice
 * numbers with no gap: the (fy, series) sequence row is locked inside each issuing transaction. A far-future FY keeps the run's
 * numbers apart from every other test's. Fails without the row lock (13B-NOTES: the lock removed → duplicates).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql, psqlAsync } from "../helpers/sql";

const N = 50;
const FY_YEAR = 2091;
let tenantId = "";
const subId = `sub_T13b04N${randomBytes(4).toString("hex")}`;

beforeAll(async () => {
  const admin = getAdminClient();
  const { data, error } = await admin.from("tenants").insert({ name: "Synthetic 13B-04 numbering" }).select("id").single();
  if (error) throw error;
  tenantId = (data as { id: string }).id;
  psql(
    `update public.tenant_subscriptions set status = 'active', trial_start = now() - interval '40 days', trial_end = now() - interval '26 days', ` +
      `trial_consumed = true, provider_subscription_id = '${subId}', current_period_start = now() - interval '1 day', ` +
      `current_period_end = now() + interval '29 days', access_ends_at = now() + interval '30 days', ` +
      `plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard' limit 1) ` +
      `where tenant_id = '${tenantId}'`,
  );
});

afterAll(() => {
  psql(`delete from billing_internal.saas_invoice_sequences where fy = '${FY_YEAR}-${String((FY_YEAR + 1) % 100).padStart(2, "0")}'`);
});

describe("gapless invoice numbering under 50 parallel issues", () => {
  it("50 sessions → numbers 000001..000050 of the FY, each once", async () => {
    const at = `${FY_YEAR}-06-01 10:00+05:30`;
    const calls = Array.from({ length: N }, (_, i) => {
      const pay = JSON.stringify({ id: `pay_N${randomBytes(6).toString("hex")}${i}`, status: "captured", amount_paise: 176882, at });
      return psqlAsync(
        `select billing_internal.record_payment('${tenantId}', '${pay}'::jsonb, '${subId}', 'upi', now()) ->> 'invoice_number'`,
      );
    });
    const numbers = (await Promise.all(calls)).map((lines) => lines[0]);
    const fy = `${FY_YEAR}-${String((FY_YEAR + 1) % 100).padStart(2, "0")}`;
    expect(new Set(numbers).size).toBe(N);
    expect([...numbers].sort()).toEqual(Array.from({ length: N }, (_, i) => `CQ/${fy}/${String(i + 1).padStart(6, "0")}`));
  }, 120_000);
});

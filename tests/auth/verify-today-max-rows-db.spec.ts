/**
 * V2-14 14-03 (lane B5), inherited item 09B "Today `max_rows = 1000` truncation": PostgREST caps a row-set answer at
 * `[api] max_rows` (1000, supabase/config.toml) without an error, which cut the Today board silently above 1000 visits a
 * day while it was a PostgREST select (09B-NOTES). Since 09E-06 the board is ONE `public.today_board` call that answers a
 * single jsonb value, which `max_rows` does not cap. This spec proves it end to end: a clinic day with more than 1000
 * visits comes back whole through `getTodayBoard` on the owner's own JWT client. Local stack; synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { getTodayBoard } from "@/features/today/queries";
import { psql } from "../helpers/sql";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";

const VISITS = 1_050;

describe("14-03 09B: the Today board above PostgREST's max_rows (local stack)", () => {
  let owner: SeededTenant;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Today Max Rows ${randomUUID().slice(0, 6)}`);
    const { data: patient, error } = await getAdminClient()
      .from("patients")
      .insert({ tenant_id: owner.tenantId, full_name: "Synthetic Max Rows Patient", phone: "+919000008813", created_by: owner.userId })
      .select("id")
      .single();
    if (error || !patient) throw new Error(`patient seed failed: ${error?.code}`);
    // Walk-ins waiting today (no slot, so the exclusion constraint does not apply), in one statement.
    const [inserted] = psql(
      `with v as (insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, status, created_by) ` +
        `select '${owner.tenantId}', '${patient.id}', '${owner.userId}', 'walk_in', 'waiting', '${owner.userId}' ` +
        `from generate_series(1, ${VISITS}) returning 1) select count(*) from v`,
    );
    expect(inserted).toBe(String(VISITS));
  }, 120_000);

  it("precondition: a plain row-set read of the same day IS cut at 1000 rows without an error (the cap is live)", async () => {
    const { data, error } = await owner.client.from("visits").select("id").eq("tenant_id", owner.tenantId);
    expect(error).toBeNull();
    expect(data).toHaveLength(1000);
  });

  it(`a day of ${VISITS} visits comes back whole (no silent truncation at 1000)`, async () => {
    const board = await getTodayBoard(ctxFor(owner));
    expect(board.ok).toBe(true);
    if (!board.ok) return;
    expect(board.board.rows).toHaveLength(VISITS);
  }, 60_000);
});

/**
 * V2-14 14-03 (lane B5), inherited item 08 triage S-11: column grants on the queue token timestamps. Local stack, a
 * receptionist's own JWT client; synthetic data only.
 *
 * `authenticated` still holds UPDATE on `queue_tokens (priority, called_at, completed_at)`, and the RLS update rule lets any
 * `appointments:edit` member of the clinic through. Every app writer of those columns is a definer command
 * (`start_consultation`, `complete_visit`, the priority command), so the grant only serves a direct PostgREST write that
 * skips the commands' audit and skews the Today board and Smart Assist's consult-time average (it reads `called_at`).
 *
 * - Verified: a member of another clinic cannot touch the row (RLS).
 * - SEC-14-023 (Low, Open, needs SQL: routed to the lead): a receptionist rewrites `called_at` / `completed_at` / `priority`
 *   directly. The skipped case is the acceptance test of the fix (revoke the column grants, or a write-once guard).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { psql } from "../helpers/sql";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

describe("14-03 S-11: queue token timestamps are written only by the commands (local stack)", () => {
  let owner: SeededTenant;
  let receptionist: SeededTenant;
  let outsider: SeededTenant;
  let tokenId = "";

  beforeAll(async () => {
    const admin = getAdminClient();
    owner = await seedTenantWithOwner(`Synthetic S11 Clinic ${randomUUID().slice(0, 6)}`);
    receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
    outsider = await seedTenantWithOwner(`Synthetic S11 Other ${randomUUID().slice(0, 6)}`);
    const { data: patient, error: pErr } = await admin
      .from("patients")
      .insert({ tenant_id: owner.tenantId, full_name: "Synthetic S11 Patient", phone: "+919000008814", created_by: owner.userId })
      .select("id")
      .single();
    if (pErr || !patient) throw new Error(`patient seed failed: ${pErr?.code}`);
    const { data: visit, error: vErr } = await admin
      .from("visits")
      .insert({ tenant_id: owner.tenantId, patient_id: patient.id, doctor_id: owner.userId, origin_type: "walk_in", status: "waiting", created_by: owner.userId })
      .select("id")
      .single();
    if (vErr || !visit) throw new Error(`visit seed failed: ${vErr?.code}`);
    tokenId = psql(
      `insert into public.queue_tokens (tenant_id, visit_id, date, token_number) values ('${owner.tenantId}', '${visit.id}', current_date, 901) returning id`,
    )[0]!;
  }, 60_000);

  it("a member of another clinic cannot rewrite the token (RLS)", async () => {
    const { data } = await outsider.client.from("queue_tokens").update({ called_at: new Date().toISOString() }).eq("id", tokenId).select("id");
    expect(data ?? []).toHaveLength(0);
    expect(psql(`select coalesce(called_at::text, 'null') from public.queue_tokens where id = '${tokenId}'`)).toEqual(["null"]);
  });

  // SEC-14-023 (Low): fixed in 000201 (commit 1600a7ef): UPDATE (priority, called_at, completed_at) revoked from authenticated.
  // Before the fix the receptionist's direct UPDATE was accepted and stamped the row without audit (see 14-B5-NOTES.md).
  it("SEC-14-023: a receptionist cannot write called_at / completed_at / priority directly", async () => {
    const forged = { called_at: "2020-01-01T00:00:00Z", completed_at: "2020-01-01T00:01:00Z", priority: "vip" };
    const { data } = await receptionist.client.from("queue_tokens").update(forged).eq("id", tokenId).select("id");
    expect(data ?? []).toHaveLength(0);
    expect(psql(`select coalesce(called_at::text, 'null') || '|' || priority from public.queue_tokens where id = '${tokenId}'`)).toEqual(["null|normal"]);
  });
});

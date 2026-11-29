/**
 * V2-11 11-03 (D-6, D-7; migration 000153): the staff lifecycle service on the real local stack.
 *   - suspend_member, reactivate_member and transfer_ownership are V2-07 commands (catalog);
 *   - an admin suspends a receptionist: the receptionist's own client then reads no patient and the service context's tenant read answers nothing;
 *     reactivate restores it; a replay by request id writes one audit row; a receptionist cannot suspend;
 *   - readTeamPage lists the suspended member with their status and never another clinic's member;
 *   - transferOwnership: only an owner, only to an active admin; step down leaves the old owner an admin.
 * Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { readTeamPage, reactivateStaff, suspendStaff, transferOwnership } from "@/features/staff/service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { expectCommandCatalog } from "../helpers/command-catalog";
import { getAdminClient } from "../helpers/supabase-admin";

const admin = getAdminClient();
let a: SeededTenant;
let b: SeededTenant;
let adminA: SeededTenant;
let recep: SeededTenant;

async function membershipId(t: SeededTenant): Promise<string> {
  const { data } = await admin.from("memberships").select("id").eq("tenant_id", t.tenantId).eq("user_id", t.userId).single().throwOnError();
  return (data as { id: string }).id;
}

async function patientsVisible(t: SeededTenant): Promise<number> {
  const { data } = await t.client.from("patients").select("id").eq("tenant_id", t.tenantId);
  return data?.length ?? 0;
}

beforeAll(async () => {
  a = await seedTenantWithOwner("CI Staff Lifecycle A");
  b = await seedTenantWithOwner("CI Staff Lifecycle B");
  adminA = await addMemberToTenant(a.tenantId, "admin");
  recep = await addMemberToTenant(a.tenantId, "receptionist");
  await admin.from("patients").insert({ tenant_id: a.tenantId, full_name: "Synthetic Lifecycle Patient", phone: "+919000011301", created_by: a.userId }).throwOnError();
}, 120_000);

describe("catalog", () => {
  it("the three commands are DEFINER with pinned settings, EXECUTE for authenticated only and a required request id", () => {
    expectCommandCatalog({ signature: "public.suspend_member(uuid, uuid, uuid)", definer: true });
    expectCommandCatalog({ signature: "public.reactivate_member(uuid, uuid, uuid)", definer: true });
    expectCommandCatalog({ signature: "public.transfer_ownership(uuid, uuid, boolean, uuid)", definer: true });
  });
});

describe("suspend and reactivate", () => {
  it("an admin suspends a receptionist (their reads stop), the replay is one audit row, reactivate restores access", async () => {
    const target = await membershipId(recep);
    expect(await patientsVisible(recep)).toBe(1);

    const denied = await suspendStaff(ctxFor(recep), await membershipId(adminA), randomUUID());
    expect(denied.ok ? null : denied.error.code).toBe("FORBIDDEN");

    const req = randomUUID();
    const first = await suspendStaff(ctxFor(adminA), target, req);
    expect(first).toMatchObject({ ok: true, value: { membershipId: target, status: "suspended" } });
    const replay = await suspendStaff(ctxFor(adminA), target, req);
    expect(replay.ok).toBe(true);
    const { count } = await admin.from("audit_logs").select("id", { count: "exact", head: true }).eq("action", "staff.suspended").eq("entity_id", target);
    expect(count).toBe(1);
    const again = await suspendStaff(ctxFor(adminA), target, randomUUID());
    expect(again.ok ? null : again.error.reason).toBe("MEMBER_NOT_ACTIVE");

    // The receptionist's JWT is still valid; RLS reads only active memberships.
    expect(await patientsVisible(recep)).toBe(0);

    const team = await readTeamPage(ctxFor(a));
    expect(team.ok).toBe(true);
    const row = team.ok ? team.value.members.find((m) => m.id === target) : undefined;
    expect(row).toMatchObject({ status: "suspended", role: "receptionist", email: recep.userEmail });
    expect(team.ok && team.value.members.some((m) => m.user_id === b.userId)).toBe(false);

    const back = await reactivateStaff(ctxFor(adminA), target, randomUUID());
    expect(back).toMatchObject({ ok: true, value: { status: "active" } });
    expect(await patientsVisible(recep)).toBe(1);
  });

  it("another clinic's membership is not found; a receptionist gets no team page", async () => {
    const res = await suspendStaff(ctxFor(a), await membershipId(b), randomUUID());
    expect(res.ok ? null : res.error.code).toBe("NOT_FOUND");
    const team = await readTeamPage(ctxFor(recep));
    expect(team.ok ? null : team.error.code).toBe("FORBIDDEN");
  });
});

describe("transfer ownership", () => {
  it("only an owner, only to an active admin; step down makes the old owner an admin", async () => {
    const byAdmin = await transferOwnership(ctxFor(adminA), { membershipId: await membershipId(adminA), stepDown: false }, randomUUID());
    expect(byAdmin.ok ? null : byAdmin.error.code).toBe("FORBIDDEN");
    const toRecep = await transferOwnership(ctxFor(a), { membershipId: await membershipId(recep), stepDown: false }, randomUUID());
    expect(toRecep.ok ? null : toRecep.error.reason).toBe("TRANSFER_TARGET_INVALID");

    const done = await transferOwnership(ctxFor(a), { membershipId: await membershipId(adminA), stepDown: true }, randomUUID());
    expect(done).toMatchObject({ ok: true, value: { callerRole: "admin" } });
    const { data } = await admin.from("memberships").select("user_id, role").eq("tenant_id", a.tenantId).in("user_id", [a.userId, adminA.userId]);
    const roles = Object.fromEntries((data ?? []).map((r: { user_id: string; role: string }) => [r.user_id, r.role]));
    expect(roles).toEqual({ [a.userId]: "admin", [adminA.userId]: "owner" });
    const { count } = await admin.from("audit_logs").select("id", { count: "exact", head: true }).eq("action", "staff.owner_transferred").eq("tenant_id", a.tenantId);
    expect(count).toBe(1);
  });
});

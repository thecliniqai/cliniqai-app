/**
 * CLQ-19 (migration 000199; PO decisions 2026-12-11): more than one role per staff member, server lane, on the real local stack.
 *   - setMemberRoles (the role editor's action) through each member's own JWT client: owner or admin only; the set is stored in
 *     the fixed order, audited (staff.member.roles_changed) and replayable by request id; owner is never set here and an owner row is
 *     never edited (OWNER_VIA_TRANSFER); a stale editor gets STALE_ROLES; the last admin cannot drop their own admin role (LAST_ADMIN);
 *     removing doctor answers the upcoming bookings left in place (D6);
 *   - permissions are the union (D11): after receptionist + nurse, the member's context holds billing:collect AND vitals:edit, and the
 *     database agrees (has_permission through the member's own session);
 *   - the doctor directories offer anyone holding doctor (admin + doctor), never the admin role alone;
 *   - inviteStaff takes a role list (owner refused) and the invitation stores every role.
 * Synthetic data only (seeded clinics, @example addresses, run teardown).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { seedBookedVisit, seedPatient } from "../helpers/front-desk-commands";
import { psql } from "../helpers/sql";

// vi.mock is hoisted above the imports below: every action resolves its session through the mocked user client.
const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => state.client };
});

import { inviteStaff, setMemberRoles } from "@/features/staff/actions";
import { getTenantDoctorDirectory, getTenantStaffDirectory, readTeamPage } from "@/features/staff/service";
import { getActiveClinicDoctors } from "@/features/visits/service";
import { getActiveMembership } from "@/lib/auth/tenant";
import { hasPerm, type RoleSet } from "@/lib/permissions";

const admin = getAdminClient();
let clinic: SeededTenant;
let other: SeededTenant;
let adminA: SeededTenant;
let recep: SeededTenant;
let doc: SeededTenant;
let nurse: SeededTenant;

async function membershipId(t: SeededTenant, tenantId = t.tenantId): Promise<string> {
  const { data } = await admin.from("memberships").select("id").eq("tenant_id", tenantId).eq("user_id", t.userId).single().throwOnError();
  return (data as { id: string }).id;
}

function storedRoles(t: SeededTenant): string {
  return psql(`select array_to_string(roles, ',') || '|' || role from public.memberships where tenant_id = '${t.tenantId}' and user_id = '${t.userId}'`)[0]!;
}

function as(t: SeededTenant): void {
  state.client = t.client;
}

beforeAll(async () => {
  clinic = await seedTenantWithOwner("CI CLQ-19 Multi Role");
  other = await seedTenantWithOwner("CI CLQ-19 Other Clinic");
  adminA = await addMemberToTenant(clinic.tenantId, "admin");
  recep = await addMemberToTenant(clinic.tenantId, "receptionist");
  doc = await addMemberToTenant(clinic.tenantId, "doctor");
  nurse = await addMemberToTenant(clinic.tenantId, "nurse");
}, 180_000);

describe("setMemberRoles: who may change roles, and the stored outcome", () => {
  it("an admin gives a receptionist the nurse role: stored in the fixed order, audited once, replayable; the union is in force", async () => {
    const target = await membershipId(recep);
    as(adminA);
    const req = randomUUID();
    const result = await setMemberRoles({ membershipId: target, roles: ["receptionist", "nurse"], expectedRoles: ["receptionist"] }, req);
    expect(result).toMatchObject({ ok: true, value: { membershipId: target, userId: recep.userId, roles: ["nurse", "receptionist"], added: ["nurse"], removed: [], futureVisits: 0, changed: true } });
    // D12: the derived single role is the highest of the set.
    expect(storedRoles(recep)).toBe("nurse,receptionist|nurse");

    const replay = await setMemberRoles({ membershipId: target, roles: ["receptionist", "nurse"], expectedRoles: ["receptionist"] }, req);
    expect(replay.ok).toBe(true);
    const { data: audits } = await admin.from("audit_logs").select("metadata").eq("action", "staff.member.roles_changed").eq("entity_id", target);
    expect(audits).toHaveLength(1);
    expect((audits as Array<{ metadata: Record<string, unknown> }>)[0]!.metadata).toMatchObject({
      target_user_id: recep.userId,
      from_roles: ["receptionist"],
      to_roles: ["nurse", "receptionist"],
      added: ["nurse"],
      removed: [],
    });

    // D11: the member's own context (read from the database) carries both roles, and the union holds both duties.
    as(recep);
    const membership = await getActiveMembership(undefined, { fromDatabase: true });
    expect(membership.roles).toEqual(["nurse", "receptionist"]);
    expect(hasPerm(membership.roles, "billing:collect") && hasPerm(membership.roles, "vitals:edit")).toBe(true);
    // The database decides the same through the member's own session.
    for (const perm of ["billing:collect", "vitals:edit"]) {
      const { data, error } = await recep.client.rpc("has_permission", { p_tenant: clinic.tenantId, p_perm: perm });
      expect(error).toBeNull();
      expect(data, perm).toBe(true);
    }
  });

  it("an owner may add and remove admin (no recent-auth step, PO D4)", async () => {
    const target = await membershipId(nurse);
    as(clinic);
    const up = await setMemberRoles({ membershipId: target, roles: ["admin", "nurse"], expectedRoles: ["nurse"] }, randomUUID());
    expect(up).toMatchObject({ ok: true, value: { roles: ["admin", "nurse"], added: ["admin"] } });
    expect(storedRoles(nurse)).toBe("admin,nurse|admin");
    const down = await setMemberRoles({ membershipId: target, roles: ["nurse"], expectedRoles: ["admin", "nurse"] }, randomUUID());
    expect(down).toMatchObject({ ok: true, value: { roles: ["nurse"], removed: ["admin"] } });
  });

  it("a receptionist or doctor is refused before the database; a member of another clinic is not found", async () => {
    const target = await membershipId(nurse);
    as(doc);
    const byDoctor = await setMemberRoles({ membershipId: target, roles: ["nurse", "doctor"], expectedRoles: ["nurse"] }, randomUUID());
    expect(byDoctor.ok ? null : byDoctor.error.code).toBe("FORBIDDEN");
    as(other);
    const crossClinic = await setMemberRoles({ membershipId: target, roles: ["nurse", "doctor"], expectedRoles: ["nurse"] }, randomUUID());
    expect(crossClinic.ok ? null : crossClinic.error.code).toBe("NOT_FOUND");
    expect(storedRoles(nurse)).toBe("nurse|nurse");
  });

  it("owner is never set or edited here (OWNER_VIA_TRANSFER); an empty or unknown set is refused", async () => {
    as(adminA);
    const target = await membershipId(doc);
    const giveOwner = await setMemberRoles({ membershipId: target, roles: ["owner"] as never, expectedRoles: ["doctor"] }, randomUUID());
    expect(giveOwner.ok ? null : [giveOwner.error.code, giveOwner.error.reason]).toEqual(["VALIDATION_FAILED", "OWNER_VIA_TRANSFER"]);
    const ownerRow = await setMemberRoles({ membershipId: await membershipId(clinic), roles: ["admin"], expectedRoles: ["admin"] }, randomUUID());
    expect(ownerRow.ok ? null : [ownerRow.error.code, ownerRow.error.reason]).toEqual(["VALIDATION_FAILED", "OWNER_VIA_TRANSFER"]);
    expect(ownerRow.ok ? "" : ownerRow.error.message).toContain("Make owner");
    const empty = await setMemberRoles({ membershipId: target, roles: [], expectedRoles: ["doctor"] }, randomUUID());
    expect(empty.ok ? null : [empty.error.code, empty.error.message]).toEqual(["VALIDATION_FAILED", "Choose at least one role."]);
    const unknown = await setMemberRoles({ membershipId: target, roles: ["superuser"] as never, expectedRoles: ["doctor"] }, randomUUID());
    expect(unknown.ok).toBe(false);
    expect(storedRoles(doc)).toBe("doctor|doctor");
  });

  it("a stale editor (the set changed on another device) gets STALE_ROLES and writes nothing", async () => {
    as(adminA);
    const target = await membershipId(doc);
    const stale = await setMemberRoles({ membershipId: target, roles: ["doctor", "receptionist"], expectedRoles: ["nurse"] }, randomUUID());
    expect(stale.ok ? null : [stale.error.code, stale.error.reason]).toEqual(["CONFLICT", "STALE_ROLES"]);
    expect(storedRoles(doc)).toBe("doctor|doctor");
  });

  it("the clinic's only admin cannot remove their own admin role (LAST_ADMIN)", async () => {
    as(adminA);
    const self = await membershipId(adminA);
    const drop = await setMemberRoles({ membershipId: self, roles: ["doctor"], expectedRoles: ["admin"] }, randomUUID());
    expect(drop.ok ? null : [drop.error.code, drop.error.reason]).toEqual(["CONFLICT", "LAST_ADMIN"]);
    expect(storedRoles(adminA)).toBe("admin|admin");
    // Adding a role to oneself is allowed (admin + doctor, D1).
    const add = await setMemberRoles({ membershipId: self, roles: ["admin", "doctor"], expectedRoles: ["admin"] }, randomUUID());
    expect(add).toMatchObject({ ok: true, value: { roles: ["admin", "doctor"], changed: true } });
  });

  it("D6: removing doctor leaves the upcoming bookings in place and answers how many there are", async () => {
    const target = await membershipId(doc);
    as(clinic);
    const added = await setMemberRoles({ membershipId: target, roles: ["doctor", "nurse"], expectedRoles: ["doctor"] }, randomUUID());
    expect(added.ok).toBe(true);
    const patient = await seedPatient(clinic);
    const visit = await seedBookedVisit(clinic, patient, doc.userId, new Date(Date.now() + 3 * 86_400_000).toISOString());
    const removed = await setMemberRoles({ membershipId: target, roles: ["nurse"], expectedRoles: ["doctor", "nurse"] }, randomUUID());
    expect(removed).toMatchObject({ ok: true, value: { roles: ["nurse"], removed: ["doctor"], futureVisits: 1 } });
    const { data } = await admin.from("visits").select("doctor_id, status").eq("id", visit).single();
    expect(data).toEqual({ doctor_id: doc.userId, status: "booked" });
    // Restore for the directory checks below.
    const back = await setMemberRoles({ membershipId: target, roles: ["doctor"], expectedRoles: ["nurse"] }, randomUUID());
    expect(back.ok).toBe(true);
  });
});

describe("directories and the Team page read the role set", () => {
  it("an admin who also holds doctor is a doctor everywhere; the admin role alone is not (R-2)", async () => {
    const plainAdmin = await addMemberToTenant(clinic.tenantId, "admin");
    const ctx = ctxFor(clinic);
    const doctors = await getTenantDoctorDirectory(ctx);
    const ids = doctors.map((d) => d.id);
    expect(ids).toContain(adminA.userId); // admin + doctor (set above)
    expect(ids).toContain(doc.userId);
    expect(ids).not.toContain(plainAdmin.userId);
    expect(doctors.find((d) => d.id === adminA.userId)).toMatchObject({ roles: ["admin", "doctor"], role: "admin" });

    const picker = (await getActiveClinicDoctors(ctx)).map((d) => d.user_id);
    expect(picker).toContain(adminA.userId);
    expect(picker).not.toContain(plainAdmin.userId);

    const staff = await getTenantStaffDirectory(ctx);
    const adminRow = staff.find((s) => s.id === adminA.userId);
    expect(adminRow?.roles).toEqual(["admin", "doctor"] satisfies RoleSet);

    const team = await readTeamPage(ctx);
    expect(team.ok).toBe(true);
    const row = team.ok ? team.value.members.find((m) => m.user_id === recep.userId) : undefined;
    expect(row).toMatchObject({ roles: ["nurse", "receptionist"], role: "nurse" });
    expect(team.ok ? team.value.me.roles : null).toEqual(["owner"]);
  });
});

describe("inviteStaff: a role list", () => {
  it("an invitation for several roles stores every role (fixed order); owner is refused; an admin cannot invite an admin", async () => {
    as(clinic);
    const email = `clq19-multi-${randomUUID().slice(0, 8)}@example.test`;
    const sent = await inviteStaff({ email, roles: ["receptionist", "nurse"] });
    expect(sent).toMatchObject({ success: true, outcome: "sent", roles: ["nurse", "receptionist"], role: "nurse" });
    const { data } = await admin.from("invitations").select("roles").eq("tenant_id", clinic.tenantId).eq("invited_address", email).single();
    expect((data as { roles: string[] }).roles).toEqual(["nurse", "receptionist"]);

    const again = await inviteStaff({ email, roles: ["nurse", "receptionist"] });
    expect(again).toMatchObject({ success: true, outcome: "already_pending", roles: ["nurse", "receptionist"] });
    const replaced = await inviteStaff({ email, roles: ["doctor"] });
    expect(replaced).toMatchObject({ success: true, outcome: "replaced", roles: ["doctor"], previousRoles: ["nurse", "receptionist"] });

    const owner = await inviteStaff({ email: `clq19-owner-${randomUUID().slice(0, 8)}@example.test`, roles: ["owner"] });
    expect(owner).toMatchObject({ success: false });
    expect(owner.success ? "" : owner.error).toContain("Make owner");
    const none = await inviteStaff({ email: `clq19-none-${randomUUID().slice(0, 8)}@example.test`, roles: [] });
    expect(none).toEqual({ success: false, error: "Choose at least one role." });

    as(adminA);
    const byAdmin = await inviteStaff({ email: `clq19-admin-${randomUUID().slice(0, 8)}@example.test`, roles: ["admin", "doctor"] });
    expect(byAdmin).toEqual({ success: false, error: "Only a clinic owner can invite an admin." });
  });
});

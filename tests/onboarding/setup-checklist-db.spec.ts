/**
 * CLQ-13 B1 (plan §2.6, §5.3 item 9): the Today "Finish setup" read. It runs with the user's own JWT client (RLS applies, as in a
 * request) and the tenant from the context; it returns only the caller's clinic, flips each item when its data is present, and
 * gives roles without `clinic:manage` nothing. Rows are seeded with the service-role client. Synthetic data only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readSetupChecklist } from "@/features/onboarding/queries";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const done = (list: Awaited<ReturnType<typeof readSetupChecklist>>) =>
  Object.fromEntries((list?.items ?? []).map((i) => [i.key, i.done]));

describe("readSetupChecklist (CLQ-13 B1)", () => {
  const admin = getAdminClient();
  let a: SeededTenant;
  let b: SeededTenant;

  beforeAll(async () => {
    a = await seedTenantWithOwner(`Synthetic Setup A ${Date.now()}`);
    b = await seedTenantWithOwner(`Synthetic Setup B ${Date.now()}`);
    await admin.from("tenants").update({ address: null }).eq("id", a.tenantId);
    // The other clinic has everything; none of it may show up in A's list.
    await admin.from("tenants").update({ address: "1 Synthetic Road, Bengaluru" }).eq("id", b.tenantId);
    await admin.from("memberships").update({ medical_council_reg_no: "KMC-SYN-0001" }).eq("tenant_id", b.tenantId);
    await addMemberToTenant(b.tenantId, "receptionist");
  });

  it("reads the caller's own clinic only: a fresh clinic has only the plan done", async () => {
    const list = await readSetupChecklist(ctxFor(a));
    expect(list?.clinicName).toBe(a.tenantName);
    expect(list?.trialing).toBe(true);
    expect(done(list)).toEqual({ plan: true, address: false, doctor: false, team: false });
    expect(list?.items.map((i) => i.href)).toEqual([null, "/settings/clinic", "/settings/clinic", "/settings/team"]);
  });

  it("a context naming another clinic reads nothing of it (RLS: the caller is not a member)", async () => {
    const forged = { ...ctxFor(a), tenantId: b.tenantId };
    expect(await readSetupChecklist(forged)).toBeNull();
  });

  it("flips each item when its data is present", async () => {
    await admin.from("tenants").update({ address: "12 Synthetic Lane, Pune" }).eq("id", a.tenantId);
    expect(done(await readSetupChecklist(ctxFor(a)))).toEqual({ plan: true, address: true, doctor: false, team: false });

    await admin.from("memberships").update({ medical_council_reg_no: "MMC-SYN-0002" }).eq("tenant_id", a.tenantId).eq("user_id", a.userId);
    expect(done(await readSetupChecklist(ctxFor(a)))).toEqual({ plan: true, address: true, doctor: true, team: false });

    const nurse = await addMemberToTenant(a.tenantId, "nurse");
    expect(done(await readSetupChecklist(ctxFor(a)))).toEqual({ plan: true, address: true, doctor: true, team: true });

    // Roles without clinic:manage get no list at all.
    expect(await readSetupChecklist(ctxFor(nurse))).toBeNull();
  });

  it("an admin gets the list; a doctor does not", async () => {
    const adminMember = await addMemberToTenant(b.tenantId, "admin");
    const list = await readSetupChecklist(ctxFor(adminMember));
    expect(done(list)).toEqual({ plan: true, address: true, doctor: true, team: true });
    const doctor = await addMemberToTenant(b.tenantId, "doctor");
    expect(await readSetupChecklist(ctxFor(doctor))).toBeNull();
  });

  it("a receptionist gets no list (the role gate is on the read, not only the card)", async () => {
    const receptionist = await addMemberToTenant(a.tenantId, "receptionist");
    expect(await readSetupChecklist(ctxFor(receptionist))).toBeNull();
  });

  it("only an open invitation counts as inviting the team: an expired, revoked or accepted one does not", async () => {
    const c = await seedTenantWithOwner(`Synthetic Setup C ${Date.now()}`);
    expect(done(await readSetupChecklist(ctxFor(c))).team).toBe(false);
    const invite = async (over: Record<string, string>) => {
      const { error } = await admin.from("invitations").insert({
        tenant_id: c.tenantId,
        role: "receptionist",
        invited_address: `invitee-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`,
        token_hash: `synthetic-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        created_by: c.userId,
        ...over,
      });
      expect(error).toBeNull();
    };
    await invite({ expires_at: new Date(Date.now() - 60_000).toISOString() });
    await invite({ revoked_at: new Date().toISOString(), revoked_by: c.userId });
    await invite({ consumed_at: new Date().toISOString() });
    expect(done(await readSetupChecklist(ctxFor(c))).team, "expired, revoked and accepted invitations are not an open invitation").toBe(false);
    await invite({});
    expect(done(await readSetupChecklist(ctxFor(c))).team).toBe(true);
  });
});

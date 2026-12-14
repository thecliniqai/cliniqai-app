/**
 * CLQ-20: the demo reset touches demo clinics only (local stack). A demo clinic is one whose owner's login is in
 * `*.demo.example.test`; any other clinic survives a wipe, counts as "foreign" (the hosted demo run refuses a database
 * with any), and a demo login found in a foreign clinic stops the wipe before anything is deleted.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findDemoTenants, foreignTenantCount, wipeDemo } from "../../scripts/demo/load";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const admin = getAdminClient();
const tag = randomBytes(4).toString("hex");
const password = `Dm-${randomBytes(18).toString("base64url")}9!`;

async function demoClinic(slug: string): Promise<{ tenantId: string; userId: string }> {
  const { data: u, error } = await admin.auth.admin.createUser({ email: `owner@${slug}.demo.example.test`, password, email_confirm: true });
  if (error || !u.user) throw new Error(`creating the demo owner failed: ${error?.message}`);
  const { data: t, error: tErr } = await admin.from("tenants").insert({ name: `Wipe test ${slug}` }).select("id").single();
  if (tErr || !t) throw new Error(`creating the demo clinic failed: ${tErr?.message}`);
  const { error: mErr } = await admin.from("memberships").insert({ tenant_id: t.id, user_id: u.user.id, role: "owner", roles: ["owner"] });
  if (mErr) throw new Error(`creating the demo membership failed: ${mErr.message}`);
  return { tenantId: t.id, userId: u.user.id };
}

async function tenantExists(id: string): Promise<boolean> {
  const { data } = await admin.from("tenants").select("id").eq("id", id).maybeSingle();
  return !!data;
}

async function userExists(id: string): Promise<boolean> {
  const { data } = await admin.auth.admin.getUserById(id);
  return !!data.user;
}

let foreign: SeededTenant;
const strays: string[] = [];

beforeAll(async () => {
  foreign = await seedTenantWithOwner(`Not a demo clinic ${tag}`);
});

afterAll(async () => {
  for (const id of strays) await admin.auth.admin.deleteUser(id);
});

describe("demo wipe", () => {
  it("removes demo clinics and demo logins only, and counts every other clinic as foreign", async () => {
    const demo = await demoClinic(`wipe${tag}`);
    const found = await findDemoTenants(admin);
    expect(found.tenantIds).toContain(demo.tenantId);
    expect(found.tenantIds).not.toContain(foreign.tenantId);

    const { count: total } = await admin.from("tenants").select("id", { count: "exact", head: true });
    expect(await foreignTenantCount(admin)).toBe((total ?? 0) - found.tenantIds.length);
    expect(await foreignTenantCount(admin)).toBeGreaterThanOrEqual(1);

    const wiped = await wipeDemo(admin, () => {});
    expect(wiped.clinics).toBeGreaterThanOrEqual(1);
    expect(await tenantExists(demo.tenantId)).toBe(false);
    expect(await userExists(demo.userId)).toBe(false);
    expect(await tenantExists(foreign.tenantId)).toBe(true);
    expect(await userExists(foreign.userId)).toBe(true);
    expect((await findDemoTenants(admin)).tenantIds).toEqual([]);
  });

  it("stops before deleting anything when a demo login is a member of a clinic that is not a demo clinic", async () => {
    const demo = await demoClinic(`stray${tag}`);
    strays.push(demo.userId);
    const { error } = await admin.from("memberships").insert({ tenant_id: foreign.tenantId, user_id: demo.userId, role: "receptionist", roles: ["receptionist"] });
    expect(error).toBeNull();
    await expect(wipeDemo(admin, () => {})).rejects.toThrow(/not demo clinics/);
    expect(await tenantExists(demo.tenantId)).toBe(true);
    expect(await tenantExists(foreign.tenantId)).toBe(true);
    // Clean up: the stray membership, then the demo clinic through the wipe.
    await admin.from("memberships").delete().eq("tenant_id", foreign.tenantId).eq("user_id", demo.userId);
    await wipeDemo(admin, () => {});
    expect(await tenantExists(demo.tenantId)).toBe(false);
  });
});

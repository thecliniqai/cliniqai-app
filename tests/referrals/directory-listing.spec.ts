/**
 * V2-11 11-01 (05 R-35, migration 000062): the referral directory opt-in from the referrals register. The owner lists and unlists the clinic (the tenant
 * row changes, an audit row is written); a receptionist (no clinic:manage) is refused and nothing changes; another clinic is never written. Local stack,
 * real JWT clients (RLS applies).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { setReferralDirectoryListing } from "@/features/referrals/service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";

async function listed(tenantId: string): Promise<boolean> {
  const { data, error } = await getAdminClient().from("tenants").select("referral_directory_listed").eq("id", tenantId).single();
  if (error) throw new Error(error.message);
  return data.referral_directory_listed;
}

describe("setReferralDirectoryListing (R-35)", () => {
  let owner: SeededTenant;
  let receptionist: SeededTenant;
  let other: SeededTenant;

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 6);
    owner = await seedTenantWithOwner(`Synthetic Directory A ${suffix}`);
    receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
    other = await seedTenantWithOwner(`Synthetic Directory B ${suffix}`);
  });

  it("the owner lists then unlists the clinic; each change is audited", async () => {
    expect(await listed(owner.tenantId)).toBe(false);
    expect(await setReferralDirectoryListing(ctxFor(owner), true)).toEqual({ success: true, listed: true });
    expect(await listed(owner.tenantId)).toBe(true);
    expect(await setReferralDirectoryListing(ctxFor(owner), false)).toEqual({ success: true, listed: false });
    expect(await listed(owner.tenantId)).toBe(false);
    const { data: audits } = await getAdminClient()
      .from("audit_logs")
      .select("action, metadata")
      .eq("tenant_id", owner.tenantId)
      .eq("action", "clinic.settings.update");
    expect((audits ?? []).filter((a) => JSON.stringify(a.metadata).includes("referral_directory_listed"))).toHaveLength(2);
  });

  it("a receptionist (no clinic:manage) is refused and nothing changes", async () => {
    await expect(setReferralDirectoryListing(ctxFor(receptionist), true)).rejects.toThrow();
    expect(await listed(owner.tenantId)).toBe(false);
  });

  it("a context naming another clinic writes nothing there", async () => {
    const forged = { ...ctxFor(owner), tenantId: other.tenantId };
    const res = await setReferralDirectoryListing(forged, true);
    expect(res.success).toBe(false);
    expect(await listed(other.tenantId)).toBe(false);
  });
});

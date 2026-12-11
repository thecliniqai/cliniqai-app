/**
 * CLQ-18 Parts 1-2 against the local stack (migration 000197; plan CLQ-15-17-18 §3.3): the code catalogue equals the database CHECKs, the clinic
 * settings service turns the gate trigger's refusal into "This speciality is coming soon." (nothing written), a direct PostgREST PATCH by the owner is
 * refused by the same trigger, and the doctor-level speciality (D3) can be newly chosen only once released while a stored one is kept.
 * `platform_settings.enabled_specialties` is global: every case sets it and the file restores the platform default. Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SPECIALTY_KEYS } from "@/features/clinics/specialties";
import { updateClinicSettings, updateUserProfile } from "@/features/settings/service";
import { psql } from "../helpers/sql";
import { ctxFor } from "../helpers/context";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const release = (keys: string[]) =>
  psql(`update public.platform_settings set enabled_specialties = '{${keys.join(",")}}' where id`);
const stored = (tenantId: string) => psql(`select array_to_string(specialties, ',') from public.tenants where id = '${tenantId}'`)[0] ?? "";
const doctorSpecialty = (tenantId: string, userId: string) =>
  psql(`select default_specialty from public.memberships where tenant_id = '${tenantId}' and user_id = '${userId}'`)[0] ?? "";

const settings = (specialties: string[], extra: Record<string, unknown> = {}) => ({
  name: "Synthetic CLQ-18 Clinic",
  specialties,
  timezone: "Asia/Kolkata",
  owner_is_practicing_doctor: false,
  ...extra,
});

let owner: SeededTenant;

beforeAll(async () => {
  release(["general_physician"]);
  owner = await seedTenantWithOwner("Synthetic CLQ-18 Clinic");
});
afterEach(() => release(["general_physician"]));
afterAll(() => release(["general_physician"]));

describe("the catalogue", () => {
  it("equals the keys both database CHECKs allow (tenants and platform_settings)", () => {
    const defs = psql(
      `select pg_get_constraintdef(oid) from pg_constraint where conname in ('tenants_specialties_catalogue', 'platform_settings_enabled_specialties_check') order by conname`,
    );
    expect(defs).toHaveLength(2);
    for (const def of defs) {
      const keys = [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
      // The platform CHECK also names general_physician once more (it must be in the list); the set is the catalogue.
      expect([...new Set(keys)]).toEqual([...SPECIALTY_KEYS]);
    }
  });

  it("the platform default releases general physician only", () => {
    expect(psql(`select column_default from information_schema.columns where table_name = 'platform_settings' and column_name = 'enabled_specialties'`)[0]).toBe(
      "'{general_physician}'::text[]",
    );
  });
});

describe("clinic settings: the gate", () => {
  it("saves general physician", async () => {
    const res = await updateClinicSettings(ctxFor(owner), settings(["general_physician"]) as never);
    expect(res.success).toBe(true);
    expect(stored(owner.tenantId)).toBe("general_physician");
  });

  it("refuses Dental while it is not released, with the coming-soon message, and writes nothing", async () => {
    const res = await updateClinicSettings(ctxFor(owner), settings(["general_physician", "dental"], { name: "Synthetic CLQ-18 Renamed" }) as never);
    expect(res).toMatchObject({ success: false, error: "This speciality is coming soon." });
    expect(stored(owner.tenantId)).toBe("general_physician");
    expect(psql(`select name from public.tenants where id = '${owner.tenantId}'`)[0]).toBe("Synthetic CLQ-18 Clinic");
  });

  it("a direct PATCH by the owner (PostgREST, not the app) is refused by the same trigger", async () => {
    const { error } = await owner.client.from("tenants").update({ specialties: ["general_physician", "dental"] }).eq("id", owner.tenantId);
    expect(error?.code).toBe("P0001");
    expect(error?.message).toBe("SPECIALTY_NOT_AVAILABLE");
    expect(stored(owner.tenantId)).toBe("general_physician");
  });

  it("once Dental is released it is saved; withdrawn again, the stored Dental is kept on the next save (D2)", async () => {
    release(["general_physician", "dental"]);
    expect((await updateClinicSettings(ctxFor(owner), settings(["general_physician", "dental"]) as never)).success).toBe(true);
    expect(stored(owner.tenantId)).toBe("general_physician,dental");
    release(["general_physician"]);
    expect((await updateClinicSettings(ctxFor(owner), settings(["general_physician", "dental"]) as never)).success).toBe(true);
    expect(stored(owner.tenantId)).toBe("general_physician,dental");
    expect((await updateClinicSettings(ctxFor(owner), settings(["general_physician"]) as never)).success).toBe(true);
  });

  it("public.enabled_specialties() answers the released list to a signed-in member", async () => {
    release(["general_physician", "dental"]);
    const { data, error } = await owner.client.rpc("enabled_specialties");
    expect(error).toBeNull();
    expect(data).toEqual(["general_physician", "dental"]);
  });
});

describe("the doctor-level speciality (D3)", () => {
  it("cannot be newly set to an unreleased one; general physician and a released one can", async () => {
    const ctx = ctxFor(owner);
    expect((await updateUserProfile(ctx, { full_name: "Synthetic Owner", default_specialty: "general_physician" })).success).toBe(true);
    const refused = await updateUserProfile(ctx, { full_name: "Synthetic Owner", default_specialty: "dental" });
    expect(refused).toMatchObject({ success: false, error: "This speciality is coming soon." });
    expect(doctorSpecialty(owner.tenantId, owner.userId)).toBe("general_physician");

    release(["general_physician", "dental"]);
    expect((await updateUserProfile(ctx, { full_name: "Synthetic Owner", default_specialty: "dental" })).success).toBe(true);
    release(["general_physician"]);
    // Stored and no longer released: re-saving it is allowed (kept), as for the clinic's own list.
    expect((await updateUserProfile(ctx, { full_name: "Synthetic Owner", default_specialty: "dental" })).success).toBe(true);
    expect(doctorSpecialty(owner.tenantId, owner.userId)).toBe("dental");
  });

  it("the clinic settings form refuses the owner doctor's unreleased speciality before writing anything", async () => {
    psql(`update public.memberships set default_specialty = 'general_physician' where tenant_id = '${owner.tenantId}' and user_id = '${owner.userId}'`);
    const res = await updateClinicSettings(
      ctxFor(owner),
      settings(["general_physician"], { owner_is_practicing_doctor: true, doctor_name: "Synthetic Owner", default_specialty: "pediatrics", name: "Synthetic Not Saved" }) as never,
    );
    expect(res).toMatchObject({ success: false, error: "This speciality is coming soon." });
    expect(psql(`select name from public.tenants where id = '${owner.tenantId}'`)[0]).toBe("Synthetic CLQ-18 Clinic");
    expect(doctorSpecialty(owner.tenantId, owner.userId)).toBe("general_physician");
  });
});

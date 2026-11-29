/**
 * Visit duration bounds (V2-05 05a review M-DURATION: INT M-1, IND L1; plan 05-11c app side). The database refuses an
 * `estimated_duration_minutes` outside 5–480 (`visits_duration_range`, 05-11a). Every writer validates the same bounds
 * first (`features/visits/duration.ts`), so a caller gets a validation answer rather than a database error:
 *   - the app schemas (`registerAndBookSchema`, the booking command) accept 5–480 (before: 5–180, so a legitimate 4-hour
 *     procedure slot was refused in the app while the database allows it).
 * (The `/api/v1` writers' duration cases were removed with the old v1 routes in 12A-05; the new appointments routes
 * validate durations in their own specs.)
 * Local stack. Synthetic data only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { registerAndBookSchema } from "@/features/visits/schema";
import { callRegisterAndBook, registerAndBookArgs } from "../helpers/front-desk-commands";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const ALL_DAY = { enabled: true, shifts: [{ start: "00:00", end: "23:59" }] };
const ALL_WEEK = Object.fromEntries(
  ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) => [d, ALL_DAY])
);

/** An instant `days` from now at `hh:mm` IST (fixed +05:30), as an ISO UTC string. */
function istAt(days: number, hh: number, mm: number): string {
  const d = new Date(Date.now() + days * 86_400_000);
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);
  return new Date(`${ymd}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00+05:30`).toISOString();
}

describe("visit duration bounds 5–480 on every writer (05-11c, M-DURATION)", () => {
  const admin = getAdminClient();
  let owner: SeededTenant;
  let doctor: SeededTenant;
  let desk: SeededTenant;
  let patientId: string;

  beforeAll(async () => {
    owner = await seedTenantWithOwner("Synthetic Duration Bounds Clinic");
    doctor = await addMemberToTenant(owner.tenantId, "doctor");
    desk = await addMemberToTenant(owner.tenantId, "receptionist");
    const { error: shiftErr } = await admin
      .from("memberships")
      .update({ availability_schedule: ALL_WEEK })
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", doctor.userId);
    if (shiftErr) throw new Error(`Failed to set the shifts: ${shiftErr.code}`);

    const { data: patient, error: pErr } = await admin
      .from("patients")
      .insert({ tenant_id: owner.tenantId, full_name: "Synthetic Duration Patient", phone: "+919000008812", created_by: owner.userId })
      .select("id")
      .single();
    if (pErr || !patient) throw new Error(`Failed to seed the patient: ${pErr?.code}`);
    patientId = patient.id;
  });

  async function visitsAt(scheduledAt: string): Promise<number[]> {
    const { data, error } = await admin
      .from("visits")
      .select("estimated_duration_minutes")
      .eq("tenant_id", owner.tenantId)
      .eq("scheduled_at", scheduledAt);
    if (error) throw new Error(error.code);
    return (data ?? []).map((r) => r.estimated_duration_minutes as number);
  }

  describe("app schemas", () => {
    it("registerAndBookSchema accepts 5 and 480 and refuses 4, 481 and a fraction", () => {
      const base = { patient_id: patientId ?? "00000000-0000-4000-8000-000000000001", doctor_id: "00000000-0000-4000-8000-000000000002", scheduled_at: istAt(40, 10, 0) };
      for (const ok of [5, 480]) expect(registerAndBookSchema.safeParse({ ...base, estimated_duration_minutes: ok }).success).toBe(true);
      for (const bad of [4, 481, 7.5]) expect(registerAndBookSchema.safeParse({ ...base, estimated_duration_minutes: bad }).success).toBe(false);
    });

    // V2-08 08-06a (S-1): the app's booking writer is `register_and_book` (the retired `createVisit` is gone with the INSERT grant).
    it("register_and_book books a 480-minute visit (before: refused above 180) and refuses 481", async () => {
      const at = istAt(41, 9, 0);
      const ok = await callRegisterAndBook(
        desk.client,
        registerAndBookArgs(desk, at, { p_patient_id: patientId, p_doctor_id: doctor.userId, p_duration_minutes: 480 })
      );
      expect(ok.error).toBeNull();
      expect(await visitsAt(at)).toEqual([480]);

      const at2 = istAt(42, 9, 0);
      const bad = await callRegisterAndBook(
        desk.client,
        registerAndBookArgs(desk, at2, { p_patient_id: patientId, p_doctor_id: doctor.userId, p_duration_minutes: 481 })
      );
      expect(bad.error).toMatchObject({ message: "INPUT_INVALID" });
      expect(await visitsAt(at2)).toEqual([]);
    });
  });
});

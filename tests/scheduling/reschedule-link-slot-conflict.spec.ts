/**
 * The patient reschedule link writes a visit's slot past the app's slot check, after the `visits_no_double_booking`
 * exclusion constraint (V2-05 05-08, DB-08, T-05-20). The constraint refuses the overlapping write with 23P01; the link
 * (`consume_reschedule_token`, 000023) checks overlaps with the doctor's default slot length, so a longer visit is
 * missed there and must answer `slot_taken`, HTTP 409, with the link staying usable (before: stored).
 * (The `/api/v1` writers' cases were removed with the old v1 routes in 12A-05; the new appointments routes are
 * covered by their own specs.) The rows and links are synthetic; the route is called in-process.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { POST as postRescheduleRoute } from "@/app/api/reschedule/[token]/route";
import { generateRescheduleToken } from "@/features/appointments/system";
import { publicEnv } from "@/lib/env";
import * as enqueueModule from "@/lib/jobs/enqueue";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { publicTokenRequest } from "../helpers/rate-limit";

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

describe("the patient reschedule link answers the exclusion constraint with 409 (05-08)", () => {
  const admin = getAdminClient();
  let owner: SeededTenant;
  let doctor: SeededTenant;
  let patientId: string;

  async function seedVisit(scheduledAt: string, minutes: number, status = "booked"): Promise<string> {
    const { data, error } = await admin
      .from("visits")
      .insert({
        tenant_id: owner.tenantId,
        patient_id: patientId,
        doctor_id: doctor.userId,
        origin_type: "scheduled",
        status,
        scheduled_at: scheduledAt,
        estimated_duration_minutes: minutes,
        created_by: owner.userId,
      })
      .select("id")
      .single();
    if (error || !data) throw new Error(`Failed to seed the visit: ${error?.message}`);
    return data.id;
  }

  beforeAll(async () => {
    owner = await seedTenantWithOwner("Synthetic Slot Conflict Clinic");
    doctor = await addMemberToTenant(owner.tenantId, "doctor");
    // A doctor who works around the clock, so the app's shift check never decides these cases.
    const { error: shiftErr } = await admin
      .from("memberships")
      .update({ availability_schedule: ALL_WEEK, default_slot_duration_minutes: 15 })
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", doctor.userId);
    if (shiftErr) throw new Error(`Failed to set the shifts: ${shiftErr.message}`);

    const { data: patient, error: pErr } = await admin
      .from("patients")
      .insert({ tenant_id: owner.tenantId, full_name: "Synthetic Slot Patient", phone: "+919000008803", created_by: owner.userId })
      .select("id")
      .single();
    if (pErr || !patient) throw new Error(`Failed to seed the patient: ${pErr?.message}`);
    patientId = patient.id;
  });

  it("patient reschedule link: a longer visit missed by the link's own check → 409 slot taken; the link stays usable", async () => {
    vi.spyOn(enqueueModule, "enqueueMessageAsSystem").mockResolvedValue({ id: "msg-syn" } as never);
    await seedVisit(istAt(10, 10, 0), 60); // 10:00-11:00 IST
    const visitId = await seedVisit(istAt(12, 10, 0), 15);
    const url = await generateRescheduleToken({ db: admin, reason: "messaging_webhook" }, visitId);
    const token = url.split("/reschedule/")[1];

    const taken = istAt(10, 10, 30); // inside the 60-minute visit; the link's check looks only 15 minutes around
    const res = await postRescheduleRoute(
      publicTokenRequest(`http://localhost:3000/api/reschedule/${token}`, {
        method: "POST",
        body: JSON.stringify({ newScheduledAt: taken }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ token }) }
    );
    expect(res.status).toBe(409);
    const { data: unchanged } = await admin.from("visits").select("scheduled_at").eq("id", visitId).single();
    expect(new Date(unchanged!.scheduled_at as string).toISOString()).toBe(istAt(12, 10, 0));

    // The refused attempt rolled back, so the single-use link still works for a free time.
    const anon = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
      auth: { persistSession: false },
    });
    const { data } = await anon.rpc("consume_reschedule_token", { p_token: token, p_new_at: istAt(10, 15, 0) });
    expect((data as { status: string }).status).toBe("ok");
    vi.restoreAllMocks();
  });
});

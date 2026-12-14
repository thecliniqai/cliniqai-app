/**
 * The system appointment use-cases (features/appointments/system.ts; ADR-0005 D2): the inbound-webhook cancel and the
 * reschedule-link follow-up. V2-14 close (14-PLAN D-5, G2): the scheduling domain's branch floor. Rows are seeded and read
 * with the service-role client on the local stack (the db a system caller is allowed to open); the queue writers are
 * spied on so a refused or failing enqueue can be forced, and every case asserts the stored visit, notification or the
 * queued message's dedupe key. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AppointmentNotCancellableError,
  RescheduleNotActionableError,
  cancelAppointment,
  generateRescheduleToken,
  notifyAppointmentRescheduled,
  type AppointmentSystemContext,
} from "@/features/appointments/system";
import * as enqueueModule from "@/lib/jobs/enqueue";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { seedBookedVisit, seedPatient } from "../helpers/front-desk-commands";
import { seedWaitlistEntry } from "../helpers/scheduling-commands";

const admin = getAdminClient();
const sys: AppointmentSystemContext = { db: admin, reason: "messaging_webhook" };

let owner: SeededTenant;
let doctor: SeededTenant;
let patientId: string;
let dayOffset = 20;

/** A future instant on its own day, so no two visits of the doctor overlap. */
const nextSlot = () => new Date(Date.now() + dayOffset++ * 86_400_000).toISOString();

async function visitRow(id: string) {
  const { data, error } = await admin.from("visits").select("status, metadata").eq("id", id).single();
  if (error) throw new Error(error.message);
  return data as { status: string; metadata: Record<string, unknown> | null };
}

async function freedNotifications(tenantId: string): Promise<number> {
  const { count, error } = await admin
    .from("in_app_notifications")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("event_type", "waitlist_slot_freed");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

beforeAll(async () => {
  owner = await seedTenantWithOwner("Synthetic Appointment System Clinic");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  patientId = await seedPatient(owner, { full_name: "Synthetic System Patient" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cancelAppointment (system)", () => {
  it("cancels the visit, records reason, actor and source key, queues the webhook and the clinic-initiated message", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem");
    const webhook = vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem");
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot(), { metadata: { booked_via: "synthetic" } });

    const out = await cancelAppointment(sys, {
      appointmentId: visitId,
      reason: "doctor_unavailable",
      isClinicInitiated: true,
      onlyFromStatuses: ["booked", "confirmed"],
      sourceKey: "synthetic-callback-1",
    });

    expect(out.success).toBe(true);
    const row = await visitRow(visitId);
    expect(row.status).toBe("cancelled");
    expect(row.metadata).toMatchObject({
      booked_via: "synthetic",
      cancellation_reason: "doctor_unavailable",
      cancelled_by: "system:messaging_webhook",
      cancel_source_key: "synthetic-callback-1",
    });
    expect(webhook).toHaveBeenCalledWith(admin, "appointment.cancelled", visitId, "system:messaging_webhook");
    expect(message).toHaveBeenCalledTimes(1);
    const [, input, actor] = message.mock.calls[0]!;
    expect(actor).toBe("system:messaging_webhook");
    expect(input).toMatchObject({
      dedupeKey: `appointment_cancelled:${visitId}`,
      templateParams: { patient_name: "Synthetic System Patient", reason: "doctor_unavailable" },
    });
  });

  it("defaults: clinic_cancelled reason, no source key, no patient message when the patient cancelled", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem");
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot());

    await cancelAppointment(sys, { appointmentId: visitId });

    const row = await visitRow(visitId);
    expect(row.status).toBe("cancelled");
    expect(row.metadata).toMatchObject({ cancellation_reason: "clinic_cancelled" });
    expect(row.metadata).not.toHaveProperty("cancel_source_key");
    expect(message).not.toHaveBeenCalled();
  });

  it("a clinic-initiated cancel without a reason sends the default reason text", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem").mockResolvedValue({ id: randomUUID() } as never);
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot());

    await cancelAppointment(sys, { appointmentId: visitId, isClinicInitiated: true });

    expect(message.mock.calls[0]![1]).toMatchObject({ templateParams: { reason: "Schedule conflict" } });
    expect((await visitRow(visitId)).status).toBe("cancelled");
  });

  it("a failing webhook or message enqueue never undoes the cancel", async () => {
    vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem").mockRejectedValue(new Error("synthetic webhook fault"));
    vi.spyOn(enqueueModule, "enqueueMessageAsSystem").mockRejectedValue(new Error("synthetic queue fault"));
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot());

    const out = await cancelAppointment(sys, { appointmentId: visitId, isClinicInitiated: true, reason: "synthetic" });

    expect(out.success).toBe(true);
    expect((await visitRow(visitId)).status).toBe("cancelled");
  });

  it("alerts the front desk when someone is waiting on the waitlist, and only then", async () => {
    vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem").mockResolvedValue({ id: randomUUID() } as never);
    const clinic = await seedTenantWithOwner("Synthetic Waitlist Alert Clinic");
    const patient = await seedPatient(clinic);

    const first = await seedBookedVisit(clinic, patient, clinic.userId, nextSlot());
    await cancelAppointment(sys, { appointmentId: first });
    expect(await freedNotifications(clinic.tenantId)).toBe(0);

    await seedWaitlistEntry(clinic, patient, new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10));
    const second = await seedBookedVisit(clinic, patient, clinic.userId, nextSlot());
    await cancelAppointment(sys, { appointmentId: second });
    expect(await freedNotifications(clinic.tenantId)).toBe(1);
  });

  it("a visit that has moved on is not cancellable and stays as it is", async () => {
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot(), { status: "confirmed" });

    await expect(cancelAppointment(sys, { appointmentId: visitId, onlyFromStatuses: ["booked"] })).rejects.toBeInstanceOf(
      AppointmentNotCancellableError
    );
    expect((await visitRow(visitId)).status).toBe("confirmed");
  });

  it("an unknown appointment is not found", async () => {
    await expect(cancelAppointment(sys, { appointmentId: randomUUID() })).rejects.toThrow("Appointment not found");
  });
});

describe("notifyAppointmentRescheduled (system)", () => {
  it("queues the patient message for the stored time and the webhook event", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem");
    const webhook = vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem");
    const at = nextSlot();
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, at);

    await notifyAppointmentRescheduled({ db: admin, reason: "patient_self_service_reschedule" }, visitId);

    expect(message).toHaveBeenCalledTimes(1);
    const [, input, actor] = message.mock.calls[0]!;
    expect(actor).toBe("system:patient_self_service_reschedule");
    expect(input).toMatchObject({
      visitId,
      patientId,
      dedupeKey: `appointment_rescheduled:${visitId}:${new Date(at).toISOString()}`,
      templateParams: { patient_name: "Synthetic System Patient" },
    });
    expect(webhook).toHaveBeenCalledWith(admin, "appointment.rescheduled", visitId, "system:patient_self_service_reschedule");
  });

  it("a failing enqueue of either kind is swallowed (the reschedule stands)", async () => {
    vi.spyOn(enqueueModule, "enqueueMessageAsSystem").mockRejectedValue(new Error("synthetic queue fault"));
    vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem").mockRejectedValue(new Error("synthetic webhook fault"));
    const visitId = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot());

    await expect(notifyAppointmentRescheduled(sys, visitId)).resolves.toBeUndefined();
  });

  it("an unknown appointment is not found", async () => {
    await expect(notifyAppointmentRescheduled(sys, randomUUID())).rejects.toThrow("Appointment not found");
  });
});

describe("generateRescheduleToken (system)", () => {
  it("a closed or unknown visit gets no link (RescheduleNotActionableError)", async () => {
    const closed = await seedBookedVisit(owner, patientId, doctor.userId, nextSlot(), { status: "cancelled" });
    await expect(generateRescheduleToken(sys, closed)).rejects.toBeInstanceOf(RescheduleNotActionableError);
    await expect(generateRescheduleToken(sys, randomUUID())).rejects.toBeInstanceOf(RescheduleNotActionableError);
  });

  it("a malformed id is an ordinary error (the webhook answers 500 and the provider retries)", async () => {
    const out = generateRescheduleToken(sys, "not-a-uuid");
    await expect(out).rejects.toThrow("Could not create a reschedule link for this appointment");
    await expect(out).rejects.not.toBeInstanceOf(RescheduleNotActionableError);
  });
});

// Shapes the database never returns (a patient embed as an array, an empty phone): a stubbed client, so the defensive
// branches are proven too.
describe("notifyAppointmentRescheduled: embed shapes", () => {
  function stubDb(row: Record<string, unknown>) {
    const single = vi.fn().mockResolvedValue({ data: row, error: null });
    const chain = { select: () => chain, eq: () => chain, single };
    return { from: () => chain } as unknown as AppointmentSystemContext["db"];
  }

  it("an array embed is read as its first row; a missing name becomes 'Patient'", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem").mockResolvedValue({ id: randomUUID() } as never);
    vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem").mockResolvedValue({ id: randomUUID() } as never);
    const id = randomUUID();
    await notifyAppointmentRescheduled(
      { db: stubDb({ id, tenant_id: randomUUID(), patient_id: randomUUID(), scheduled_at: "2031-01-01T04:30:00Z", patient: [{ full_name: null, phone: "+919000000001" }] }), reason: "messaging_webhook" },
      id
    );
    expect(message.mock.calls[0]![1]).toMatchObject({ recipientPhone: "+919000000001", templateParams: { patient_name: "Patient" } });
  });

  it("no phone: no patient message, the webhook event is still queued", async () => {
    const message = vi.spyOn(enqueueModule, "enqueueMessageAsSystem");
    const webhook = vi.spyOn(enqueueModule, "enqueueWebhookEventAsSystem").mockResolvedValue({ id: randomUUID() } as never);
    const id = randomUUID();
    await notifyAppointmentRescheduled(
      { db: stubDb({ id, tenant_id: randomUUID(), patient_id: randomUUID(), scheduled_at: "2031-01-01T04:30:00Z", patient: null }), reason: "messaging_webhook" },
      id
    );
    expect(message).not.toHaveBeenCalled();
    expect(webhook).toHaveBeenCalledTimes(1);
  });
});

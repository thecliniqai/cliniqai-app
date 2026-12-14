/**
 * Forward-fix 2026-12-14 (WhatsApp template parameters): the approved template texts (whatsapp-templates.json) print the
 * clinic's and the doctor's names, but several producers queue without them, and the doctor's display name already
 * carries "Dr." where the text says "Dr. {{n}}". Over the live local queue, each producer's params as it queues them go
 * through the real `message.send` handler (recording provider: no network), and the recorded params through the real
 * positional mapper; the rendered body is asserted: the real clinic and doctor names, never "Dr. Dr." and never the
 * "Clinic" / "Doctor" fallbacks.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { WHATSAPP_TEMPLATES } from "@/lib/messaging/templates";
import { buildPositionalComponents } from "@/lib/messaging/templates/mapping";
import { letters } from "./helpers";
import { onlyFor, queueState, recordingProvider, runMessages, seedPatient, type SeededPatient } from "./message-helpers";

const WORKER = `spec-msgnames-${letters(8)}`;
const DOCTOR = "Aditi Synth";
let owner: SeededTenant;
let clinicName: string;
let patient: SeededPatient;
let prescriptionId: string;
let referralId: string;
let foreignPrescriptionId: string;

async function insertRow(table: string, row: Record<string, unknown>): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (getAdminClient().from(table as never) as any).insert(row).select("id").single();
  if (error || !data) throw new Error(`seed ${table} failed: ${error?.code}`);
  return data.id as string;
}

beforeAll(async () => {
  clinicName = `Names Spec Clinic ${letters(6)}`;
  owner = await seedTenantWithOwner(clinicName);
  const admin = getAdminClient();
  const { error } = await admin.from("memberships").update({ full_name: DOCTOR }).eq("tenant_id", owner.tenantId).eq("user_id", owner.userId);
  if (error) throw new Error(`name the doctor failed: ${error.code}`);
  patient = await seedPatient(owner.tenantId, owner.userId);
  prescriptionId = await insertRow("prescriptions", {
    tenant_id: owner.tenantId,
    visit_id: patient.visitId,
    patient_id: patient.patientId,
    doctor_id: owner.userId,
    version: 1,
  });
  referralId = await insertRow("referrals", {
    tenant_id: owner.tenantId,
    patient_id: patient.patientId,
    referral_type: "out_of_network",
    referring_doctor_id: owner.userId,
    referred_to_name: "Synthetic Specialist",
    reason_for_referral: "Synthetic reason",
  });
  // Another clinic, its own named doctor and prescription: never readable through this clinic's queue row.
  const other = await seedTenantWithOwner(`Names Spec Other ${letters(6)}`);
  const { error: otherErr } = await admin.from("memberships").update({ full_name: "Foreign Synth" }).eq("tenant_id", other.tenantId).eq("user_id", other.userId);
  if (otherErr) throw new Error(`name the other doctor failed: ${otherErr.code}`);
  const otherPatient = await seedPatient(other.tenantId, other.userId);
  foreignPrescriptionId = await insertRow("prescriptions", {
    tenant_id: other.tenantId,
    visit_id: otherPatient.visitId,
    patient_id: otherPatient.patientId,
    doctor_id: other.userId,
    version: 1,
  });
});

/** The approved body text with each `{{n}}` replaced by the mapper's `body_n`. */
function render(templateId: string, params: Record<string, string>): string {
  const body = WHATSAPP_TEMPLATES.find((t) => t.template_name === templateId)?.components.find((c) => c.type === "BODY")?.text;
  if (!body) throw new Error(`no template ${templateId}`);
  const components = buildPositionalComponents(templateId, params);
  return body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => components[`body_${n}`]?.value ?? `<missing ${n}>`);
}

/** Queues one row as the producer does (system path), sends it with the real handler and returns the rendered body. */
async function sendAndRender(
  templateId: string,
  params: Record<string, string>,
  options: { visit?: boolean; metadata?: Record<string, string> } = {},
): Promise<string> {
  const marker = `Synthetic ${letters(10)}`;
  const { data, error } = await getAdminClient().rpc("enqueue_message_system", {
    p_system_actor: "system:jobs",
    p_patient_id: patient.patientId,
    p_visit_id: (options.visit ? patient.visitId : null) as unknown as string,
    p_channel: "whatsapp",
    p_message_type: templateId,
    p_template_id: templateId,
    p_template_params: { patient_name: marker, ...params },
    p_recipient_phone: null as unknown as string,
    p_recipient_user_id: null as unknown as string,
    p_metadata: options.metadata ?? {},
    p_dedupe_key: `names:${templateId}:${letters(10)}`,
  });
  if (error) throw new Error(`system enqueue failed: ${error.code} ${error.message}`);
  const queueId = (data as { id: string }).id;

  const provider = recordingProvider();
  await runMessages(onlyFor(patient.phone, provider, { patient_name: marker }), `${WORKER}-${templateId}`);
  expect(queueState(queueId).status).toBe("sent");
  const call = provider.calls.find((c) => c.templateId === templateId && c.params.patient_name === marker);
  expect(call).toBeDefined();
  return render(templateId, call!.params);
}

function expectNoFallbacks(text: string) {
  expect(text).not.toMatch(/Dr\.\s*Dr\./);
  expect(text).not.toMatch(/\bat Clinic\b|\bfrom Clinic\b|Dr\. Doctor\b|\bDoctor\b/);
}

describe("message.send fills the names the approved templates print", () => {
  it("appointment_booked as register_and_book queues it (doctor display name with Dr., no clinic_name)", async () => {
    const text = await sendAndRender(
      "appointment_booked",
      { doctor_name: `Dr. ${DOCTOR}`, date_time: "3 Dec 2026, 10:30 am" },
      { visit: true },
    );
    expect(text).toContain(`your appointment with Dr. ${DOCTOR} at ${clinicName} is confirmed for 3 Dec 2026, 10:30 am.`);
    expectNoFallbacks(text);
  });

  it("appointment_rescheduled (no doctor or clinic name queued): both read from the visit and the tenant", async () => {
    const text = await sendAndRender("appointment_rescheduled", { new_date_time: "4 Dec 2026, 2:00 pm" }, { visit: true });
    expect(text).toContain(`your appointment with Dr. ${DOCTOR} at ${clinicName} has been rescheduled to 4 Dec 2026, 2:00 pm.`);
    expectNoFallbacks(text);
  });

  it("appointment_rescheduled with the old placeholder doctor_name 'Doctor' gets the real name", async () => {
    const text = await sendAndRender(
      "appointment_rescheduled",
      { doctor_name: "Doctor", new_date_time: "4 Dec 2026, 2:00 pm" },
      { visit: true },
    );
    expect(text).toContain(`with Dr. ${DOCTOR} at ${clinicName}`);
    expectNoFallbacks(text);
  });

  it("appointment_cancelled (no clinic_name queued) names the clinic", async () => {
    const text = await sendAndRender("appointment_cancelled", { reason: "Schedule conflict" }, { visit: true });
    expect(text).toContain(`your appointment at ${clinicName} has been cancelled. Reason: Schedule conflict.`);
    expectNoFallbacks(text);
  });

  it("prescription_ready (no doctor_name queued) names the prescribing doctor", async () => {
    const text = await sendAndRender("prescription_ready", { clinic_name: clinicName }, { metadata: { prescription_id: prescriptionId } });
    expect(text).toContain(`your digital prescription from Dr. ${DOCTOR} at ${clinicName} is now ready.`);
    expectNoFallbacks(text);
  });

  it("referral_letter_issued (no doctor_name queued) names the referring doctor", async () => {
    const text = await sendAndRender(
      "referral_letter_issued",
      { specialist_name: "Synthetic Specialist", clinic_name: clinicName },
      { metadata: { referral_id: referralId } },
    );
    expect(text).toContain(`Dr. ${DOCTOR} has referred you to Synthetic Specialist for specialized consultation.`);
    expect(text).toContain(`Your referral summary from ${clinicName} is available below.`);
    expectNoFallbacks(text);
  });

  it("receipt_issued (no clinic_name queued) names the clinic", async () => {
    const text = await sendAndRender("receipt_issued", { invoice_number: "INV-SYN-1", amount: "500" });
    expect(text).toContain(`payment receipt #INV-SYN-1 for INR 500 at ${clinicName} has been issued.`);
    expectNoFallbacks(text);
  });

  it("consultation_documents (display name with Dr.) prints it once", async () => {
    const text = await sendAndRender(
      "consultation_documents",
      { doctor_name: `Dr. ${DOCTOR}`, clinic_name: clinicName, amount: "500", invoice_number: "INV-SYN-2" },
      { visit: true },
    );
    expect(text).toContain(`thank you for consulting Dr. ${DOCTOR} at ${clinicName}. Your visit total is INR 500 (Invoice #INV-SYN-2).`);
    expectNoFallbacks(text);
  });

  it("a prescription id of another clinic in the row's metadata never yields that clinic's doctor (guard)", async () => {
    const text = await sendAndRender("prescription_ready", { clinic_name: clinicName }, { metadata: { prescription_id: foreignPrescriptionId } });
    expect(text).not.toContain("Foreign Synth");
    expect(text).toContain(`from Dr. Doctor at ${clinicName}`);
  });
});

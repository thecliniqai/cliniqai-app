/**
 * CLQ-17 (PO decisions 2026-12-11): what registration records, through the form mapping (`quickRegisterToPatientInput`), the real
 * `registerPatient` service as a receptionist, and the real reminder producer (`private.produce_appointment_reminders`, 000162) on the
 * local stack.
 *
 * - D1/D2: registration never records an AI objection. The mapping always sends `ai_processing_objected: false` (even if a caller still
 *   hands it an old `aiObjected: true`), and the stored patient is "not objected" with no stamp and no `patient.ai_objection.set` row.
 * - D3/D4: the reminder box left ticked records one staff-attested `appointment_communications` grant (the receptionist as recorder);
 *   unticked records nothing. A booked visit tomorrow then gets the 24 h reminder queued for the ticked patient and nothing queued for the
 *   unticked one (the producer skips it with CONSENT_MISSING and no `communication_queue` row exists).
 *
 * The producer runs at SCAN = the next 10:20 IST at least 2 minutes ahead (time travel: it takes `p_now`), with the visits at SCAN + 24 h, so
 * the 24 h window is due exactly at SCAN. The clinic's quiet hours are off. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { registerPatient } from "@/features/patients/register";
import { quickRegisterToPatientInput } from "@/features/patients/register-input";
import type { QuickRegisterValues } from "@/components/clinical/quick-register-form";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { psql } from "../helpers/sql";
import { auditRows } from "../helpers/billing-commands";
import { syntheticMobile } from "../helpers/front-desk-commands";

const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The next 10:20 in Asia/Kolkata (04:50 UTC) at least 2 minutes from now (off the reminder-scan spec's 10:00-10:10 slots). */
function nextScan(): Date {
  const now = Date.now();
  const d = new Date(now);
  let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 50);
  while (at < now + 2 * 60_000) at += 24 * HOUR;
  return new Date(at);
}
const SCAN = nextScan();

let clinic: SeededTenant;
let receptionist: SeededTenant;

beforeAll(async () => {
  clinic = await seedTenantWithOwner(`CI Registration Consent ${randomUUID().slice(0, 6)}`);
  receptionist = await addMemberToTenant(clinic.tenantId, "receptionist");
  const admin = getAdminClient();
  await admin.from("memberships").update({ full_name: "Synthetic Doctor" }).eq("tenant_id", clinic.tenantId).eq("user_id", clinic.userId);
  const { error } = await admin
    .from("tenant_messaging_config")
    .insert({ tenant_id: clinic.tenantId, quiet_hours_enabled: false, reminder_windows_h: [24, 2], reminders_enabled: true });
  if (error) throw new Error(`config failed: ${error.code}`);
});

function uuid(value: string): string {
  if (!UUID.test(value)) throw new Error("not a uuid");
  return value;
}

const values = (name: string, over: Partial<QuickRegisterValues> = {}): QuickRegisterValues => ({
  phone: syntheticMobile(),
  name,
  dob: "1985-01-01",
  dobApproximate: true,
  sex: "F",
  ...over,
});

async function register(v: QuickRegisterValues): Promise<string> {
  const result = await registerPatient(ctxFor(receptionist), quickRegisterToPatientInput(v), randomUUID());
  if (!result.ok) throw new Error(`register failed: ${result.error.code}`);
  return result.value.patientId;
}

async function reminderConsents(patientId: string) {
  const { data, error } = await getAdminClient()
    .from("consent_records")
    .select("status, evidence, recorded_by, channel")
    .eq("patient_id", patientId)
    .eq("consent_type", "appointment_communications");
  if (error) throw new Error(`consent read failed: ${error.code}`);
  return data ?? [];
}

async function bookTomorrow(patientId: string): Promise<string> {
  const { data, error } = await getAdminClient()
    .from("visits")
    .insert({
      tenant_id: clinic.tenantId,
      patient_id: patientId,
      doctor_id: clinic.userId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: new Date(SCAN.getTime() + 24 * HOUR).toISOString(),
      is_overbooked: true,
      estimated_duration_minutes: 15,
      created_by: clinic.userId,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`visit failed: ${error?.code}`);
  return data.id;
}

const remindersOf = (visitId: string) =>
  psql(`select window_h || '|' || status || '|' || coalesce(reason, '-') from public.appointment_reminders where visit_id = '${uuid(visitId)}' order by window_h desc`);
const queueRowsOf = (visitId: string) =>
  psql(`select message_type from public.communication_queue where appointment_id = '${uuid(visitId)}' and message_type = 'appointment_reminder'`);

describe("CLQ-17: the form mapping", () => {
  it("always sends ai_processing_objected false, whatever the caller hands it", () => {
    const legacy = { ...values("Synthetic Mapping"), aiObjected: true } as QuickRegisterValues;
    expect(quickRegisterToPatientInput(legacy).ai_processing_objected).toBe(false);
    expect(quickRegisterToPatientInput(values("Synthetic Mapping")).ai_processing_objected).toBe(false);
    expect(quickRegisterToPatientInput(values("Synthetic Mapping", { remindersConsent: true })).appointment_reminders_consent).toBe(true);
    expect(quickRegisterToPatientInput(values("Synthetic Mapping", { remindersConsent: false })).appointment_reminders_consent).toBe(false);
  });
});

describe("CLQ-17: registration through the service, then the reminder producer", () => {
  it("ticked records a staff-attested grant and gets the reminder; unticked records nothing and gets none; neither is AI-objected", async () => {
    const ticked = await register(values(`Synthetic Consent Ticked ${randomUUID().slice(0, 6)}`, { remindersConsent: true }));
    const unticked = await register(values(`Synthetic Consent Unticked ${randomUUID().slice(0, 6)}`, { remindersConsent: false }));

    expect(await reminderConsents(ticked)).toEqual([
      { status: "granted", evidence: "staff_attestation", recorded_by: receptionist.userId, channel: "whatsapp" },
    ]);
    expect(await reminderConsents(unticked)).toEqual([]);

    for (const id of [ticked, unticked]) {
      const { data } = await getAdminClient().from("patients").select("ai_processing_objected, objected_at, objection_recorded_by").eq("id", id).single();
      expect(data).toEqual({ ai_processing_objected: false, objected_at: null, objection_recorded_by: null });
      expect(await auditRows(clinic.tenantId, "patient.ai_objection.set", id)).toEqual([]);
    }

    const tickedVisit = await bookTomorrow(ticked);
    const untickedVisit = await bookTomorrow(unticked);
    psql(`select private.produce_appointment_reminders('${SCAN.toISOString()}', 500)`);

    expect(remindersOf(tickedVisit)).toEqual(["24|queued|-"]);
    expect(queueRowsOf(tickedVisit)).toEqual(["appointment_reminder"]);
    expect(remindersOf(untickedVisit)).toEqual(["24|skipped|CONSENT_MISSING"]);
    expect(queueRowsOf(untickedVisit)).toEqual([]);
  });
});

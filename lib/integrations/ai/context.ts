import "server-only";

import type { ServiceContext } from "@/lib/auth/context";
import { ageInYears, isYmd, todayInTz } from "@/lib/datetime";
import { AiGatewayError } from "./errors";
import type { KnownIdentifiers } from "./pseudonymise";

/**
 * The scribe's context, built on the server from the visit id only (AI_STRATEGY §4.1 step 4, §4.2; 12B-PLAN key link). The client never sends
 * clinical context. One INVOKER read through the caller's own client (RLS applies): a visit the caller cannot see is "not found".
 *
 * Allow-listed structured context: age in years (months under 2), sex, the visit's current vitals (numbers only) and the patient's chronic
 * conditions (short entries only). Never the name, phone, address, ids, date of birth or free-text history.
 *
 * Known identifiers (for pseudonymisation only, never sent): the patient's and guardian's names, the visit doctor's, the caller's and the clinic's
 * names, and the patient's stored phone and id numbers.
 *
 * Refuses (AiGatewayError): a patient who objected to AI processing (`patient_objected`, AI §4.6), a signed, completed or cancelled visit
 * (`record_signed`, Rule H4), a visit that cannot be read (`forbidden`).
 */
export interface ScribeContext {
  patientId: string;
  /** The allow-listed context line given to the model. */
  contextLine: string;
  known: KnownIdentifiers;
}

const VITAL_KEYS = ["systolic", "diastolic", "pulse", "temperature", "spo2", "weight", "height", "respiratory_rate", "bmi", "sugar"] as const;
const CONDITION_SHAPE = /^[\p{L}0-9 .,'()/+-]{1,60}$/u;

function ageOf(dob: string | null, age: number | null, todayYmd: string): string | null {
  if (dob && isYmd(dob) && isYmd(todayYmd)) {
    const [dy, dm, dd] = dob.split("-").map(Number);
    const [ty, tm, td] = todayYmd.split("-").map(Number);
    let months = (ty - dy) * 12 + (tm - dm);
    if (td < dd) months -= 1;
    if (months < 0) return null;
    return months < 24 ? `${months} months` : `${ageInYears(dob, todayYmd) ?? Math.floor(months / 12)} years`;
  }
  if (typeof age === "number" && age >= 0 && age < 130) return `${age} years`;
  return null;
}

interface VisitRow {
  id: string;
  status: string;
  signed_at: string | null;
  patient_id: string;
  doctor: { full_name: string | null } | null;
  tenant: { name: string | null } | null;
  patient: {
    full_name: string | null;
    guardian_name: string | null;
    phone: string | null;
    guardian_phone: string | null;
    abha_id: string | null;
    national_health_id: string | null;
    date_of_birth: string | null;
    age: number | null;
    sex: string | null;
    chronic_conditions: string[] | null;
    address: { line1?: unknown; pincode?: unknown } | null;
    ai_processing_objected: boolean;
  } | null;
  notes: Array<{ vitals: Record<string, unknown> | null }> | { vitals: Record<string, unknown> | null } | null;
}

export async function buildScribeContext(ctx: ServiceContext, visitId: string, now: number = Date.now()): Promise<ScribeContext> {
  const [visitRes, meRes] = await Promise.all([
    ctx.db
      .from("visits")
      .select(
        "id, status, signed_at, patient_id, " +
          "doctor:memberships!visits_tenant_doctor_fkey(full_name), tenant:tenants(name), " +
          "patient:patients!visits_tenant_patient_fkey(full_name, guardian_name, phone, guardian_phone, abha_id, national_health_id, date_of_birth, age, sex, chronic_conditions, address, ai_processing_objected), " +
          "notes:clinical_notes(vitals)",
      )
      .eq("id", visitId)
      .eq("tenant_id", ctx.tenantId)
      .maybeSingle(),
    ctx.db.from("memberships").select("full_name").eq("tenant_id", ctx.tenantId).eq("user_id", ctx.userId).maybeSingle(),
  ]);
  const visit = visitRes.data as unknown as VisitRow | null;
  if (visitRes.error || !visit || !visit.patient) throw new AiGatewayError("forbidden");
  const patient = visit.patient;

  // AI §4.6: the patient objected → the context builder refuses (step 4), before any quota or provider step.
  if (patient.ai_processing_objected) throw new AiGatewayError("patient_objected");
  // Rule H4: no scribe on a sealed record (signed and not reopened), or a completed or cancelled visit.
  if (visit.status === "completed" || visit.status === "cancelled" || (visit.signed_at !== null && visit.status !== "in_consultation")) {
    throw new AiGatewayError("record_signed");
  }

  const notes = Array.isArray(visit.notes) ? visit.notes[0] : visit.notes;
  const vitals = notes?.vitals ?? {};
  const parts: string[] = [];
  const age = ageOf(patient.date_of_birth, patient.age, todayInTz("Asia/Kolkata", now));
  if (age) parts.push(`age: ${age}`);
  if (patient.sex === "male" || patient.sex === "female" || patient.sex === "other") parts.push(`sex: ${patient.sex}`);
  const vitalBits = VITAL_KEYS.flatMap((k) => (typeof vitals[k] === "number" && Number.isFinite(vitals[k]) ? [`${k} ${vitals[k] as number}`] : []));
  if (vitalBits.length) parts.push(`vitals: ${vitalBits.join(", ")}`);
  const conditions = (patient.chronic_conditions ?? []).filter((c) => typeof c === "string" && CONDITION_SHAPE.test(c.trim())).slice(0, 10);
  if (conditions.length) parts.push(`known conditions: ${conditions.map((c) => c.trim()).join(", ")}`);

  const names: KnownIdentifiers["names"] = [];
  if (patient.full_name) names.push({ kind: "PATIENT", value: patient.full_name });
  if (patient.guardian_name) names.push({ kind: "GUARDIAN", value: patient.guardian_name });
  if (visit.doctor?.full_name) names.push({ kind: "DOCTOR", value: visit.doctor.full_name });
  const me = meRes.data as { full_name: string | null } | null;
  if (me?.full_name) names.push({ kind: "DOCTOR", value: me.full_name });
  if (visit.tenant?.name) names.push({ kind: "CLINIC", value: visit.tenant.name });
  // 12B-05a (adversarial M-2): the patient's street line is a known identifier too (its words, as names; the PIN code as a number).
  if (typeof patient.address?.line1 === "string" && patient.address.line1.trim()) names.push({ kind: "ADDRESS", value: patient.address.line1 });
  const pincode = typeof patient.address?.pincode === "string" ? patient.address.pincode : null;
  const numbers = [patient.phone, patient.guardian_phone, patient.abha_id, patient.national_health_id, pincode].filter(
    (n): n is string => typeof n === "string" && n.trim().length > 0,
  );

  return { patientId: visit.patient_id, contextLine: parts.length ? parts.join("; ") : "none", known: { names, numbers } };
}

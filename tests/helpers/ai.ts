/**
 * V2-12B fixtures for the AI gateway specs: a trialing clinic whose owner has opted in, a doctor, a nurse and a receptionist, and a patient
 * with a synthetic name and phone (the known identifiers that must never reach a provider body). Local stack only; synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { getAdminClient } from "./supabase-admin";
import { psql } from "./sql";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "./tenants";
import { clearBucket } from "./rate-limit";
import { AI_TERMS_VERSION } from "@/lib/integrations/ai/terms";

export const SYNTHETIC_PATIENT_NAME = "Ramesh Kumar Qzxtest";
export const SYNTHETIC_PATIENT_PHONE = "+919000000731";
export const SYNTHETIC_GUARDIAN_NAME = "Sunita Qzxguard";

export interface ScribeWorld {
  owner: SeededTenant;
  doctor: SeededTenant;
  nurse: SeededTenant;
  receptionist: SeededTenant;
  patientId: string;
  /** A fresh in-consultation visit of the patient with the doctor. */
  newVisit(status?: string): Promise<string>;
}

export async function seedScribeWorld(label = "AI"): Promise<ScribeWorld> {
  const owner = await seedTenantWithOwner(`Synthetic ${label} Clinic ${randomUUID().slice(0, 6)}`);
  const [doctor, nurse, receptionist] = await Promise.all([
    addMemberToTenant(owner.tenantId, "doctor"),
    addMemberToTenant(owner.tenantId, "nurse"),
    addMemberToTenant(owner.tenantId, "receptionist"),
  ]);
  const admin = getAdminClient();
  await admin.from("memberships").update({ full_name: "Dr Priti Qzxdoc" }).eq("tenant_id", owner.tenantId).eq("user_id", doctor.userId);
  const { data: patient, error } = await admin
    .from("patients")
    .insert({
      tenant_id: owner.tenantId,
      full_name: SYNTHETIC_PATIENT_NAME,
      phone: SYNTHETIC_PATIENT_PHONE,
      guardian_name: SYNTHETIC_GUARDIAN_NAME,
      date_of_birth: "1984-05-17",
      sex: "male",
      chronic_conditions: ["Hypertension"],
      created_by: owner.userId,
    })
    .select("id")
    .single();
  if (error || !patient) throw new Error(`patient seed failed: ${error?.code}`);
  const { error: optErr } = await owner.client.rpc("set_ai_opt_in", { p_tenant: owner.tenantId, p_enabled: true, p_terms_version: AI_TERMS_VERSION });
  if (optErr) throw new Error(`opt-in failed: ${optErr.message}`);

  const newVisit = async (status = "in_consultation"): Promise<string> => {
    const { data, error: vErr } = await admin
      .from("visits")
      .insert({
        tenant_id: owner.tenantId,
        patient_id: patient.id,
        doctor_id: doctor.userId,
        origin_type: "walk_in",
        status,
        estimated_duration_minutes: 15,
        created_by: owner.userId,
      } as never)
      .select("id")
      .single();
    if (vErr || !data) throw new Error(`visit seed failed: ${vErr?.code}`);
    const visitId = (data as { id: string }).id;
    await admin
      .from("clinical_notes")
      .upsert({ tenant_id: owner.tenantId, visit_id: visitId, vitals: { systolic: 130, diastolic: 84, pulse: 88, temperature: 100.4 } } as never, {
        onConflict: "visit_id",
      });
    return visitId;
  };

  return { owner, doctor, nurse, receptionist, patientId: patient.id, newVisit };
}

/** Units used in the clinic's current period for the scribe. */
export function scribeUnits(tenantId: string): number {
  const rows = psql(`select coalesce(sum(units), 0) from public.ai_usage_monthly where tenant_id = '${tenantId}' and feature = 'ai.scribe'`);
  return Number(rows[0] ?? 0);
}

/** Live (unexpired) scribe reservations of the clinic. */
export function liveReservations(tenantId: string): number {
  return Number(psql(`select count(*) from public.ai_quota_reservations where tenant_id = '${tenantId}' and expires_at > now()`)[0] ?? 0);
}

/** The scribe's platform kill switch (single row; restore it in a finally). */
export function setScribeFlag(on: boolean): void {
  psql(`update public.platform_settings set ai_features = ai_features || jsonb_build_object('ai.scribe', ${on ? "true" : "false"}) where id`);
}

export function scribeFlag(): boolean {
  return psql(`select coalesce((ai_features -> 'ai.scribe') = 'true'::jsonb, false) from public.platform_settings where id`)[0] === "t";
}

/** Empties the scribe rate-limit buckets of one user and their clinic (each spec owns its users). */
export function clearAiBuckets(userId: string, tenantId: string): void {
  clearBucket("ai.user", userId);
  clearBucket("ai.tenant", tenantId);
}

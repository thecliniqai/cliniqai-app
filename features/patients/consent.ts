"use server";

import { revalidatePath } from "next/cache";
import { requireServiceContext, resolveServiceContext } from "@/lib/auth/context";
import { contextFailureToAppError } from "@/lib/commands/context-error";
import type { Result as CommandResult } from "@/lib/errors/app-error";
import * as consentService from "./consent-service";
import type { CurrentConsentState, RecordConsentValue } from "./consent-service";
import { markAction } from "@/lib/observability/db-timing";

export type { ConsentType, ConsentPurpose, CurrentConsentState, RecordConsentValue } from "./consent-service";

// Each action authenticates and checks permission before it reads any input and derives the tenant and actor from
// the session (ADR-0005 D1); the server-only service does the work. Failure shapes are unchanged.

function revalidate(path: string) {
  try {
    revalidatePath(path);
  } catch {
    // Outside a Next.js request (tests) revalidation is a no-op
  }
}

/**
 * V2-12A 12A-03 (D-5): the "WhatsApp appointment reminders (patient agreed)" box on the booking sheet and the patient record. One
 * staff-attested `appointment_communications` record through `record_consent`; `clientRequestId` is required (a retry replays).
 */
export async function recordReminderConsent(
  patientId: string,
  status: "granted" | "withdrawn",
  clientRequestId: string
): Promise<CommandResult<RecordConsentValue>> {
  await markAction("patients_consent.record_reminder_consent");
  const resolved = await resolveServiceContext("patients:edit");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await consentService.recordConsent(
    resolved.ctx,
    { patientId, purpose: "appointment_communications", status },
    clientRequestId
  );
  if (result.ok) revalidate(`/patients/${patientId}`);
  return result;
}

/** The reminder opt-in's current state (`none` until something is recorded). `patients:view`; throws when not permitted, as the read above. */
export async function getReminderConsent(patientId: string): Promise<CurrentConsentState["status"]> {
  await markAction("patients_consent.get_reminder_consent");
  const ctx = await requireServiceContext("patients:view");
  return (await consentService.getCurrentConsent(ctx, patientId, "appointment_communications")).status;
}

/** Latest consent state for a purpose. Throws when unauthenticated or not permitted, as before. */
export async function getCurrentConsent(patientId: string, consentType: string): Promise<CurrentConsentState> {
  await markAction("patients_consent.get_current_consent");
  const ctx = await requireServiceContext("patients:view");
  return consentService.getCurrentConsent(ctx, patientId, consentType);
}

export async function grantConsent(
  patientId: string,
  consentType: string,
  note?: string
): Promise<{ success: boolean; error?: string }> {
  await markAction("patients_consent.grant_consent");
  const resolved = await resolveServiceContext("patients:edit");
  if (!resolved.ok) return { success: false, error: resolved.error };
  const result = await consentService.grantConsent(resolved.ctx, patientId, consentType, note);
  if (result.success) revalidate(`/patients/${patientId}`);
  return result;
}

export async function withdrawConsent(
  patientId: string,
  consentType: string,
  reason?: string
): Promise<{ success: boolean; error?: string }> {
  await markAction("patients_consent.withdraw_consent");
  const resolved = await resolveServiceContext("patients:edit");
  if (!resolved.ok) return { success: false, error: resolved.error };
  const result = await consentService.withdrawConsent(resolved.ctx, patientId, consentType, reason);
  if (result.success) revalidate(`/patients/${patientId}`);
  return result;
}

/**
 * Toggles a patient's single global consent status under DPDP Act 2023 D-15 (append-only records for 'global',
 * 'treatment' and 'data_sharing').
 */
export async function toggleGlobalConsent(
  patientId: string,
  targetStatus: "granted" | "withdrawn",
  note?: string
): Promise<{ success: boolean; error?: string }> {
  await markAction("patients_consent.toggle_global_consent");
  const resolved = await resolveServiceContext("patients:edit");
  if (!resolved.ok) return { success: false, error: resolved.error };
  const result = await consentService.toggleGlobalConsent(resolved.ctx, patientId, targetStatus, note);
  if (result.success) revalidate(`/patients/${patientId}`);
  return result;
}

"use server";

import { resolveServiceContext } from "@/lib/auth/context";
import { contextFailureToAppError } from "@/lib/commands/context-error";
import type { Result } from "@/lib/errors/app-error";
import { appError } from "@/lib/errors/app-error";
import { markAction } from "@/lib/observability/db-timing";
import * as profileService from "./profile-service";
import type { PatientProfile } from "./profile-schema";

// V2-11 11-02: the patient record's writes and its one re-read. Each action authenticates and checks permission before it reads any input and derives
// the tenant and actor from the session (ADR-0005 D1); the server-only service does the work. None revalidates a path: the record's tabs apply the
// answer they get (09E R-11), so a save never re-renders the record's layout (which writes `patient.view` once per opening, D-3).

/** Voids a patient document (D-5): `public.void_patient_document`, labs:edit; the same request id replays the first answer. */
export async function voidPatientDocumentAction(
  input: { documentId: string; reason: string },
  clientRequestId: string,
): Promise<Result<profileService.VoidDocumentValue>> {
  await markAction("patients.void_patient_document");
  const resolved = await resolveServiceContext("labs:edit");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  return profileService.voidPatientDocument(resolved.ctx, input, clientRequestId);
}

/** Sets or clears the patient's objection to AI-assisted processing (08 hand-off): patients:edit; clearing is a doctor's or the owner's (database rule). */
export async function setPatientAiObjectionAction(
  input: { patientId: string; objected: boolean },
  // The confirm-class helper sends one id per submit; the write is idempotent by value, so the id is not needed by the database.
  clientRequestId: string,
): Promise<Result<{ aiObjected: boolean; aiObjectedAt: string | null }>> {
  await markAction("patients.set_patient_ai_objection");
  const resolved = await resolveServiceContext("patients:edit");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  void clientRequestId;
  return profileService.setPatientAiObjection(resolved.ctx, input.patientId, input.objected);
}

/**
 * The patient's allergy list read again after the allergy editor met a conflict (no `patient.view` row: the record is already open).
 * V2-11 11-07 (review I L-6): the answer is the allergy list only (it was the whole profile, unaudited).
 */
export async function reloadPatientAllergies(patientId: string): Promise<Result<{ allergies: string[] | null }>> {
  await markAction("patients.reload_patient_allergies");
  const resolved = await resolveServiceContext("patients:view");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const read = await profileService.readPatientProfile(resolved.ctx, patientId, false);
  if (read.status === "ok") return { ok: true, value: { allergies: read.profile.patient.allergies } };
  return { ok: false, error: appError(read.status === "missing" ? "NOT_FOUND" : "INTERNAL", { message: profileService.PROFILE_MESSAGES.FAILED }) };
}

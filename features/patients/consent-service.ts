import "server-only";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertPerm, hasPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { callCommand } from "@/lib/commands/call-command";
import { clientRequestIdSchema } from "@/lib/commands/request-id";
import type { DbErrorMessages } from "@/lib/db/errors";
import { appError, type Result } from "@/lib/errors/app-error";
import { clientErrorMessage } from "@/lib/errors/client-message";

/**
 * Consent v2 (V2-12A 12A-03, P1-12, D-4, D-5; migration 000161). Every write is one `public.record_consent` command: the database checks
 * the clinic, `patients:edit`, the purpose and the evidence, forces `recorded_by` to the session's user, replays a repeated request id and
 * writes the audit row in the same transaction. Records are append-only; the latest record per purpose wins.
 *
 * Purposes (`private.consent_purposes()`): treatment, appointment_communications, document_sharing_via_link, referral_history_sharing,
 * ai_assistance. The legacy values stay readable: `global` reads as treatment and `data_sharing` as referral_history_sharing.
 */

export type ConsentPurpose =
  | "treatment"
  | "appointment_communications"
  | "document_sharing_via_link"
  | "referral_history_sharing"
  | "ai_assistance";

/** The legacy names the current consent card still uses; each maps to its v2 purpose. */
export type ConsentType = ConsentPurpose | "data_sharing" | "global";

const LEGACY_PURPOSE: Record<string, ConsentPurpose> = {
  global: "treatment",
  data_sharing: "referral_history_sharing",
};

const PURPOSES: readonly ConsentPurpose[] = [
  "treatment",
  "appointment_communications",
  "document_sharing_via_link",
  "referral_history_sharing",
  "ai_assistance",
];

export function toConsentPurpose(type: string): ConsentPurpose | null {
  if ((PURPOSES as readonly string[]).includes(type)) return type as ConsentPurpose;
  return LEGACY_PURPOSE[type] ?? null;
}

/** The legacy rows a v2 purpose also reads (same rule as private.consent_state). */
function storedNames(purpose: ConsentPurpose): string[] {
  if (purpose === "treatment") return ["treatment", "global"];
  if (purpose === "referral_history_sharing") return ["referral_history_sharing", "data_sharing"];
  return [purpose];
}

export interface CurrentConsentState {
  consentType: string;
  status: "granted" | "withdrawn" | "none";
  recordedAt?: string;
  note?: string | null;
}

/** Fixed, data-free texts for `record_consent` by reason or code. */
export const RECORD_CONSENT_MESSAGES = {
  NOT_FOUND: "Patient not found or access denied.",
  FORBIDDEN: "You do not have permission to record consent.",
  VALIDATION_FAILED: "This consent cannot be recorded.",
  // V2-13 D-11: a minor's reminder consent is given by the parent or guardian on the patient's record.
  GUARDIAN_REQUIRED: "This patient is under 18. Add the parent or guardian's name and relationship to the patient's details first.",
  PATIENT_RESTRICTED: "This patient's record is restricted and cannot be changed.",
  LOCK_TIMEOUT: "The patient record is busy. Try again.",
  IDEMPOTENCY_MISMATCH: "This was already submitted with different details. Refresh and try again.",
  INTERNAL: "Failed to record consent.",
} as const satisfies DbErrorMessages;

const recordConsentResultSchema = z.object({
  consent_id: z.string().guid(),
  purpose: z.string(),
  status: z.enum(["granted", "withdrawn"]),
  recorded_at: z.string(),
  replayed: z.boolean(),
});

export interface RecordConsentValue {
  consentId: string;
  status: "granted" | "withdrawn";
  replayed: boolean;
}

/** One staff-attested consent record through `public.record_consent` (the only member writer). */
export async function recordConsent(
  ctx: ServiceContext,
  input: { patientId: string; purpose: ConsentPurpose; status: "granted" | "withdrawn" },
  clientRequestId: string
): Promise<Result<RecordConsentValue>> {
  const id = clientRequestIdSchema.safeParse(clientRequestId);
  const patient = z.string().guid().safeParse(input.patientId);
  if (!id.success || !patient.success || !PURPOSES.includes(input.purpose) || !["granted", "withdrawn"].includes(input.status)) {
    return { ok: false, error: appError("VALIDATION_FAILED", { message: RECORD_CONSENT_MESSAGES.VALIDATION_FAILED }) };
  }
  if (!hasPerm(ctx.roles, "patients:edit")) {
    return { ok: false, error: appError("FORBIDDEN", { message: RECORD_CONSENT_MESSAGES.FORBIDDEN }) };
  }
  const outcome = await callCommand(
    ctx,
    "record_consent",
    {
      p_patient_id: input.patientId,
      p_purpose: input.purpose,
      p_status: input.status,
      p_notice_version: null,
      p_evidence: "staff_attestation",
      p_client_request_id: clientRequestId,
    },
    recordConsentResultSchema,
    RECORD_CONSENT_MESSAGES,
    { event: "patients.record_consent.failed" }
  );
  if (!outcome.ok) return outcome;
  return { ok: true, value: { consentId: outcome.value.consent_id, status: outcome.value.status, replayed: outcome.value.replayed } };
}

/**
 * Latest consent state for a purpose (a legacy name reads its v2 purpose and the legacy rows), ordered by recorded_at DESC, id DESC.
 * Immutable history: previous rows are never overwritten.
 */
export async function getCurrentConsent(ctx: ServiceContext, patientId: string, consentType: string): Promise<CurrentConsentState> {
  assertPerm(ctx.roles, "patients:view");
  const purpose = toConsentPurpose(consentType);
  if (!purpose) return { consentType, status: "none" };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (ctx.db.from("consent_records") as any)
    .select("status, recorded_at, note")
    .eq("tenant_id", ctx.tenantId)
    .eq("patient_id", patientId)
    .in("consent_type", storedNames(purpose))
    .order("recorded_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return { consentType, status: "none" };
  return { consentType, status: data.status, recordedAt: data.recorded_at, note: data.note };
}

async function recordMany(
  ctx: ServiceContext,
  patientId: string,
  purposes: ConsentPurpose[],
  status: "granted" | "withdrawn",
  fallback: string
): Promise<{ success: boolean; error?: string }> {
  try {
    assertPerm(ctx.roles, "patients:edit");
    for (const purpose of purposes) {
      // These card toggles carry no request id from the client: each record is its own request (a retry appends one more
      // record of the same state, which the latest-wins rule reads the same).
      const result = await recordConsent(ctx, { patientId, purpose, status }, randomUUID());
      if (!result.ok) return { success: false, error: result.error.message || fallback };
    }
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: clientErrorMessage(err, fallback, "patients.record_consent.failed") };
  }
}

export async function grantConsent(
  ctx: ServiceContext,
  patientId: string,
  consentType: string,
  // The free-text note is no longer stored: a consent record carries fixed fields only (purpose, status, evidence, notice, language).
  _note?: string
): Promise<{ success: boolean; error?: string }> {
  const purpose = toConsentPurpose(consentType);
  if (!purpose) return { success: false, error: RECORD_CONSENT_MESSAGES.VALIDATION_FAILED };
  return recordMany(ctx, patientId, [purpose], "granted", "Failed to record consent.");
}

export async function withdrawConsent(
  ctx: ServiceContext,
  patientId: string,
  consentType: string,
  _reason?: string
): Promise<{ success: boolean; error?: string }> {
  const purpose = toConsentPurpose(consentType);
  if (!purpose) return { success: false, error: RECORD_CONSENT_MESSAGES.VALIDATION_FAILED };
  return recordMany(ctx, patientId, [purpose], "withdrawn", "Failed to record consent withdrawal.");
}

/**
 * The consent card's single switch (DPDP Act 2023 D-15): granting records treatment and referral history sharing; withdrawing records
 * those two and also withdraws appointment communications and document sharing by link, so outbound messages stop (the card says so).
 * The reminder opt-in is never granted by this switch: it needs the patient's own agreement (the reminder checkbox, D-5).
 */
export async function toggleGlobalConsent(
  ctx: ServiceContext,
  patientId: string,
  targetStatus: "granted" | "withdrawn",
  _note?: string
): Promise<{ success: boolean; error?: string }> {
  const purposes: ConsentPurpose[] =
    targetStatus === "granted"
      ? ["treatment", "referral_history_sharing"]
      : ["treatment", "referral_history_sharing", "appointment_communications", "document_sharing_via_link"];
  return recordMany(ctx, patientId, purposes, targetStatus, "Failed to toggle global consent.");
}

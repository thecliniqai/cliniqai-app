"use client";

/**
 * The AI objection's copy and the registration notice (V2-08 08-02, R-12, AI-03; AI_STRATEGY §4.6; CLQ-17).
 *
 * CLQ-17 (PO D1/D2, 2026-12-11): registration no longer carries the objection checkbox. A new patient is registered "not objected"
 * (`ai_processing_objected = false`); the objection is set or cleared only on the patient record (Overview tab) and in the consult
 * patient header. Registration keeps the patient notice as plain text (`AiPatientNotice`, no control), so the §4.6 notice duty
 * still holds at registration.
 *
 * The file is one of the AI-02 labelled files of `scripts/ci/ai-l1-greps.mjs`: it is the only place in the registration form and
 * the record's Overview tab that may say "AI" (L1-R5).
 */
// The same words as lib/integrations/ai/terms.ts (AI_OBJECTION_LABEL, AI_PATIENT_NOTICE; asserted equal in tests/security/ai-containment.spec.ts),
// kept as literals so this stays the AI-02 labelled file the L1 checks expect.
export const AI_OBJECTION_LABEL = "Patient does not want AI used on their records";
export const AI_OBJECTION_NOTICE =
  "An AI tool may help the doctor write notes. Names and phone numbers are removed first, and it runs in India. You can ask the clinic not to use AI for your records.";
/**
 * The patient record's objection card (V2-11 11-02, Overview tab) takes its copy from here, so the AI label stays in
 * this AI-02 labelled file and the profile tab itself carries no "AI" copy (L1-R5).
 */
export const AI_OBJECTION_CARD_TITLE = "AI-assisted features";
export const AI_OBJECTION_OFF_NOTE = "AI-assisted features stay off for this patient.";
export const AI_OBJECTION_RECORDED = "Objection to AI-assisted features recorded";
export const AI_OBJECTION_CLEARED = "Objection to AI-assisted features cleared";
/** CLQ-17: the record's explicit state line. */
export const AI_OBJECTION_STATE_ALLOWED = "Allowed";
export const AI_OBJECTION_STATE_NOT_ALLOWED = "Not allowed";

/** The Overview card's state line: "Allowed, no objection recorded." / "Not allowed, patient objected on 11 Dec 2026. AI-assisted …". */
export function aiObjectionStateText(objected: boolean, objectedOn: string | null): { state: string; detail: string } {
  if (!objected) return { state: AI_OBJECTION_STATE_ALLOWED, detail: "no objection recorded." };
  return {
    state: AI_OBJECTION_STATE_NOT_ALLOWED,
    detail: `patient objected${objectedOn ? ` on ${objectedOn}` : ""}. ${AI_OBJECTION_OFF_NOTE}`,
  };
}

/** The registration notice (CLQ-17 D1): plain text, no control. */
export function AiPatientNotice({ className }: { className?: string }) {
  return (
    <p className={className ?? "text-label text-fg-muted"} data-ai-patient-notice="">
      {AI_OBJECTION_NOTICE}
    </p>
  );
}

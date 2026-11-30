"use client";

import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";

/**
 * AiObjectionField (V2-08 08-02, R-12, AI-03; AI_STRATEGY §4.6): the registration checkbox that records a patient's
 * objection to AI-assisted processing of their records, with the patient notice under it (final wording, AI-17, V2-12B 12B-02:
 * lib/integrations/ai/terms.ts, versioned with the AI terms). Clearing the objection later is an owner or doctor action (migration 000094), so
 * the field only ever sets it. The file is one of the AI-02 labelled files of `scripts/ci/ai-l1-greps.mjs`: it is the
 * only place in the registration form that may say "AI".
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

export interface AiObjectionFieldProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}

export function AiObjectionField({ checked, onCheckedChange, disabled }: AiObjectionFieldProps) {
  const noticeId = useId();
  return (
    <div className="grid gap-1" data-ai-objection="">
      <Checkbox
        label={AI_OBJECTION_LABEL}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-describedby={noticeId}
      />
      <p id={noticeId} className="text-label text-fg-muted">
        {AI_OBJECTION_NOTICE}
      </p>
    </div>
  );
}

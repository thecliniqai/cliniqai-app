"use client";

import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { AI_OBJECTION_LABEL as TERMS_OBJECTION_LABEL, AI_PATIENT_NOTICE } from "@/lib/integrations/ai/terms";

/**
 * AiObjectionField (V2-08 08-02, R-12, AI-03; AI_STRATEGY §4.6): the registration checkbox that records a patient's
 * objection to AI-assisted processing of their records, with the patient notice under it (final wording, AI-17, V2-12B 12B-02:
 * lib/integrations/ai/terms.ts, versioned with the AI terms). Clearing the objection later is an owner or doctor action (migration 000094), so
 * the field only ever sets it. The file is one of the AI-02 labelled files of `scripts/ci/ai-l1-greps.mjs`: it is the
 * only place in the registration form that may say "AI".
 */
export const AI_OBJECTION_LABEL = TERMS_OBJECTION_LABEL;
export const AI_OBJECTION_NOTICE = AI_PATIENT_NOTICE;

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

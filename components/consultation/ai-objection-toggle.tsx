"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Switch } from "@/components/ui/switch";
import { setPatientAiObjectionAction } from "@/features/patients/profile-actions";
import { AI_OBJECTION_LABEL } from "@/lib/integrations/ai/terms";

/**
 * The patient's objection to AI processing, in the consult (12B-PLAN D-10; AI_STRATEGY §4.6). It takes effect at once (a Switch): the action writes
 * through the patient-update path and the page is read again, so the scribe's entry point disappears for an objected patient. Clearing is a doctor,
 * receptionist or owner action (the database refuses others, 000094); the message says so.
 */
export function AiObjectionToggle({ patientId, objected }: { patientId: string; objected: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState(objected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-1" data-testid="ai-objection-toggle">
      <Switch
        label={AI_OBJECTION_LABEL}
        checked={value}
        disabled={busy}
        onCheckedChange={async (next: boolean) => {
          setBusy(true);
          setError(null);
          // V2-11 11-07 (FF-15): the record's command (one id per change; the write is idempotent by value).
          const result = await setPatientAiObjectionAction({ patientId, objected: next }, crypto.randomUUID());
          setBusy(false);
          if (!result.ok) {
            setError(result.error.message);
            return;
          }
          setValue(result.value.aiObjected);
          router.refresh();
        }}
      />
      {error ? (
        <p role="alert" className="text-label text-danger-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}

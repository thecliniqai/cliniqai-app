"use client";

import { useEffect, useId, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { getReminderConsent, recordReminderConsent } from "@/features/patients/consent";
import { useCommand } from "@/lib/commands/use-command";
import { WhatsAppGlyph } from "./whatsapp-glyph";

/**
 * The WhatsApp appointment-reminder opt-in (V2-12A 12A-03; CLQ-17). One small standalone component so the patient record keeps it as is:
 *
 * - `ReminderConsentField`: the controlled box for a form that submits it with something else (QuickRegisterForm: the registration
 *   command records it with the patient as a staff-attested `appointment_communications` grant). CLQ-17 (PO D3, 2026-12-11, risk
 *   accepted; overrides V2-12A D-5 "default unticked"): the registration form starts it TICKED; unticked records nothing.
 * - `ReminderConsentControl`: the box that records itself (`record_consent`, staff attestation) on the booking sheet, shown only while
 *   nothing is recorded yet (`onlyWhenUnrecorded`), and on the patient record, where unticking records a withdrawal. It always shows
 *   the recorded state (never pre-ticked).
 *
 * CLQ-17 Part 2: one compact row, the checkbox, the official WhatsApp glyph and a short label; the longer notice is the checkbox's
 * accessible description (screen readers) and the row's tooltip (pointer), so the form keeps no paragraph for it.
 */
export const REMINDER_CONSENT_LABEL = "WhatsApp reminders: patient agreed";
export const REMINDER_CONSENT_NOTICE =
  "Keep ticked only if the patient agreed to get appointment reminders on WhatsApp. They can reply STOP at any time.";

export interface ReminderConsentFieldProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}

export function ReminderConsentField({ checked, onCheckedChange, disabled }: ReminderConsentFieldProps) {
  const noticeId = useId();
  return (
    <div className="flex items-center" data-reminder-consent="" title={REMINDER_CONSENT_NOTICE}>
      <Checkbox
        label={
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <WhatsAppGlyph className="shrink-0" />
            {REMINDER_CONSENT_LABEL}
          </span>
        }
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-describedby={noticeId}
      />
      <span id={noticeId} className="sr-only">
        {REMINDER_CONSENT_NOTICE}
      </span>
    </div>
  );
}

type ConsentStatus = "granted" | "withdrawn" | "none";

export interface ReminderConsentControlProps {
  patientId: string;
  /** Booking sheet: render nothing once a record exists (granted or withdrawn: the patient record is where it changes). */
  onlyWhenUnrecorded?: boolean;
}

export const REMINDER_CONSENT_FAILED_TEXT = "Couldn't save the reminder choice. Try again.";

export function ReminderConsentControl({ patientId, onlyWhenUnrecorded = false }: ReminderConsentControlProps) {
  const command = useCommand();
  // The status as read for this patient; `null` until the read answers (a failed read hides the box: it is optional).
  const [read, setRead] = useState<{ patientId: string; status: ConsentStatus | null } | null>(null);
  // What this session recorded (shown at once; the booking sheet keeps the box visible after a tick).
  const [saved, setSaved] = useState<{ patientId: string; status: ConsentStatus } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    getReminderConsent(patientId)
      .then((status) => live && setRead({ patientId, status }))
      .catch(() => live && setRead({ patientId, status: null }));
    return () => {
      live = false;
    };
  }, [patientId]);

  const initial = read?.patientId === patientId ? read.status : undefined;
  const current = saved?.patientId === patientId ? saved.status : initial;
  if (initial === undefined || initial === null) return null;
  if (onlyWhenUnrecorded && initial !== "none") return null;

  const change = async (next: boolean) => {
    setFailed(false);
    command.reset();
    const status = next ? "granted" : "withdrawn";
    const previous = current ?? "none";
    // Shown at once; put back if the record could not be written.
    setSaved({ patientId, status });
    const result = await command.run((clientRequestId) => recordReminderConsent(patientId, status, clientRequestId));
    if (result.ok) setSaved({ patientId, status: result.value.status });
    else {
      setSaved({ patientId, status: previous });
      setFailed(true);
    }
  };

  return (
    <div className="grid gap-1" data-reminder-consent-control="">
      <ReminderConsentField checked={current === "granted"} disabled={command.pending} onCheckedChange={(next) => void change(next)} />
      {failed && (
        <p role="alert" className="text-label text-danger-fg">
          {command.error?.message || REMINDER_CONSENT_FAILED_TEXT}
        </p>
      )}
    </div>
  );
}

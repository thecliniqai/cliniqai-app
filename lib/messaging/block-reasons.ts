/**
 * The fixed reasons `private.message_governance` (migration 000161, V2-12A 12A-03, D-3) gives for a message it blocks or defers, and the
 * staff-facing copy for each. The rule itself lives only in SQL (no TypeScript twin): this file maps its answer to words.
 * 12A-04 (000162) adds the reminder's send-time reasons of `private.message_claim_check`: VISIT_CHANGED (the visit is no longer booked or
 * confirmed at the reminder's time) and REMINDERS_OFF (the clinic switched reminders off after the reminder was queued); 12A-06a (000164)
 * adds TOO_LATE (the reminder would go out less than 30 min before the appointment).
 */
export const MESSAGE_BLOCK_REASONS = [
  "OPTED_OUT",
  "CONSENT_WITHDRAWN",
  "CONSENT_MISSING",
  "PATIENT_RESTRICTED",
  "CLINIC_LOCKED",
  "QUOTA_EXCEEDED",
  "TYPE_UNKNOWN",
  // V2-12A 12A-04 (000162): send-time reminder checks in private.message_claim_check.
  "VISIT_CHANGED",
  "REMINDERS_OFF",
  // V2-12A 12A-06a M-6 (000164): a reminder later than 30 min before its appointment is not sent.
  "TOO_LATE",
] as const;

export type MessageBlockReason = (typeof MESSAGE_BLOCK_REASONS)[number];

/** What the staff member who asked for the message reads when governance blocked it. Fixed, data-free. */
export const MESSAGE_BLOCK_COPY: Record<MessageBlockReason, string> = {
  OPTED_OUT: "The patient asked not to receive WhatsApp messages. Nothing was sent.",
  CONSENT_WITHDRAWN: "The patient withdrew consent for these messages. Nothing was sent.",
  CONSENT_MISSING: "The patient has not agreed to these messages. Nothing was sent.",
  PATIENT_RESTRICTED: "Messages to this patient are restricted. Nothing was sent.",
  CLINIC_LOCKED: "Messaging is paused while the clinic's subscription is inactive. Nothing was sent.",
  // CLQ-16: the limit is on automated appointment reminders only; a reminder that comes due at the limit is skipped, not sent later.
  QUOTA_EXCEEDED: "This month's appointment reminder limit is reached, so the reminder was skipped. Other messages still go.",
  TYPE_UNKNOWN: "This message cannot be sent. Nothing was sent.",
  VISIT_CHANGED: "The appointment was rescheduled, cancelled or missed, so its reminder was not sent.",
  REMINDERS_OFF: "Appointment reminders are switched off for this clinic, so the reminder was not sent.",
  TOO_LATE: "The reminder could not go out in time before the appointment, so it was not sent.",
};

/** A deferred message (automated, inside the clinic's quiet hours): it is queued for the end of quiet hours. */
export const MESSAGE_QUIET_HOURS_COPY = "Queued for the end of the clinic's quiet hours.";

export function isMessageBlockReason(value: unknown): value is MessageBlockReason {
  return typeof value === "string" && (MESSAGE_BLOCK_REASONS as readonly string[]).includes(value);
}

/** The copy for a reason from the database; an unknown value reads as the generic refusal. */
export function messageBlockCopy(reason: unknown): string {
  return isMessageBlockReason(reason) ? MESSAGE_BLOCK_COPY[reason] : MESSAGE_BLOCK_COPY.TYPE_UNKNOWN;
}

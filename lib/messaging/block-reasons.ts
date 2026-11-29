/**
 * The fixed reasons `private.message_governance` (migration 000161, V2-12A 12A-03, D-3) gives for a message it blocks or defers, and the
 * staff-facing copy for each. The rule itself lives only in SQL (no TypeScript twin): this file maps its answer to words.
 */
export const MESSAGE_BLOCK_REASONS = [
  "OPTED_OUT",
  "CONSENT_WITHDRAWN",
  "CONSENT_MISSING",
  "PATIENT_RESTRICTED",
  "CLINIC_LOCKED",
  "QUOTA_EXCEEDED",
  "TYPE_UNKNOWN",
] as const;

export type MessageBlockReason = (typeof MESSAGE_BLOCK_REASONS)[number];

/** What the staff member who asked for the message reads when governance blocked it. Fixed, data-free. */
export const MESSAGE_BLOCK_COPY: Record<MessageBlockReason, string> = {
  OPTED_OUT: "The patient asked not to receive WhatsApp messages. Nothing was sent.",
  CONSENT_WITHDRAWN: "The patient withdrew consent for these messages. Nothing was sent.",
  CONSENT_MISSING: "The patient has not agreed to these messages. Nothing was sent.",
  PATIENT_RESTRICTED: "Messages to this patient are restricted. Nothing was sent.",
  CLINIC_LOCKED: "Messaging is paused while the clinic's subscription is inactive. Nothing was sent.",
  QUOTA_EXCEEDED: "This month's message limit is reached, so automated messages are paused.",
  TYPE_UNKNOWN: "This message cannot be sent. Nothing was sent.",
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

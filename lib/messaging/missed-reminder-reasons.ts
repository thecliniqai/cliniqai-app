/**
 * CLQ-16: the short staff-facing reason for an appointment reminder that was not sent (public.appointment_reminders.reason: a governance
 * reason of private.message_governance / message_claim_check, or a producer or delivery reason of migration 000162). Fixed, data-free.
 */
const MISSED_REMINDER_REASON_TEXT: Record<string, string> = {
  QUOTA_EXCEEDED: "Skipped: this month's reminder limit was reached",
  CONSENT_MISSING: "Not sent: the patient has not agreed to reminders",
  CONSENT_WITHDRAWN: "Not sent: the patient withdrew consent",
  OPTED_OUT: "Not sent: the patient opted out of WhatsApp",
  NO_MOBILE: "Not sent: no valid mobile number",
  DELIVERY_FAILED: "Not delivered: WhatsApp delivery failed",
  TOO_LATE: "Not sent: it could not go out in time",
};

export function missedReminderReasonText(reason: string | null | undefined): string {
  return (reason && MISSED_REMINDER_REASON_TEXT[reason]) || "Not sent";
}

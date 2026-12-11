/**
 * CLQ-16 (PO 2026-12-11): the clinic owner's appointment-reminder limit notice, once per calendar month at 80 % and once at 100 % of the
 * month's limit (the reminder.scan job; claimed in ops.reminder_limit_warnings). It carries the clinic name (escaped), the month, the count
 * and the limit only: no patient, no link (the in-app paths are named as text, like the billing notices), no code.
 */
import type { EmailTag } from "../types";

export type ReminderLimitThreshold = 80 | 100;

export interface ReminderLimitNoticeInput {
  threshold: ReminderLimitThreshold;
  clinicName: string;
  /** The calendar month, its first day (YYYY-MM-01, clinic zone). */
  month: string;
  sent: number;
  limit: number;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function monthText(ymd: string): string {
  const match = /^(\d{4})-(\d{2})-01$/.exec(ymd);
  if (!match) return "this month";
  return `${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function lines(input: ReminderLimitNoticeInput): { subject: string; body: string[] } {
  const month = monthText(input.month);
  const other = "Booking confirmations, receipts, prescription and lab report links and other messages your staff send are not limited and still go.";
  if (input.threshold === 100) {
    return {
      subject: `Appointment reminder limit reached for ${month}`,
      body: [
        `${input.clinicName} has sent ${input.sent} of its ${input.limit} automated appointment reminders for ${month}.`,
        `Until the month ends, reminders that come due are skipped and are not sent later. ${other}`,
        "Your staff can see the appointments whose reminder was skipped in ClinicOS under Schedule → Missed reminders (/schedule/missed-reminders) and call those patients. To raise the limit, contact ClinicOS support.",
      ],
    };
  }
  return {
    subject: `${input.sent} of ${input.limit} appointment reminders used for ${month}`,
    body: [
      `${input.clinicName} has sent ${input.sent} of its ${input.limit} automated appointment reminders for ${month} (80 % or more).`,
      `When the limit is reached, reminders that come due are skipped until the month ends and are not sent later. ${other}`,
      "To raise the limit, contact ClinicOS support. You can see this month's count in ClinicOS under Settings → Clinic (/settings/clinic).",
    ],
  };
}

export function renderReminderLimitNotice(input: ReminderLimitNoticeInput): { subject: string; html: string; text: string; tag: EmailTag } {
  const { subject, body } = lines(input);
  return {
    subject,
    tag: "reminder-limit-notice",
    html: [`<h2>${escapeHtml(subject)}</h2>`, ...body.map((l) => `<p>${escapeHtml(l)}</p>`)].join("\n") + "\n",
    text: [subject, "", ...body].join("\n") + "\n",
  };
}

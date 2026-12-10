import { formatClinicTime } from "@/lib/datetime/format";
import { en } from "@/messages/en";

/**
 * The reasons `register_and_book` (V2-07 07-03, migration 000098) raises when the doctor's slot is not free: taken by a
 * booked visit (also the exclusion constraint's refusal under a race), outside the clinic-local shifts, or inside a
 * schedule block. All three answer CONFLICT and write nothing; the booking drawer then offers the overbooking
 * confirmation, which re-sends the booking with `is_overbooked`. Client-safe (no server imports).
 * CLQ-9: the sheets now warn before they send (`SlotWarning`, `warningText`); `overbookCauseText` stays for a refusal that still
 * comes back (a race after the check).
 */
export const SLOT_CONFLICT_REASONS: readonly string[] = ["SLOT_TAKEN", "SLOT_OFF_DUTY", "SLOT_BLOCKED"];

/**
 * CLQ-9 (migration 000196, D1): the doctor's day off refuses a booking whatever the overrides. It is not a conflict the dialog
 * offers to override; the sheet shows the command's text instead.
 */
export const SLOT_DAY_OFF = "SLOT_DAY_OFF";

export function isSlotConflictReason(reason: string | undefined): boolean {
  return reason !== undefined && SLOT_CONFLICT_REASONS.includes(reason);
}

/** What the overbook dialog says for each cause (V2-07 07-04a G-4). */
export interface OverbookCauseText {
  title: string;
  description: string;
  headline: string;
  detail: (time: string) => string;
  question: string;
}

const CAUSE_TEXT: Record<string, OverbookCauseText> = {
  SLOT_TAKEN: {
    title: "Slot already booked",
    description: "Double-booking conflict detected (D-06)",
    headline: "Another appointment is already scheduled",
    detail: (time) => `A booking exists at ${time}`,
    question: "Would you like to intentionally overbook this doctor's slot? Overbooked appointments will be flagged on the schedule and marked for special triage.",
  },
  SLOT_OFF_DUTY: {
    title: "Outside doctor's hours",
    description: "The doctor is not on duty at this time",
    headline: "This time is outside the doctor's working hours",
    detail: (time) => `The doctor has no shift at ${time}`,
    question: "Would you like to book it anyway? The appointment will be flagged on the schedule as outside the doctor's hours.",
  },
  SLOT_BLOCKED: {
    title: "Doctor unavailable",
    description: "The doctor has blocked this time",
    headline: "This time is blocked on the doctor's schedule",
    detail: (time) => `A schedule block covers ${time}`,
    question: "Would you like to book into the blocked time anyway?",
  },
};

/** The dialog text for the reason the booking command raised; an unknown or missing reason reads as a taken slot. */
export function overbookCauseText(reason: string | undefined): OverbookCauseText {
  return (reason !== undefined ? CAUSE_TEXT[reason] : undefined) ?? CAUSE_TEXT.SLOT_TAKEN;
}

/** `{name}` placeholders of a copy string filled in; an unknown placeholder is left as it is. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));
}

/**
 * What the booking sheets warn about before they send (CLQ-9): every cause the chosen time has, read before anything is written. `booked` counts the
 * visits already in the slot (overbooked ones included); `hours` is the doctor's shifts of that weekday as text (`formatShifts`); `time` is the clinic
 * wall-clock `HH:mm`; `date` the clinic date.
 */
export interface SlotWarning {
  outside: boolean;
  blocked: boolean;
  booked: number;
  hours: string;
  /** The doctor's hours were not known when the warning was built (a refusal with no board loaded): `hours` is empty for that reason, not a day without hours. */
  hoursUnknown?: boolean;
  doctor: string;
  time: string;
  date: string;
}

export interface SlotWarningText {
  title: string;
  /** One line per cause, in the order outside hours, booked, blocked. */
  lines: string[];
  question: string;
  confirmLabel: string;
}

/** The warning dialog's text (CLQ-9, one combined dialog: 08-NOTES "Overbook confirmation is one dialog"), from `en.scheduling`. */
export function warningText(w: SlotWarning, verb: "Book" | "Move"): SlotWarningText {
  const s = en.scheduling;
  const time = formatClinicTime(w.time);
  const lines: string[] = [];
  if (w.outside) {
    lines.push(
      w.hours
        ? fill(s.warn_outside, { doctor: w.doctor, hours: w.hours })
        : w.hoursUnknown
          ? fill(s.warn_outside_unknown, { doctor: w.doctor })
          : fill(s.warn_outside_none, { doctor: w.doctor }),
    );
  }
  if (w.booked > 0) lines.push(w.booked === 1 ? fill(s.warn_taken_one, { time }) : fill(s.warn_taken_many, { count: w.booked, time }));
  if (w.blocked) lines.push(fill(s.warn_blocked, { time }));
  return {
    title: w.booked > 0 ? s.warn_title_taken : w.outside ? s.warn_title_outside : s.warn_title_blocked,
    lines,
    question: verb === "Move" ? s.warn_question_move : s.warn_question_book,
    confirmLabel: w.booked > 0 ? s.confirm_overbook : fill(s.confirm_anyway, { verb }),
  };
}

/** The flags a confirmed warning sends (G-1: each clears only its own conflict on the server). */
export function warningFlags(w: SlotWarning): { overbook: boolean; offDuty: boolean; block: boolean } {
  return { overbook: w.booked > 0, offDuty: w.outside, block: w.blocked };
}

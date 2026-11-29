import { z } from "zod";
import { DEFAULT_VISIT_DURATION_MINUTES, visitDurationSchema } from "./duration";
import { addDaysYmd, dayWindowUtc, isYmd, rangeWindowUtc, startOfMonthYmd, todayInTz } from "@/lib/datetime";

export const datePresetEnum = z.enum([
  "today",
  "yesterday",
  "last_7_days",
  "this_month",
  "custom",
]);

export type DatePreset = z.infer<typeof datePresetEnum>;

/**
 * Computes the half-open UTC window `[startIso, endIsoExclusive)` of a date preset or custom range, in clinic days of
 * zone `timeZone` (V2-03 03-05). An invalid custom date falls back to today.
 */
export function computeDateRange(
  preset: DatePreset,
  customStart: string | null | undefined,
  customEnd: string | null | undefined,
  timeZone: string,
  referenceDate: Date = new Date()
): { startIso: string; endIsoExclusive: string } {
  const today = todayInTz(timeZone, referenceDate);

  if (preset === "today") {
    return dayWindowUtc(today, timeZone);
  }

  if (preset === "yesterday") {
    return dayWindowUtc(addDaysYmd(today, -1), timeZone);
  }

  if (preset === "last_7_days") {
    return rangeWindowUtc(addDaysYmd(today, -6), today, timeZone);
  }

  if (preset === "this_month") {
    const first = startOfMonthYmd(today);
    const lastOfMonth = addDaysYmd(startOfMonthYmd(addDaysYmd(first, 31)), -1);
    return rangeWindowUtc(first, lastOfMonth, timeZone);
  }

  // Custom preset
  const start = isYmd(customStart) ? customStart : today;
  const end = isYmd(customEnd) ? customEnd : today;
  return rangeWindowUtc(start, end, timeZone);
}

export interface ActiveDoctorOption {
  id: string;
  user_id: string;
  full_name: string;
  qualifications?: string | null;
  specialty?: string | null;
}

/**
 * `register_and_book` input (V2-07 07-03): an existing patient or a new one (the patient form's fields, parsed by
 * `patientSchema` in the service), the doctor's slot, and the overbook / override flags the booking drawer sends.
 */
export const registerAndBookSchema = z
  .object({
    patient_id: z.string().uuid("Invalid patient ID").nullable().optional(),
    new_patient: z.unknown().nullable().optional(),
    doctor_id: z.string().uuid("Invalid doctor ID"),
    scheduled_at: z.string().datetime({ offset: true }),
    estimated_duration_minutes: visitDurationSchema.default(DEFAULT_VISIT_DURATION_MINUTES),
    reason_for_visit: z.string().max(500).nullable().optional(),
    is_overbooked: z.boolean().default(false),
    override_off_duty: z.boolean().optional().default(false),
    override_block: z.boolean().optional().default(false),
  })
  .refine((v) => (v.patient_id ? 1 : 0) + (v.new_patient ? 1 : 0) === 1, {
    message: "Select or register a patient.",
  });

export type RegisterAndBookInput = z.input<typeof registerAndBookSchema>;

/** Why a visit is cancelled (V2-08 08-04a, R-15): the closed set `cancel_visit` accepts. The code is stored on the visit and read by the webhook payload. */
export const CANCEL_REASON_CODES = ["patient_request", "doctor_unavailable", "clinic_closed", "duplicate", "other"] as const;
export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

/** What a staff member sends to `reschedule_visit` (the tenant and the actor come from the session, never from here). */
export const rescheduleVisitSchema = z.object({
  visit_id: z.string().uuid("Invalid visit ID"),
  new_scheduled_at: z.string().datetime({ offset: true }),
  doctor_id: z.string().uuid("Invalid doctor ID").nullable().optional(),
  estimated_duration_minutes: visitDurationSchema.nullable().optional(),
  is_overbooked: z.boolean().default(false),
  override_off_duty: z.boolean().default(false),
  override_block: z.boolean().default(false),
  notify: z.boolean().default(false),
  /** The visit's `row_version` the screen shows (09E-07, R-19). The server actions require it (`RescheduleVisitRequest`); absent, nothing is compared. */
  expected_version: z.number().int().nonnegative().nullable().optional(),
});

export type RescheduleVisitInput = z.input<typeof rescheduleVisitSchema>;
/** What a screen sends: the input with the version it shows. */
export type RescheduleVisitRequest = RescheduleVisitInput & { expected_version: number };

/** What a staff member sends to `cancel_visit`. The note is free text that stays on the visit (never in a message or a result). */
export const cancelVisitSchema = z.object({
  visit_id: z.string().uuid("Invalid visit ID"),
  reason_code: z.enum(CANCEL_REASON_CODES),
  reason_note: z.string().max(500).nullable().optional(),
  notify: z.boolean().default(false),
  promote_waitlist: z.boolean().default(true),
  /** The visit's `row_version` the screen shows (09E-07, R-19). The server actions require it (`CancelVisitRequest`); absent, nothing is compared. */
  expected_version: z.number().int().nonnegative().nullable().optional(),
});

export type CancelVisitInput = z.input<typeof cancelVisitSchema>;
/** What a screen sends: the input with the version it shows. */
export type CancelVisitRequest = CancelVisitInput & { expected_version: number };

export const createScheduleBlockSchema = z.object({
  doctor_id: z.string().uuid("Invalid doctor ID").nullable().optional(),
  start_time: z.string().datetime({ offset: true }),
  end_time: z.string().datetime({ offset: true }),
  reason: z.string().max(500).nullable().optional(),
  all_day: z.boolean().default(false),
});

export type CreateScheduleBlockInput = z.input<typeof createScheduleBlockSchema>;


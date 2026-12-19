import { z } from "zod";
import { INDIAN_MOBILE_REGEX, toE164, extractTenDigits } from "@/lib/utils/phone";
import { isIanaZoneName } from "@/lib/datetime";
import { SPECIALTY_KEYS } from "@/features/clinics/specialties";

/** CLQ-18: the clinic's practice specialities, catalogue keys only (released or not is the database gate's answer, 000197). */
export const clinicSpecialtiesSchema = z
  .array(z.enum(SPECIALTY_KEYS, "Choose a speciality from the list."))
  .max(SPECIALTY_KEYS.length)
  .refine((list) => new Set(list).size === list.length, "Each speciality can be chosen once.")
  .default([]);

/**
 * CLQ-18 D3: the doctor-level speciality. A text here (a stored older value is re-saved as it is); the service allows only the stored value or a
 * released key of DOCTOR_SPECIALTY_KEYS (`doctorSpecialtyAllowed`).
 */
export const doctorSpecialtySchema = z.string().trim().min(1).max(64).default("general_physician");

export const optionalIndianPhone = z
  .string()
  .optional()
  .nullable()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null || val.trim() === "") return null;
    return extractTenDigits(val);
  })
  .refine(
    (val) => val === undefined || val === null || INDIAN_MOBILE_REGEX.test(val),
    {
      message: "Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.",
    }
  )
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    return toE164(val);
  })
  // zod 4: an outer optional keeps the key optional in the output type (zod 3 inferred it from the inner optional).
  .optional();

export const optionalGstin = z
  .string()
  .optional()
  .nullable()
  .transform((val) => {
    if (val === undefined) return undefined;
    if (val === null || val.trim() === "") return null;
    return val.trim().toUpperCase();
  })
  .refine(
    (val) => val === undefined || val === null || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(val),
    {
      message: "Please enter a valid 15-character Indian GSTIN (e.g. 27AAPCU5050M1ZV).",
    }
  )
  .optional();

export const statutorySettingsSchema = z.object({
  clinical_establishment_reg_no: z.string().trim().optional().nullable(),
  state_medical_council_reg_no: z.string().trim().optional().nullable(),
  gstin: optionalGstin,
  drug_license_no: z.string().trim().optional().nullable(),
});

export type StatutorySettingsInput = z.infer<typeof statutorySettingsSchema>;

/** Millimetres to points (the PDF's unit, and what `tenants.letterhead_*_margin` stores), rounded to a whole point. */
export function mmToPoints(mm: number): number {
  return Math.round((mm * 72) / 25.4);
}
/** Points to millimetres for the settings card, to one decimal. */
export function pointsToMm(points: number): number {
  return Math.round(((points * 25.4) / 72) * 10) / 10;
}

/** The most one margin can be (the database CHECK: 300 points) and the most both together can be (the PDF keeps 220 points of an A5 sheet for the prescription). */
export const RX_MARGIN_MAX_POINTS = 300;
export const RX_MARGIN_TOTAL_MAX_POINTS = 375;

/**
 * "Prescription printing" (V2-09c 09C-04, R-12): the clinic's default paper and letterhead for the prescriptions it starts from now on (frozen on each
 * version at its creation) and the margins of its pre-printed stationery in millimetres (stored in points; applied to every print of a pre-printed Rx).
 */
export const rxPrintSettingsSchema = z
  .object({
    rx_paper_size: z.enum(["A4", "A5"]),
    rx_letterhead_mode: z.enum(["blank_paper", "preprinted_letterhead"]),
    letterhead_top_margin_mm: z.coerce.number({ message: "Enter the top margin in millimetres." }).min(0, "The margin cannot be negative.").max(105, "The margin can be at most 105 mm."),
    letterhead_bottom_margin_mm: z.coerce.number({ message: "Enter the bottom margin in millimetres." }).min(0, "The margin cannot be negative.").max(105, "The margin can be at most 105 mm."),
  })
  .refine((v) => mmToPoints(v.letterhead_top_margin_mm) <= RX_MARGIN_MAX_POINTS && mmToPoints(v.letterhead_bottom_margin_mm) <= RX_MARGIN_MAX_POINTS, {
    message: "Each margin can be at most 105 mm.",
    path: ["letterhead_top_margin_mm"],
  })
  .refine((v) => mmToPoints(v.letterhead_top_margin_mm) + mmToPoints(v.letterhead_bottom_margin_mm) <= RX_MARGIN_TOTAL_MAX_POINTS, {
    message: "The top and bottom margins together can be at most 132 mm, so the prescription has room on the page.",
    path: ["letterhead_bottom_margin_mm"],
  });

export type RxPrintSettingsInput = z.input<typeof rxPrintSettingsSchema>;

export const clinicSettingsSchema = z.object({
  name: z.string().min(2, "Clinic name must be at least 2 characters."),
  address: z.string().optional().nullable(),
  specialties: clinicSpecialtiesSchema,
  timezone: z.string().default("Asia/Kolkata").refine(isIanaZoneName, "Enter a time zone name such as Asia/Kolkata."),
  owner_is_practicing_doctor: z.boolean().default(true),
  default_consultation_fee: z.coerce.number().min(0, "Fee cannot be negative").default(500),
  default_followup_fee: z.coerce.number().min(0, "Fee cannot be negative").default(300),
  accepted_payment_methods: z.array(z.enum(["cash", "upi", "card"])).min(1, "Select at least one payment method").default(["cash", "upi", "card"]),
  /** CLQ-28 (migration 000210): doctors may add bill items on Sign & Bill. Left out, the stored value is kept. */
  doctor_bill_items_enabled: z.boolean().optional(),
  
  // Statutory Healthcare Establishment & Regulatory Registrations (DPDP & NMC D-16)
  clinical_establishment_reg_no: z.string().trim().optional().nullable(),
  state_medical_council_reg_no: z.string().trim().optional().nullable(),
  gstin: optionalGstin,
  drug_license_no: z.string().trim().optional().nullable(),

  // Owner doctor clinical profile (configured when owner is practicing doctor)
  doctor_name: z.string().optional().nullable(),
  doctor_phone: optionalIndianPhone,
  medical_council_reg_no: z.string().optional().nullable(),
  qualifications: z.string().optional().nullable(),
  default_specialty: doctorSpecialtySchema,
});

export type ClinicSettingsInput = z.infer<typeof clinicSettingsSchema>;

// Doctor shift and weekly schedule schemas
export const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Slot length bounds; the database CHECKs the same range (memberships_slot_duration_bounds, 000021). */
export const MIN_SLOT_DURATION_MINUTES = 5;
export const MAX_SLOT_DURATION_MINUTES = 120;
/** Shifts per day; the database CHECKs the same limit (is_valid_weekly_schedule, 000021). */
export const MAX_SHIFTS_PER_DAY = 8;

export const slotDurationSchema = z.coerce
  .number()
  .int("Slot duration must be a whole number of minutes.")
  .min(MIN_SLOT_DURATION_MINUTES, `Slot duration must be at least ${MIN_SLOT_DURATION_MINUTES} minutes.`)
  .max(MAX_SLOT_DURATION_MINUTES, `Slot duration must be at most ${MAX_SLOT_DURATION_MINUTES} minutes.`);

export const shiftSchema = z
  .object({
    start: z.string().regex(timeRegex, "Invalid start time format (HH:mm)"),
    end: z.string().regex(timeRegex, "Invalid end time format (HH:mm)"),
  })
  .refine((shift) => shift.start < shift.end, {
    message: "Shift end time must be after start time",
  });

export type ShiftInput = z.infer<typeof shiftSchema>;

export const dayAvailabilitySchema = z
  .object({
    enabled: z.boolean(),
    shifts: z.array(shiftSchema).max(MAX_SHIFTS_PER_DAY, `At most ${MAX_SHIFTS_PER_DAY} shifts per day.`),
  })
  .refine(
    (day) => {
      if (!day.enabled || day.shifts.length <= 1) return true;
      const sorted = [...day.shifts].sort((a, b) => a.start.localeCompare(b.start));
      for (let i = 0; i < sorted.length - 1; i++) {
        if (sorted[i].end > sorted[i + 1].start) {
          return false;
        }
      }
      return true;
    },
    { message: "Shifts within the same day cannot overlap" }
  );

export type DayAvailabilityInput = z.infer<typeof dayAvailabilitySchema>;

export const doctorWeeklyScheduleSchema = z.object({
  monday: dayAvailabilitySchema,
  tuesday: dayAvailabilitySchema,
  wednesday: dayAvailabilitySchema,
  thursday: dayAvailabilitySchema,
  friday: dayAvailabilitySchema,
  saturday: dayAvailabilitySchema,
  sunday: dayAvailabilitySchema,
});

export type DoctorWeeklyScheduleInput = z.infer<typeof doctorWeeklyScheduleSchema>;

export const userProfileSchema = z.object({
  full_name: z.string().min(2, "Full name must be at least 2 characters."),
  phone: optionalIndianPhone,
  medical_council_reg_no: z.string().optional().nullable(),
  qualifications: z.string().optional().nullable(),
  default_specialty: doctorSpecialtySchema,
  default_slot_duration_minutes: slotDurationSchema.optional(),
  availability_schedule: doctorWeeklyScheduleSchema.optional().nullable(),
});

export type UserProfileInput = z.infer<typeof userProfileSchema>;

export const staffEditSchema = z.object({
  membership_id: z.string().guid("Invalid membership ID"),
  full_name: z.string().min(2, "Full name must be at least 2 characters."),
  phone: optionalIndianPhone,
  // CLQ-19: no role here. Roles change only through the role editor (`setMemberRoles`); a `role` key sent anyway is stripped.
  medical_council_reg_no: z.string().optional().nullable(),
  qualifications: z.string().optional().nullable(),
  default_specialty: doctorSpecialtySchema,
  default_slot_duration_minutes: slotDurationSchema.optional(),
  availability_schedule: doctorWeeklyScheduleSchema.optional().nullable(),
});

export type StaffEditInput = z.infer<typeof staffEditSchema>;

/**
 * Appointment reminders (V2-12A 12A-04, D-7, PO-8): the clinic's switch and its one or two reminder windows, each 1 to 48 hours before the
 * appointment and different from the other. The database CHECKs the same rule (tenant_messaging_config_reminder_windows_check, 000161).
 */
export const REMINDER_WINDOW_MIN_HOURS = 1;
export const REMINDER_WINDOW_MAX_HOURS = 48;
export const DEFAULT_REMINDER_WINDOWS_H: readonly number[] = [24, 2];

const reminderWindowHours = z.coerce
  .number({ message: "Enter the hours before the appointment." })
  .int("Use whole hours.")
  .min(REMINDER_WINDOW_MIN_HOURS, `A reminder can be at least ${REMINDER_WINDOW_MIN_HOURS} hour before the appointment.`)
  .max(REMINDER_WINDOW_MAX_HOURS, `A reminder can be at most ${REMINDER_WINDOW_MAX_HOURS} hours before the appointment.`);

export const reminderSettingsSchema = z
  .object({
    reminders_enabled: z.boolean(),
    first_window_h: reminderWindowHours,
    second_window_h: reminderWindowHours.nullable(),
  })
  .refine((v) => v.second_window_h === null || v.second_window_h !== v.first_window_h, {
    message: "The two reminders need different times.",
    path: ["second_window_h"],
  });

export type ReminderSettingsInput = z.input<typeof reminderSettingsSchema>;

/** The stored windows, largest first (the order the producer does not depend on, but the card shows). */
export function reminderWindows(input: { first_window_h: number; second_window_h: number | null }): number[] {
  const windows = input.second_window_h === null ? [input.first_window_h] : [input.first_window_h, input.second_window_h];
  return windows.sort((a, b) => b - a);
}

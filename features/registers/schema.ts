import { z } from "zod";
import { isYmd } from "@/lib/datetime";
import type { KeysetCursor } from "@/lib/pagination/keyset";
import type { Versions } from "@/lib/live/domains";

/**
 * The registers' shapes (V2-11 11-01, D-1, D-2): the URL filters (lib/pagination/url-filters.ts), the database answers of `public.patients_page`,
 * `public.visits_page` and `public.referrals_page` (migration 000151) and the forms the screens use. Shared by the server pages and the client registers
 * (no server-only import here).
 */
export const REGISTER_PAGE_SIZE = 50;
/** The database counts matches up to this many (D-1); more shows as "1,000+". */
export const REGISTER_COUNT_CAP = 1_000;

const ymd = z.string().refine((v) => isYmd(v), "date");
const query = z.string().trim().min(1).max(100);

export const VISIT_PRESETS = ["today", "yesterday", "last_7_days", "this_month", "custom"] as const;
export const VISIT_STATUSES = ["booked", "confirmed", "waiting", "in_consultation", "completed", "cancelled", "no_show"] as const;
export const VISIT_SPECIALTIES = ["general_physician", "dental", "pediatrics"] as const;
export const REFERRAL_DIRECTIONS = ["outbound", "inbound"] as const;
export const REFERRAL_STATUSES = ["sent", "acknowledged", "completed", "cancelled"] as const;
export const REFERRAL_URGENCIES = ["routine", "priority", "urgent"] as const;

/** URL parameters of each register, in the order they are written. */
export const PATIENT_FILTER_SPEC = { q: query } as const;
export const VISIT_FILTER_SPEC = {
  preset: z.enum(VISIT_PRESETS),
  start: ymd,
  end: ymd,
  doctor: z.string().uuid(),
  status: z.enum(VISIT_STATUSES),
  specialty: z.enum(VISIT_SPECIALTIES),
  search: query,
} as const;
export const REFERRAL_FILTER_SPEC = {
  dir: z.enum(REFERRAL_DIRECTIONS),
  status: z.enum(REFERRAL_STATUSES),
  urgency: z.enum(REFERRAL_URGENCIES),
  q: query,
} as const;

export const VISIT_PRESET_LABEL: Record<(typeof VISIT_PRESETS)[number], string> = {
  today: "Today",
  yesterday: "Yesterday",
  last_7_days: "Last 7 days",
  this_month: "This month",
  custom: "Custom range",
};
export const VISIT_STATUS_LABEL: Record<(typeof VISIT_STATUSES)[number], string> = {
  booked: "Booked",
  confirmed: "Confirmed",
  waiting: "Waiting",
  in_consultation: "In consultation",
  completed: "Completed",
  cancelled: "Cancelled",
  no_show: "No-show",
};
export const VISIT_SPECIALTY_LABEL: Record<(typeof VISIT_SPECIALTIES)[number], string> = {
  general_physician: "General physician",
  dental: "Dental",
  pediatrics: "Pediatrics",
};
export const REFERRAL_STATUS_LABEL: Record<(typeof REFERRAL_STATUSES)[number], string> = {
  sent: "Sent",
  acknowledged: "Acknowledged",
  completed: "Completed",
  cancelled: "Cancelled",
};
export const REFERRAL_URGENCY_LABEL: Record<(typeof REFERRAL_URGENCIES)[number], string> = {
  routine: "Routine",
  priority: "Priority",
  urgent: "Urgent",
};

const money = z.union([z.number(), z.string()]);
const cursorRow = z.object({ at: z.string(), id: z.string().uuid(), dir: z.enum(["next", "prev"]) }).nullable();

export const patientsPageSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string().uuid(),
      full_name: z.string(),
      phone: z.string().nullable(),
      age: z.number().nullable(),
      sex: z.string().nullable(),
      abha_id: z.string().nullable(),
      created_at: z.string(),
    }),
  ),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  total: z.number(),
  total_capped: z.boolean(),
  searched: z.boolean(),
});

export const visitsPageSchema = z.object({
  range: z.object({ from: z.string(), to: z.string() }),
  versions: z.record(z.string(), z.number()).nullable(),
  metrics: z.object({ total: z.number(), completed: z.number(), in_consultation: z.number(), waiting: z.number(), billed: money }),
  rows: z.array(
    z.object({
      id: z.string().uuid(),
      at: z.string(),
      scheduled_at: z.string().nullable(),
      status: z.string(),
      origin_type: z.string(),
      specialty: z.string().nullable(),
      reason: z.string().nullable(),
      token: z.number().nullable(),
      patient: z.object({ id: z.string().uuid(), full_name: z.string().nullable(), phone: z.string().nullable(), age: z.number().nullable(), sex: z.string().nullable() }),
      doctor: z.object({ id: z.string().uuid(), full_name: z.string().nullable(), specialty: z.string().nullable() }),
      diagnoses: z.array(z.string()).nullable(),
      prescription: z.object({ id: z.string().uuid(), signed: z.boolean(), items: z.number() }).nullable(),
      invoice: z.object({ id: z.string().uuid(), number: z.string(), status: z.string(), total: money, balance: money }).nullable(),
    }),
  ),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  total: z.number(),
  total_capped: z.boolean(),
});

export const referralsPageSchema = z.object({
  direction: z.enum(REFERRAL_DIRECTIONS),
  rows: z.array(
    z.object({
      id: z.string().uuid(),
      at: z.string(),
      status: z.enum(REFERRAL_STATUSES),
      urgency: z.enum(REFERRAL_URGENCIES),
      referred_to_name: z.string(),
      referred_to_specialty: z.string().nullable(),
      referred_to_facility: z.string().nullable(),
      reason: z.string(),
      provisional_diagnosis: z.string().nullable(),
      closure_notes: z.string().nullable(),
      consented: z.boolean(),
      patient: z.object({ id: z.string().uuid(), full_name: z.string().nullable(), phone: z.string().nullable(), age: z.number().nullable(), sex: z.string().nullable() }).nullable(),
      clinic: z.object({ name: z.string(), phone: z.string().nullable() }).nullable(),
      history: z.unknown().nullable(),
    }),
  ),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  total: z.number(),
  total_capped: z.boolean(),
  counts: z.object({ outbound: z.number(), inbound: z.number(), outbound_capped: z.boolean(), inbound_capped: z.boolean() }),
  directory_listed: z.boolean(),
});

/** What every register page carries for its Pagination. */
export interface KeysetPage {
  nextCursor: KeysetCursor | null;
  prevCursor: KeysetCursor | null;
  total: number;
  totalCapped: boolean;
}

export interface PatientRow {
  id: string;
  fullName: string;
  phone: string | null;
  age: number | null;
  sex: string | null;
  abhaId: string | null;
  createdAt: string;
}

export interface PatientsPage extends KeysetPage {
  rows: PatientRow[];
  searched: boolean;
}

export interface VisitRow {
  id: string;
  at: string;
  scheduledAt: string | null;
  status: string;
  originType: string;
  specialty: string | null;
  reason: string | null;
  token: number | null;
  patient: { id: string; fullName: string; phone: string | null; age: number | null; sex: string | null };
  doctor: { id: string; fullName: string; specialty: string | null };
  /** Null for a role without consultations:view. */
  diagnoses: string[] | null;
  /** Null for a role without prescriptions:view, or no prescription. */
  prescription: { id: string; signed: boolean; items: number } | null;
  invoice: { id: string; number: string; status: string; totalPaise: number; balancePaise: number } | null;
}

export interface VisitsPage extends KeysetPage {
  range: { from: string; to: string };
  versions: Versions | null;
  metrics: { total: number; completed: number; inConsultation: number; waiting: number; billedPaise: number };
  rows: VisitRow[];
}

export interface ReferralRow {
  id: string;
  at: string;
  status: (typeof REFERRAL_STATUSES)[number];
  urgency: (typeof REFERRAL_URGENCIES)[number];
  referredToName: string;
  referredToSpecialty: string | null;
  referredToFacility: string | null;
  reason: string;
  provisionalDiagnosis: string | null;
  closureNotes: string | null;
  consented: boolean;
  /** Outbound only: this clinic's patient. */
  patient: { id: string; fullName: string; phone: string | null; age: number | null; sex: string | null } | null;
  /** Inbound only: the sender clinic. */
  clinic: { name: string; phone: string | null } | null;
  /** Inbound with the patient's consent only. */
  history: unknown;
}

export interface ReferralsPage extends KeysetPage {
  direction: (typeof REFERRAL_DIRECTIONS)[number];
  rows: ReferralRow[];
  counts: { outbound: number; inbound: number; outboundCapped: boolean; inboundCapped: boolean };
  directoryListed: boolean;
}

export const REGISTER_MESSAGES = {
  FORBIDDEN: "You do not have permission to view this register.",
  FAILED: "The register could not be loaded. Try again.",
  RANGE: "Choose a date range of 366 days or less, with the start before the end.",
} as const;

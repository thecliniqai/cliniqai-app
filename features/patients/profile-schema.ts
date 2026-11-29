import { z } from "zod";
import { isYmd } from "@/lib/datetime";
import type { KeysetCursor } from "@/lib/pagination/keyset";

/**
 * The patient record's shapes (V2-11 11-02, D-3 to D-5): the database answers of `public.patient_profile`, `public.patient_history_page` and
 * `public.patient_documents_page` (migration 000152), the history's URL filters, and the forms the record's tabs use. Shared by the server pages and
 * the client tabs (no server-only import here).
 */
export const HISTORY_PAGE_SIZE = 20;
export const DOCUMENTS_PAGE_SIZE = 20;

export const PROFILE_TABS = ["overview", "visits", "documents", "billing", "consent"] as const;
export type ProfileTab = (typeof PROFILE_TABS)[number];

const ymd = z.string().refine((v) => isYmd(v), "date");
export const VISIT_ORIGIN_TYPES = ["scheduled", "walk_in"] as const;
export const VISIT_ORIGIN_LABEL: Record<(typeof VISIT_ORIGIN_TYPES)[number], string> = { scheduled: "Appointment", walk_in: "Walk-in" };

/** URL parameters of the history (D-4), in the order they are written. */
export const HISTORY_FILTER_SPEC = {
  type: z.enum(VISIT_ORIGIN_TYPES),
  doctor: z.string().uuid(),
  from: ymd,
  to: ymd,
} as const;

const money = z.union([z.number(), z.string()]);
const cursorRow = z.object({ at: z.string(), id: z.string().uuid(), dir: z.enum(["next", "prev"]) }).nullable();
const consentRow = z.object({ status: z.enum(["granted", "withdrawn"]), recorded_at: z.string(), note: z.string().nullable() }).nullable();
const versionsRow = z.record(z.string(), z.number()).nullable();

export const profileSchema = z.object({
  patient: z.object({
    id: z.string().uuid(),
    full_name: z.string(),
    phone: z.string().nullable(),
    age: z.number().nullable(),
    sex: z.string().nullable(),
    date_of_birth: z.string().nullable(),
    abha_id: z.string().nullable(),
    address: z.record(z.string(), z.unknown()).nullable(),
    emergency_contact: z.record(z.string(), z.unknown()).nullable(),
    created_at: z.string(),
    updated_at: z.string().nullable(),
    erased: z.boolean(),
    clinical: z.boolean(),
    allergies: z.array(z.string()).nullable(),
    chronic_conditions: z.array(z.string()).nullable(),
    ai_objected: z.boolean(),
    ai_objected_at: z.string().nullable(),
  }),
  consents: z.object({ treatment: consentRow, data_sharing: consentRow }),
  counts: z.object({ visits: z.number().int(), visits_capped: z.boolean(), documents: z.number().int().nullable(), invoices: z.number().int().nullable() }),
  versions: versionsRow,
});

export interface ConsentState {
  status: "granted" | "withdrawn" | "none";
  recordedAt: string | null;
  note: string | null;
}

export interface PatientAddress {
  line1?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

export interface EmergencyContact {
  name?: string;
  phone?: string;
  relation?: string;
}

export interface ProfilePatient {
  id: string;
  fullName: string;
  phone: string | null;
  age: number | null;
  sex: string | null;
  dateOfBirth: string | null;
  abhaId: string | null;
  address: PatientAddress | null;
  emergencyContact: EmergencyContact | null;
  createdAt: string;
  updatedAt: string | null;
  erased: boolean;
  /** The caller's role reads clinical fields (consultations:view): allergies and chronic conditions are answered. */
  clinical: boolean;
  /** `null` = not recorded (or not readable by the role: see `clinical`); `[]` = no known allergies. */
  allergies: string[] | null;
  chronicConditions: string[] | null;
  aiObjected: boolean;
  aiObjectedAt: string | null;
}

export interface PatientProfile {
  patient: ProfilePatient;
  consents: { treatment: ConsentState; dataSharing: ConsentState };
  counts: { visits: number; visitsCapped: boolean; documents: number | null; invoices: number | null };
}

export const historyPageSchema = z.object({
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
      doctor: z.object({ id: z.string().uuid().nullable(), full_name: z.string().nullable(), qualifications: z.string().nullable(), registration: z.string().nullable() }),
      clinical: z
        .object({
          chief_complaints: z.unknown(),
          vitals: z.record(z.string(), z.unknown()).nullable(),
          notes: z.string().nullable(),
          advice: z.array(z.string()).nullable(),
          investigations: z.array(z.string()).nullable(),
        })
        .nullable(),
      diagnoses: z.array(z.object({ name: z.string(), icd11_code: z.string().nullable(), is_chronic: z.boolean() })).nullable(),
      prescription: z
        .object({
          id: z.string().uuid(),
          version: z.number(),
          status: z.string(),
          signed_at: z.string().nullable(),
          items: z.array(
            z.object({
              medicine_name: z.string(),
              generic_name: z.string().nullable(),
              dose_form: z.string().nullable(),
              dosage: z.string().nullable(),
              timing: z.string().nullable(),
              duration: z.string().nullable(),
              special_instructions: z.string().nullable(),
            }),
          ),
        })
        .nullable(),
      invoice: z.object({ id: z.string().uuid(), number: z.string(), status: z.string(), total: money, balance: money }).nullable(),
    }),
  ),
  doctors: z.array(z.object({ id: z.string().uuid(), full_name: z.string().nullable() })),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  total: z.number().int(),
  total_capped: z.boolean(),
});

export interface HistoryVisit {
  id: string;
  at: string;
  scheduledAt: string | null;
  status: string;
  originType: string;
  specialty: string | null;
  reason: string | null;
  token: number | null;
  doctor: { id: string | null; fullName: string; qualifications: string | null; registration: string | null };
  /** `null`: the role reads no clinical notes. */
  clinical: { chiefComplaints: string[]; vitals: string[]; notes: string | null; advice: string[]; investigations: string[] } | null;
  diagnoses: { name: string; icd11Code: string | null; isChronic: boolean }[] | null;
  prescription: {
    id: string;
    version: number;
    status: string;
    signedAt: string | null;
    items: { medicineName: string; genericName: string | null; dosage: string | null; timing: string | null; duration: string | null; instructions: string | null }[];
  } | null;
  invoice: { id: string; number: string; status: string; totalPaise: number; balancePaise: number } | null;
}

export interface HistoryPage {
  rows: HistoryVisit[];
  doctors: { id: string; fullName: string }[];
  nextCursor: KeysetCursor | null;
  prevCursor: KeysetCursor | null;
  total: number;
  totalCapped: boolean;
}

export const documentsPageSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string().uuid(),
      title: z.string(),
      document_type: z.string(),
      report_date: z.string().nullable(),
      created_at: z.string(),
      mime_type: z.string(),
      file_size_bytes: z.number(),
      is_abnormal: z.boolean(),
      notes: z.string().nullable(),
      original_filename: z.string(),
      visit_id: z.string().uuid().nullable(),
      uploaded_by_name: z.string().nullable(),
      voided: z.object({ at: z.string(), by_name: z.string().nullable(), reason: z.string() }).nullable(),
    }),
  ),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  total: z.number().int(),
  total_capped: z.boolean(),
});

export interface PatientDocumentRow {
  id: string;
  title: string;
  documentType: string;
  reportDate: string | null;
  createdAt: string;
  mimeType: string;
  sizeBytes: number;
  isAbnormal: boolean;
  notes: string | null;
  uploadedByName: string | null;
  voided: { at: string; byName: string | null; reason: string } | null;
}

export interface DocumentsPage {
  rows: PatientDocumentRow[];
  nextCursor: KeysetCursor | null;
  prevCursor: KeysetCursor | null;
  total: number;
  totalCapped: boolean;
}

export const DOCUMENT_TYPE_LABEL: Record<string, string> = {
  lab_report: "Lab report",
  imaging: "Imaging",
  prescription_scan: "Prescription scan",
  other: "Other",
};

export const VOID_REASON_MIN = 3;
export const VOID_REASON_MAX = 500;

export interface PatientInvoiceRow {
  id: string;
  number: string;
  status: string;
  createdAt: string;
  totalPaise: number;
  balancePaise: number;
}

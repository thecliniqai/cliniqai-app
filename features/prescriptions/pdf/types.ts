import type { ExamPrintLines } from "@/features/consultation/exam-text";

/**
 * The content of a printed prescription (V2-09a 09A-03, V2-09c 09C-04): one payload, built by `loadPrescriptionPdfSource`, read by the PDF document, the
 * print view and the content builder. Pure data, isomorphic: nothing here imports a renderer.
 */
export type RxPaperSize = "A4" | "A5";

export interface PrescriptionPdfPayload {
  tenant_id: string;
  visit_id: string;
  prescription_id: string;
  version: number;
  letterhead_mode: "blank_paper" | "preprinted_letterhead";
  /**
   * V2-09c 09C-04 (R-12): the paper the version was created for (`prescriptions.paper_size`, frozen at its creation); A4 when absent. A print variant on another
   * paper is rendered on demand and never archived, like another letterhead.
   */
  paper_size?: RxPaperSize;
  /**
   * V2-09c 09C-04 (R-12): the clinic's pre-printed stationery margins in points (`tenants.letterhead_top_margin`, `letterhead_bottom_margin`): nothing is printed
   * inside them in pre-printed mode. Null/absent: the defaults (110 and 60). Read at render time: they describe the clinic's paper, not the document.
   */
  letterhead_margins?: { top: number; bottom: number } | null;
  /** The clinic's IANA zone (`tenants.timezone`): every date the Rx prints is read in it (ADR-016), never in the zone of the server. */
  timezone?: string;
  amended_at?: string | null;
  amendment_reason?: string | null;
  signed_at?: string | null;
  /**
   * V2-09a 09A-06a (review S-8): set only on an on-demand render served in place of a missing or failed archive; printed as a visible line so the copy
   * is never mistaken for the archived signed original. Never set on an archived rendering.
   */
  regenerated_notice?: string | null;
  /**
   * CLQ-33 (CLQ-32 render): whether this rendering is of a signed version. `signed`: the header is signed and the visit is sealed (signed, not reopened);
   * `draft`: a draft or an open amendment, which prints "DRAFT, not signed" and never a signature. Absent: signed when `signed_at` is set.
   */
  signature_state?: "signed" | "draft";
  /**
   * CLQ-32/33: how a signed digital copy is signed, frozen on the header when the version was signed (`prescriptions.signature_mode`, migration 000213).
   * `stamp` (and absent, for versions signed before CLQ-33): the bordered "Electronically signed by" stamp. `image`: the doctor's saved signature above
   * the same line. An image mode with no usable `doctor.signature_image` (not loaded, or its bytes failed the SHA-256 / PNG check) prints the stamp.
   */
  signature_mode?: "stamp" | "image";
  /**
   * CLQ-32 D2: the doctor's "Print my signature too" (`doctor_signature_settings.print_signature`), read for the browser's print only. When true and the
   * version was signed with the image, the print view puts the image in the pen-signature space; otherwise the space stays blank.
   */
  print_signature?: boolean;

  clinic: {
    name: string;
    address?: string | null;
    phone?: string | null;
    registration_number?: string | null;
    logo_url?: string | null;
    /**
     * CLQ-33: the clinic logo, read server-side from the private `clinic-logos` bucket (`tenants.logo_path`, migration 000213), its SHA-256 compared
     * with `tenants.logo_sha256` and its bytes checked (PNG or JPEG magic bytes, <= 256 KB), as a `data:` URI. The render never fetches anything (no
     * URL is ever read: `logo_url` is not used), so it is deterministic. Null or absent: no logo (a broken or missing logo never fails a render).
     * Blank paper only.
     */
    logo_data_uri?: string | null;
    clinical_establishment_reg_no?: string | null;
    state_medical_council_reg_no?: string | null;
    gstin?: string | null;
    drug_license_no?: string | null;
  };

  doctor: {
    name: string;
    qualifications?: string | null;
    medical_council_reg_no?: string | null;
    signature_url?: string | null;
    /**
     * CLQ-32/33: the doctor's signature frozen on the version (`prescriptions.signature_id`) as a PNG `data:` URI, image mode only. Loaded server-side
     * by the doctor's own session from the private `doctor-signatures` bucket; used only when its SHA-256 equals `doctor_signatures.sha256` and
     * `verifySignaturePng` passes (else null: the stamp).
     */
    signature_image?: string | null;
  };

  patient: {
    full_name: string;
    /** The age stored at registration: printed only when there is no date of birth (09C-06a, A-9). */
    age?: number | null;
    /** `YYYY-MM-DD`: the printed age is computed from it at the Rx date in the clinic's zone (09C-06a, A-9). */
    date_of_birth?: string | null;
    sex?: "male" | "female" | "other" | null;
    phone?: string | null;
    address?: string | null;
    abha_id?: string | null;
    uhid?: string | null;
  };

  visit: {
    visit_date: string;
    vitals?: {
      systolic?: number | null;
      diastolic?: number | null;
      pulse?: number | null;
      temperature?: number | null;
      spo2?: number | null;
      weight?: number | null;
      height?: number | null;
      bmi?: number | null;
    } | null;
    chief_complaints?: {
      symptom: string;
      duration_val?: number;
      duration_unit?: string;
    }[];
    clinical_notes?: string | null;
    specialty?: string;
    specialty_notes?: string | null;
    /** V2-09c 09C-04 (09B R-14): the structured exam as print lines (`examPrintLines`); null when nothing was entered. */
    exam?: ExamPrintLines | null;
  };

  diagnoses: {
    diagnosis_name: string;
    icd11_code?: string | null;
    snomed_concept_id?: string | null;
  }[];

  medications: {
    medicine_name: string;
    generic_name?: string | null;
    dose_form?: string | null;
    dosage: string;
    timing?: string | null;
    duration: string;
    special_instructions?: string | null;
    quantity?: number | string | null;
  }[];

  investigations_advised?: string[];
  advice?: string[];
  follow_up_date?: string | null;
}


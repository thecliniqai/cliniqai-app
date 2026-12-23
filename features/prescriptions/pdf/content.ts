import { clockOf, DEFAULT_CLINIC_TZ, isYmd, resolveTimeZone, ymdLabel, ymdOf } from "@/lib/datetime";
import { formatClinicTime } from "@/lib/datetime/format";
import { formatAge } from "@/lib/ui/age";
import { parseDosePattern, type DosePattern } from "./dose";
import { readRxLogo, type RxLogo } from "./logo";
import type { PrescriptionPdfPayload, RxPaperSize } from "./types";
import { formatDoctorName } from "@/lib/doctor-name";

/**
 * The words of a printed prescription (V2-09c 09C-04, R-12; DESIGN_SYSTEM §7.6 "Print: the same order and wording as on screen"; CLQ-33 redesign). Pure and
 * isomorphic: the PDF document (`@react-pdf/renderer`) and the print view (HTML, `@media print`) both read this one structure, so the two renderings say the
 * same thing in the same order, and the golden text files of the PDF are also the contract of the print view.
 *
 * CLQ-33: the fields are structured (the patient's name, age, sex and ids apart; the doctor's qualifications and registration apart; a diagnosis's ICD code
 * apart; the dose pattern parsed) so each design can style them, and dates are human ("20 Nov 2026"; the follow-up "Fri, 27 Nov 2026"), read in the clinic's
 * zone (ADR-016) from fixed tables, so the same instant prints the same text on every server.
 *
 * Nothing is invented. A medicine with no stored timing prints no timing (R-4); a complaint prints a duration only when it has one.
 */

/** Which layout a paper gets (PO decision D7, 2026-12-20): A4 is Design C (two-column compact), A5 is Design A (clean clinical). */
export type RxDesign = "compact" | "clinical";

/** Where the words are going: a PDF (the archived, shared and previewed copy) or the browser's print of the print view. */
export type RxOutput = "pdf" | "print";

export interface RxContentMedication {
  n: number;
  /** "Paracetamol 650 (Tablet)". */
  name: string;
  generic: string | null;
  /** The doctor's note, as typed (no "Note:" prefix). */
  note: string | null;
  /** The dosage as stored. */
  dosage: string;
  /** The parsed pattern ("1-0-1"), or null: then `dosage` prints as typed. */
  dose: DosePattern | null;
  timing: string;
  duration: string;
}

export interface RxDiagnosis {
  name: string;
  /** "ICD-11 MG26", or null. */
  code: string | null;
}

/**
 * The signature box (CLQ-32 render):
 *  - `stamp`: a signed digital copy (the PDF): a bordered stamp "Electronically signed by / Dr. … / Reg. No. … / 19 Dec 2026, 6:12 pm IST";
 *  - `image`: the same, with the doctor's saved signature above (CLQ-32 wires it);
 *  - `blank`: the browser's print: space for a pen signature over "Doctor's signature", then the name and Reg. No.;
 *  - `draft`: a draft or an open amendment: "DRAFT, not signed", never a signature.
 */
export interface RxSignature {
  /**
   * `pen-image`: the browser's print when the doctor turned on "Print my signature too" (CLQ-32 D2) and the version was signed with their image: the
   * image stands in the pen-signature space, over "Doctor's signature", the name and Reg. No. (no "Electronically signed" line: it is paper).
   */
  kind: "stamp" | "image" | "blank" | "pen-image" | "draft";
  /** "Electronically signed by" (stamp and image), "Doctor's signature" (blank), "DRAFT, not signed" (draft). */
  label: string;
  doctor: string;
  /** "Reg. No. SMC-0001", or null. */
  reg: string | null;
  /** "20 Nov 2026, 4:00 pm IST" (stamp and image), else null. */
  signedAt: string | null;
  /** One line for the image mode: "Electronically signed by Dr. … · Reg. No. … · 20 Nov 2026, 4:00 pm IST". */
  line: string | null;
  /** The signature image (a checked PNG `data:` URI with its pixel size), image and pen-image only. */
  image: RxLogo | null;
}

export interface RxContent {
  /** The version's document title and file base: never the patient's name (PWA D-7). */
  title: string;
  version: number;
  paper: RxPaperSize;
  design: RxDesign;
  preprinted: boolean;
  /** The "Regenerated copy" line (review S-8), when this is a regenerated copy. */
  regenerated: string | null;
  amendment: { title: string; reason: string | null } | null;
  /** The clinic and doctor block, printed on blank paper only (pre-printed stationery carries its own). No clinic timings: there is no such field. */
  letterhead: {
    clinicName: string;
    /** The clinic logo (checked PNG or JPEG), drawn inside a fixed box; null: none. */
    logo: RxLogo | null;
    address: string | null;
    /** "Phone +91 … · Reg No SYN-1234" (either part may be absent), or null. */
    contact: string | null;
    statutory: string | null;
    doctorName: string;
    doctorQualifications: string | null;
    doctorReg: string | null;
  } | null;
  patient: {
    name: string;
    /** "41y / M", "41y", "M", or null. */
    ageSex: string | null;
    /** "UHID AB12CD34", or null. */
    uhid: string | null;
    /** "ABHA …", or null. */
    abha: string | null;
    /** "Phone +91 …", or null. */
    phone: string | null;
    /** "20 Nov 2026". */
    date: string;
    /** "Visit ID 11111111". */
    visitId: string;
  };
  headings: typeof RX_HEADINGS;
  vitals: { label: string; value: string }[];
  complaints: string[];
  exam: {
    general: string | null;
    abnormal: string[];
    normal: string | null;
  } | null;
  diagnoses: RxDiagnosis[];
  medications: RxContentMedication[];
  investigations: string[];
  advice: string[];
  /** "Fri, 27 Nov 2026", or null. */
  followUp: string | null;
  signature: RxSignature;
  /** The product line on the left of the footer (blank paper only); the page line on the right is `pageLine(page, total)`. */
  footerLeft: string;
  /** The continuation line of page 2 and later: the left part (clinic, patient, date) and the right ("Page 2 of 3"); empty on page 1. */
  continuation: (page: number, total: number) => { left: string; right: string };
  pageLine: (page: number, total: number) => string;
}

/** The section words, the same in the PDF and the print view. */
export const RX_HEADINGS = {
  vitals: "Vitals",
  complaints: "Complaints",
  examination: "Examination",
  diagnosis: "Diagnosis",
  medicines: "Medicines",
  investigations: "Investigations",
  advice: "Advice",
  followUp: "Follow-up",
  generalSigns: "General signs: ",
  normal: "Normal: ",
} as const;

export const RX_FOOTER_PRODUCT = "Generated with The CliniQ AI";
export const RX_DRAFT_LABEL = "DRAFT, not signed";
export const RX_ESIGN_LABEL = "Electronically signed by";
export const RX_PEN_LABEL = "Doctor's signature";

const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** "20 Nov 2026" for a calendar date (a fixed table: the same on every runtime). A value that is not a date prints as stored. */
export function rxDateText(ymd: string): string {
  return isYmd(ymd) ? ymdLabel(ymd) : ymd;
}

/** "Fri, 27 Nov 2026" for a calendar date (the follow-up). A value that is not a date prints as stored. */
export function rxWeekdayDateText(ymd: string): string {
  if (!isYmd(ymd)) return ymd;
  const [y, m, d] = ymd.split("-").map(Number);
  return `${WEEKDAYS_SHORT[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${ymdLabel(ymd)}`;
}

/** The zone's short name on the stamp: "IST" for India; elsewhere the UTC offset at that instant ("UTC-08:00"), computed, never an ICU abbreviation. */
export function rxZoneLabel(instant: Date | string | number, tz: string): string {
  if (tz === "Asia/Kolkata" || tz === "Asia/Calcutta") return "IST";
  const ms = instant instanceof Date ? instant.getTime() : typeof instant === "number" ? instant : Date.parse(instant);
  const { hour, minute } = clockOf(ms, tz);
  const [y, m, d] = ymdOf(ms, tz).split("-").map(Number);
  const offsetMin = Math.round((Date.UTC(y, m - 1, d, hour, minute) - Math.floor(ms / 60000) * 60000) / 60000);
  if (offsetMin === 0) return "UTC";
  const abs = Math.abs(offsetMin);
  return `UTC${offsetMin < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** "20 Nov 2026, 4:00 pm IST": the signing instant in the clinic's zone. */
export function rxSignedAtText(instant: string, tz: string): string {
  const { hour, minute } = clockOf(instant, tz);
  const hhmm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return `${ymdLabel(ymdOf(instant, tz))}, ${formatClinicTime(hhmm)} ${rxZoneLabel(instant, tz)}`;
}

/** The file name a download carries: the visit's date and the version, no patient name (PWA D-7). */
export function rxFileName(payload: Pick<PrescriptionPdfPayload, "visit" | "version">): string {
  return `Prescription-${payload.visit.visit_date}-v${payload.version}.pdf`;
}

/**
 * 09C-06a (A-9): the printed age. From the date of birth at the Rx date (the signature's date in the clinic's zone, else the visit's date): "35y", below two
 * years in months ("8m"), below one month in days ("12d"). Only without a date of birth the age stored at registration ("35y"; a stored 0 is "under 1y",
 * never nothing). Null when neither is known.
 */
export function rxAgeText(p: Pick<PrescriptionPdfPayload["patient"], "age" | "date_of_birth">, rxDateYmd: string): string | null {
  if (p.date_of_birth && isYmd(p.date_of_birth)) {
    const text = formatAge(p.date_of_birth, rxDateYmd);
    if (text) return text.replace(" ", "");
  }
  if (typeof p.age === "number" && p.age >= 0) return p.age === 0 ? "under 1y" : `${p.age}y`;
  return null;
}

const SEX_SHORT: Record<string, string> = {
  male: "M",
  female: "F",
  other: "O",
};

function isSignedPayload(payload: PrescriptionPdfPayload): boolean {
  if (payload.signature_state) return payload.signature_state === "signed";
  return Boolean(payload.signed_at);
}

/** The doctor's signature image when the payload carries a usable one: a PNG `data:` URI whose bytes really are a PNG (the loader checked its hash). */
function signatureImageOf(payload: PrescriptionPdfPayload): RxLogo | null {
  if (payload.signature_mode !== "image") return null;
  const uri = payload.doctor.signature_image;
  if (typeof uri !== "string" || !uri.startsWith("data:image/png;base64,")) return null;
  return readRxLogo(uri);
}

function signatureOf(payload: PrescriptionPdfPayload, output: RxOutput, tz: string): RxSignature {
  const doctor = formatDoctorName(payload.doctor.name);
  const reg = payload.doctor.medical_council_reg_no ? `Reg. No. ${payload.doctor.medical_council_reg_no}` : null;
  const signedAtIso = payload.signed_at && !Number.isNaN(Date.parse(payload.signed_at)) ? payload.signed_at : null;
  if (!isSignedPayload(payload) || !signedAtIso) {
    return {
      kind: "draft",
      label: RX_DRAFT_LABEL,
      doctor,
      reg,
      signedAt: null,
      line: null,
      image: null,
    };
  }
  const image = signatureImageOf(payload);
  if (output === "print") {
    // D2: the printed Rx keeps a space for the pen signature, unless the doctor turned on "Print my signature too" and this version was signed with
    // their image (an Rx signed in stamp mode, or one whose image could not be checked, keeps the blank space).
    const penImage = payload.print_signature === true && image !== null;
    return {
      kind: penImage ? "pen-image" : "blank",
      label: RX_PEN_LABEL,
      doctor,
      reg,
      signedAt: null,
      line: null,
      image: penImage ? image : null,
    };
  }
  const signedAt = rxSignedAtText(signedAtIso, tz);
  const line = [`${RX_ESIGN_LABEL} ${doctor}`, reg, signedAt].filter(Boolean).join(" · ");
  return {
    kind: image ? "image" : "stamp",
    label: RX_ESIGN_LABEL,
    doctor,
    reg,
    signedAt,
    line,
    image,
  };
}

export function buildRxContent(payload: PrescriptionPdfPayload, options: { output?: RxOutput } = {}): RxContent {
  const output = options.output ?? "pdf";
  const tz = resolveTimeZone(payload.timezone ?? DEFAULT_CLINIC_TZ);
  const preprinted = payload.letterhead_mode === "preprinted_letterhead";
  const isAmended = payload.version > 1 || Boolean(payload.amendment_reason);
  const paper: RxPaperSize = payload.paper_size === "A5" ? "A5" : "A4";
  // A-9: the age at the Rx date (the signature's date in the clinic's zone, else the visit's date).
  const age = rxAgeText(payload.patient, payload.signed_at ? ymdOf(payload.signed_at, tz) : payload.visit.visit_date);
  const sex = payload.patient.sex ? (SEX_SHORT[payload.patient.sex] ?? null) : null;
  const ageSex = [age, sex].filter(Boolean).join(" / ") || null;

  const vitals = payload.visit.vitals;
  const vitalRows: { label: string; value: string }[] = [];
  if (vitals) {
    if (vitals.systolic != null && vitals.diastolic != null)
      vitalRows.push({
        label: "BP",
        value: `${vitals.systolic}/${vitals.diastolic} mmHg`,
      });
    if (vitals.pulse != null) vitalRows.push({ label: "Pulse", value: `${vitals.pulse} bpm` });
    if (vitals.temperature != null) vitalRows.push({ label: "Temp", value: `${vitals.temperature}°F` });
    if (vitals.spo2 != null) vitalRows.push({ label: "SpO2", value: `${vitals.spo2}%` });
    if (vitals.weight != null) vitalRows.push({ label: "Weight", value: `${vitals.weight} kg` });
    const bmi =
      vitals.bmi != null ? vitals.bmi.toFixed(1) : vitals.weight && vitals.height ? (vitals.weight / Math.pow(vitals.height / 100, 2)).toFixed(1) : null;
    if (bmi) vitalRows.push({ label: "BMI", value: bmi });
  }

  const c = payload.clinic;
  const statutory = [
    c.clinical_establishment_reg_no ? `CEA: ${c.clinical_establishment_reg_no}` : null,
    c.state_medical_council_reg_no ? `SMC: ${c.state_medical_council_reg_no}` : null,
    c.gstin ? `GSTIN: ${c.gstin}` : null,
    c.drug_license_no ? `DL: ${c.drug_license_no}` : null,
  ].filter(Boolean);
  const contact = [c.phone ? `Phone ${c.phone}` : null, c.registration_number ? `Reg No ${c.registration_number}` : null].filter(Boolean).join(" · ") || null;

  const visitDate = rxDateText(payload.visit.visit_date);
  const contPatient = `${payload.patient.full_name}${ageSex ? ` (${ageSex})` : ""}`;

  return {
    title: `Prescription v${payload.version}`,
    version: payload.version,
    paper,
    design: paper === "A5" ? "clinical" : "compact",
    preprinted,
    regenerated: payload.regenerated_notice ?? null,
    amendment: isAmended
      ? {
          title: `AMENDED PRESCRIPTION (v${payload.version})${payload.amended_at ? ` · ${rxDateText(ymdOf(payload.amended_at, tz))}` : ""}`,
          reason: payload.amendment_reason ? `Reason: ${payload.amendment_reason}` : null,
        }
      : null,
    letterhead: preprinted
      ? null
      : {
          clinicName: c.name,
          logo: readRxLogo(c.logo_data_uri),
          address: c.address ?? null,
          contact,
          statutory: statutory.length > 0 ? statutory.join(" · ") : null,
          doctorName: formatDoctorName(payload.doctor.name),
          doctorQualifications: payload.doctor.qualifications || null,
          doctorReg: payload.doctor.medical_council_reg_no ? `Reg. No. ${payload.doctor.medical_council_reg_no}` : null,
        },
    patient: {
      name: payload.patient.full_name,
      ageSex,
      uhid: payload.patient.uhid ? `UHID ${payload.patient.uhid}` : null,
      abha: payload.patient.abha_id ? `ABHA ${payload.patient.abha_id}` : null,
      phone: payload.patient.phone ? `Phone ${payload.patient.phone}` : null,
      date: visitDate,
      visitId: `Visit ID ${payload.visit_id.slice(0, 8).toUpperCase()}`,
    },
    headings: RX_HEADINGS,
    vitals: vitalRows,
    complaints: (payload.visit.chief_complaints ?? []).map(
      (cc) => `${cc.symptom}${cc.duration_val ? ` (${cc.duration_val}${cc.duration_unit ? ` ${cc.duration_unit}` : ""})` : ""}`
    ),
    exam: payload.visit.exam ?? null,
    diagnoses: (payload.diagnoses ?? []).map((d) => ({
      name: d.diagnosis_name,
      code: d.icd11_code ? `ICD-11 ${d.icd11_code}` : null,
    })),
    medications: payload.medications.map((m, i) => ({
      n: i + 1,
      name: `${m.medicine_name}${m.dose_form ? ` (${m.dose_form})` : ""}`,
      generic: m.generic_name || null,
      note: m.special_instructions || null,
      dosage: m.dosage,
      dose: parseDosePattern(m.dosage),
      // Never a default: a timing the doctor did not choose prints as nothing (R-4, R-12).
      timing: m.timing ?? "",
      duration: m.duration,
    })),
    investigations: payload.investigations_advised ?? [],
    advice: payload.advice ?? [],
    followUp: payload.follow_up_date ? rxWeekdayDateText(payload.follow_up_date) : null,
    signature: signatureOf(payload, output, tz),
    // CLQ-33 (PO 2026-12-20, supersedes the Q-9 wording): blank paper only; pre-printed stationery never carried a product line.
    footerLeft: preprinted ? "" : RX_FOOTER_PRODUCT,
    continuation: (page, total) =>
      page > 1
        ? {
            left: `${c.name} · Rx continued · ${contPatient} · ${visitDate}`,
            right: `Page ${page} of ${total}`,
          }
        : { left: "", right: "" },
    pageLine: (page, total) => `Rx v${payload.version} · Page ${page} of ${total}`,
  };
}

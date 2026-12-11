import "server-only";

import { z } from "zod";
import { hasPerm, type Permission } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { requestScope } from "@/lib/auth/request-memo";
import { callCommand } from "@/lib/commands/call-command";
import { clientRequestIdSchema } from "@/lib/commands/request-id";
import type { DbErrorMessages } from "@/lib/db/errors";
import { appError, type Result } from "@/lib/errors/app-error";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { toPaise } from "@/lib/money";
import { LIVE_DOMAINS, emptyVersions, type Versions } from "@/lib/live/domains";
import { cursorFromRow, type KeysetCursor } from "@/lib/pagination/keyset";
import {
  DOCUMENTS_PAGE_SIZE,
  HISTORY_PAGE_SIZE,
  VOID_REASON_MAX,
  VOID_REASON_MIN,
  documentsPageSchema,
  historyPageSchema,
  profileSchema,
  type ConsentState,
  type DocumentsPage,
  type HistoryPage,
  type HistoryVisit,
  type PatientInvoiceRow,
  type PatientProfile,
} from "./profile-schema";

/**
 * The patient record's reads and the document void (V2-11 11-02, D-3 to D-5; migration 000172). Each read is ONE call of its database function on the
 * caller's own client, the tenant from the session only (ADR-0005 D1); the permission is checked here and again in the database (NULL = refused). PHI: the
 * answers are rendered server-side into `private, no-store` pages and never cached on the device.
 */
export const PROFILE_MESSAGES = {
  FORBIDDEN: "You do not have access to this part of the record.",
  FAILED: "The record could not be loaded. Try again.",
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rpc = { rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: any; error: unknown }> };

async function rpcRead<S extends z.ZodTypeAny>(ctx: ServiceContext, permission: Permission, fn: string, args: Record<string, unknown>, schema: S): Promise<Result<z.infer<S> | null>> {
  if (!hasPerm(ctx.roles, permission)) return { ok: false, error: appError("FORBIDDEN", { message: PROFILE_MESSAGES.FORBIDDEN }) };
  const { data, error } = await (ctx.db as unknown as Rpc).rpc(fn, { p_tenant_id: ctx.tenantId, ...args });
  if (error) {
    log.error({ event: `patients.${fn}.failed`, code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: PROFILE_MESSAGES.FAILED }) };
  }
  if (data === null) return { ok: true, value: null };
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    log.error({ event: `patients.${fn}.failed`, code: "shape", requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: PROFILE_MESSAGES.FAILED }) };
  }
  return { ok: true, value: parsed.data };
}

function versionsOf(raw: Record<string, number> | null): Versions | null {
  if (!raw) return null;
  const out = emptyVersions();
  for (const domain of LIVE_DOMAINS) {
    const v = raw[domain];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return null;
    out[domain] = v;
  }
  return out;
}

function consentOf(row: { status: "granted" | "withdrawn"; recorded_at: string; note: string | null } | null): ConsentState {
  return row ? { status: row.status, recordedAt: row.recorded_at, note: row.note } : { status: "none", recordedAt: null, note: null };
}

function textRecord(value: Record<string, unknown> | null): Record<string, string> | null {
  if (!value) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
  return out;
}

export type ProfileRead = { status: "ok"; profile: PatientProfile; versions: Versions | null } | { status: "missing" } | { status: "error" };

// One answer per request and patient. `opening` (D-3: the record's layout) writes the `patient.view` row in the same call; a later caller in the same
// request shares the answer. A caller without `opening` that came first is upgraded by the layout's call (one view row, never two).
const PROFILE_MEMO = new WeakMap<object, Map<string, { opening: boolean; read: Promise<ProfileRead> }>>();

/** The record header and overview (`public.patient_profile`): `opening` true once per opening of the record (the layout), false for a tab. */
export async function readPatientProfile(ctx: ServiceContext, patientId: string, opening: boolean): Promise<ProfileRead> {
  const scope = await requestScope();
  const key = `${ctx.tenantId.toLowerCase()}:${patientId.toLowerCase()}`;
  let entries = scope ? PROFILE_MEMO.get(scope) : undefined;
  if (scope && !entries) {
    entries = new Map();
    PROFILE_MEMO.set(scope, entries);
  }
  const hit = entries?.get(key);
  if (hit && (hit.opening || !opening)) return hit.read;
  const read = loadProfile(ctx, patientId, opening);
  entries?.set(key, { opening, read });
  return read;
}

async function loadProfile(ctx: ServiceContext, patientId: string, opening: boolean): Promise<ProfileRead> {
  // A record view needs a person's session: every ServiceContext is a member's session (12A-05 moved the API key path to its own RPCs).
  const read = await rpcRead(ctx, "patients:view", "patient_profile", { p_patient_id: patientId, p_record_view: opening }, profileSchema);
  if (!read.ok) return read.error.code === "FORBIDDEN" ? { status: "missing" } : { status: "error" };
  if (!read.value) return { status: "missing" };
  const d = read.value;
  const p = d.patient;
  return {
    status: "ok",
    versions: versionsOf(d.versions),
    profile: {
      patient: {
        id: p.id,
        fullName: p.full_name,
        phone: p.phone,
        age: p.age,
        sex: p.sex,
        dateOfBirth: p.date_of_birth,
        abhaId: p.abha_id,
        address: textRecord(p.address),
        emergencyContact: textRecord(p.emergency_contact),
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        erased: p.erased,
        clinical: p.clinical,
        allergies: p.allergies,
        chronicConditions: p.chronic_conditions,
        aiObjected: p.ai_objected,
        aiObjectedAt: p.ai_objected_at,
      },
      consents: { treatment: consentOf(d.consents.treatment), dataSharing: consentOf(d.consents.data_sharing) },
      counts: { visits: d.counts.visits, visitsCapped: d.counts.visits_capped, documents: d.counts.documents, invoices: d.counts.invoices },
    },
  };
}

const VITAL_LABELS: Array<[string, string, (v: Record<string, unknown>) => string]> = [
  ["bp_sys", "BP", (v) => `${v.bp_sys}/${v.bp_dia ?? "—"} mmHg`],
  ["pulse", "Pulse", (v) => `${v.pulse} bpm`],
  ["spo2", "SpO2", (v) => `${v.spo2}%`],
  ["temp", "Temp", (v) => `${v.temp} °F`],
  ["weight", "Weight", (v) => `${v.weight} kg`],
  ["bmi", "BMI", (v) => `${v.bmi}`],
  ["respiratory_rate", "Resp. rate", (v) => `${v.respiratory_rate}/min`],
];

function vitalsText(vitals: Record<string, unknown> | null): string[] {
  if (!vitals) return [];
  return VITAL_LABELS.filter(([k]) => vitals[k] !== undefined && vitals[k] !== null && vitals[k] !== "").map(([, label, fmt]) => `${label} ${fmt(vitals)}`);
}

function complaintsText(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((c) => {
      if (!c || typeof c !== "object") return null;
      const r = c as Record<string, unknown>;
      if (typeof r.complaint !== "string" || !r.complaint) return null;
      const duration = [r.duration, r.duration_unit].filter((x) => typeof x === "string" && x).join(" ");
      return duration ? `${r.complaint} (${duration})` : r.complaint;
    })
    .filter((x): x is string => x !== null);
}

export interface HistoryQuery {
  type?: string;
  doctor?: string;
  from?: string;
  to?: string;
  cursor?: KeysetCursor | null;
}

/** The visit history of the record's Visits tab (`public.patient_history_page`, D-4). `null` = not the clinic's patient. */
export async function readPatientHistory(ctx: ServiceContext, patientId: string, query: HistoryQuery): Promise<Result<HistoryPage | null>> {
  const filters: Record<string, string> = {};
  for (const key of ["type", "doctor", "from", "to"] as const) {
    const value = query[key];
    if (value) filters[key] = value;
  }
  const read = await rpcRead(ctx, "patients:view", "patient_history_page", {
    p_patient_id: patientId,
    p_filters: filters,
    p_cursor: query.cursor ?? null,
    p_limit: HISTORY_PAGE_SIZE,
  }, historyPageSchema);
  if (!read.ok || !read.value) return read as Result<null>;
  const d = read.value;
  return {
    ok: true,
    value: {
      nextCursor: cursorFromRow(d.next_cursor),
      prevCursor: cursorFromRow(d.prev_cursor),
      total: d.total,
      totalCapped: d.total_capped,
      doctors: d.doctors.map((x) => ({ id: x.id, fullName: x.full_name ?? "Doctor" })),
      rows: d.rows.map(
        (r): HistoryVisit => ({
          id: r.id,
          at: r.at,
          scheduledAt: r.scheduled_at,
          status: r.status,
          originType: r.origin_type,
          specialty: r.specialty,
          reason: r.reason,
          token: r.token,
          doctor: { id: r.doctor.id, fullName: r.doctor.full_name ?? "Doctor", qualifications: r.doctor.qualifications, registration: r.doctor.registration },
          clinical: r.clinical
            ? {
                chiefComplaints: complaintsText(r.clinical.chief_complaints),
                vitals: vitalsText(r.clinical.vitals),
                notes: r.clinical.notes,
                advice: r.clinical.advice ?? [],
                investigations: r.clinical.investigations ?? [],
              }
            : null,
          diagnoses: r.diagnoses ? r.diagnoses.map((x) => ({ name: x.name, icd11Code: x.icd11_code, isChronic: x.is_chronic })) : null,
          prescription: r.prescription
            ? {
                id: r.prescription.id,
                version: r.prescription.version,
                status: r.prescription.status,
                signedAt: r.prescription.signed_at,
                items: r.prescription.items.map((i) => ({
                  medicineName: i.medicine_name,
                  genericName: i.generic_name,
                  dosage: i.dosage,
                  timing: i.timing,
                  duration: i.duration,
                  instructions: i.special_instructions,
                })),
              }
            : null,
          invoice: r.invoice
            ? { id: r.invoice.id, number: r.invoice.number, status: r.invoice.status, totalPaise: toPaise(r.invoice.total), balancePaise: toPaise(r.invoice.balance) }
            : null,
        }),
      ),
    },
  };
}

/** The record's Documents tab (`public.patient_documents_page`, labs:view). `null` = not the clinic's patient. */
export async function readPatientDocuments(ctx: ServiceContext, patientId: string, cursor: KeysetCursor | null): Promise<Result<DocumentsPage | null>> {
  const read = await rpcRead(ctx, "labs:view", "patient_documents_page", { p_patient_id: patientId, p_cursor: cursor, p_limit: DOCUMENTS_PAGE_SIZE }, documentsPageSchema);
  if (!read.ok || !read.value) return read as Result<null>;
  const d = read.value;
  return {
    ok: true,
    value: {
      nextCursor: cursorFromRow(d.next_cursor),
      prevCursor: cursorFromRow(d.prev_cursor),
      total: d.total,
      totalCapped: d.total_capped,
      rows: d.rows.map((r) => ({
        id: r.id,
        title: r.title,
        documentType: r.document_type,
        reportDate: r.report_date,
        createdAt: r.created_at,
        mimeType: r.mime_type,
        sizeBytes: r.file_size_bytes,
        isAbnormal: r.is_abnormal,
        notes: r.notes,
        uploadedByName: r.uploaded_by_name,
        voided: r.voided ? { at: r.voided.at, byName: r.voided.by_name, reason: r.voided.reason } : null,
      })),
    },
  };
}

const invoiceRowSchema = z.object({
  id: z.string().uuid(),
  invoice_number: z.string(),
  status: z.string(),
  created_at: z.string(),
  total_amount: z.union([z.number(), z.string()]),
  payments: z.array(z.object({ amount: z.union([z.number(), z.string()]) })).nullable(),
  invoice_refunds: z.array(z.object({ amount: z.union([z.number(), z.string()]) })).nullable(),
});

/** The record's Billing tab: the patient's bills (billing:view, RLS), newest first, at most 50, in one statement with what was paid and refunded. */
export async function readPatientInvoices(ctx: ServiceContext, patientId: string): Promise<Result<PatientInvoiceRow[]>> {
  if (!hasPerm(ctx.roles, "billing:view")) return { ok: false, error: appError("FORBIDDEN", { message: PROFILE_MESSAGES.FORBIDDEN }) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (ctx.db.from("invoices") as any)
    .select("id, invoice_number, status, created_at, total_amount, payments(amount), invoice_refunds(amount)")
    .eq("tenant_id", ctx.tenantId)
    .eq("patient_id", patientId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(50);
  if (error) {
    log.error({ event: "patients.invoices.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: PROFILE_MESSAGES.FAILED }) };
  }
  const parsed = z.array(invoiceRowSchema).safeParse(data ?? []);
  if (!parsed.success) return { ok: false, error: appError("INTERNAL", { message: PROFILE_MESSAGES.FAILED }) };
  return {
    ok: true,
    value: parsed.data.map((r) => {
      const total = toPaise(r.total_amount);
      const paid = (r.payments ?? []).reduce((s, p) => s + toPaise(p.amount), 0) - (r.invoice_refunds ?? []).reduce((s, p) => s + toPaise(p.amount), 0);
      const closed = r.status === "cancelled" || r.status === "void";
      return { id: r.id, number: r.invoice_number, status: r.status, createdAt: r.created_at, totalPaise: total, balancePaise: closed ? 0 : Math.max(0, total - paid) };
    }),
  };
}

export const VOID_DOCUMENT_MESSAGES = {
  NOT_FOUND: "This document is no longer in the record.",
  FORBIDDEN: "Your role cannot void documents.",
  VALIDATION_FAILED: `Give a reason of ${VOID_REASON_MIN} to ${VOID_REASON_MAX} characters.`,
  VOID_REASON_INVALID: `Give a reason of ${VOID_REASON_MIN} to ${VOID_REASON_MAX} characters.`,
  DOCUMENT_VOIDED: "This document was already voided.",
  LOCK_TIMEOUT: "This document is being updated. Try again.",
  IDEMPOTENCY_MISMATCH: "This was already submitted with different details. Refresh and try again.",
  INTERNAL: "The document could not be voided. Try again.",
} as const satisfies DbErrorMessages;

const voidResultSchema = z.object({ document_id: z.string().uuid(), voided_at: z.string(), void_reason: z.string(), links_revoked: z.number().int(), replayed: z.boolean() });

export interface VoidDocumentValue {
  documentId: string;
  voidedAt: string;
  reason: string;
  linksRevoked: number;
}

/** `public.void_patient_document` (D-5): labs:edit; the reason is kept on the row (never in the audit row); every share link of the document is revoked. */
export async function voidPatientDocument(ctx: ServiceContext, input: { documentId: string; reason: string }, clientRequestId: string): Promise<Result<VoidDocumentValue>> {
  const id = clientRequestIdSchema.safeParse(clientRequestId);
  const doc = z.string().uuid().safeParse(input.documentId);
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!id.success || !doc.success) return { ok: false, error: appError("VALIDATION_FAILED", { message: VOID_DOCUMENT_MESSAGES.INTERNAL }) };
  if (reason.length < VOID_REASON_MIN || reason.length > VOID_REASON_MAX) {
    return { ok: false, error: appError("VALIDATION_FAILED", { message: VOID_DOCUMENT_MESSAGES.VALIDATION_FAILED }) };
  }
  if (!hasPerm(ctx.roles, "labs:edit")) return { ok: false, error: appError("FORBIDDEN", { message: VOID_DOCUMENT_MESSAGES.FORBIDDEN }) };
  const outcome = await callCommand(
    ctx,
    "void_patient_document",
    { p_document_id: doc.data, p_reason: reason, p_client_request_id: id.data },
    voidResultSchema,
    VOID_DOCUMENT_MESSAGES,
    { event: "patients.document_void.failed" },
  );
  if (!outcome.ok) return outcome;
  const v = outcome.value;
  return { ok: true, value: { documentId: v.document_id, voidedAt: v.voided_at, reason: v.void_reason, linksRevoked: v.links_revoked } };
}

export const AI_OBJECTION_MESSAGES = {
  FORBIDDEN: "Only a doctor, the front desk or the clinic owner can clear an objection.",
  NOT_FOUND: "Patient record not found.",
  INTERNAL: "The AI preference could not be saved. Try again.",
} as const;

/**
 * The patient's objection to AI-assisted processing (08 hand-off, AI-03): a direct update of `ai_processing_objected` under RLS (patients:edit); the
 * database stamps who and when, refuses a clear by anyone but a doctor, a receptionist or the owner (000092 / 000094, 42501) and writes the `patient.ai_objection.set` / `.cleared`
 * audit row (existing triggers). Idempotent by value.
 */
export async function setPatientAiObjection(ctx: ServiceContext, patientId: string, objected: boolean): Promise<Result<{ aiObjected: boolean; aiObjectedAt: string | null }>> {
  if (!hasPerm(ctx.roles, "patients:edit")) return { ok: false, error: appError("FORBIDDEN", { message: AI_OBJECTION_MESSAGES.FORBIDDEN }) };
  if (!z.string().uuid().safeParse(patientId).success || typeof objected !== "boolean") {
    return { ok: false, error: appError("VALIDATION_FAILED", { message: AI_OBJECTION_MESSAGES.INTERNAL }) };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (ctx.db.from("patients") as any)
    .update({ ai_processing_objected: objected })
    .eq("tenant_id", ctx.tenantId)
    .eq("id", patientId)
    .eq("is_deleted", false)
    .select("ai_processing_objected, objected_at");
  if (error) {
    const code = (error as { code?: string }).code;
    if (code === "42501") return { ok: false, error: appError("FORBIDDEN", { message: AI_OBJECTION_MESSAGES.FORBIDDEN }) };
    log.error({ event: "patients.ai_objection.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: AI_OBJECTION_MESSAGES.INTERNAL }) };
  }
  const row = Array.isArray(data) ? data[0] : null;
  if (!row) return { ok: false, error: appError("NOT_FOUND", { message: AI_OBJECTION_MESSAGES.NOT_FOUND }) };
  return { ok: true, value: { aiObjected: Boolean(row.ai_processing_objected), aiObjectedAt: row.objected_at ?? null } };
}

import "server-only";

import { z } from "zod";
import type { ServiceContext } from "@/lib/auth/context";
import { callCommand } from "@/lib/commands/call-command";
import { clientRequestIdSchema } from "@/lib/commands/request-id";
import type { DbErrorMessages } from "@/lib/db/errors";
import { appError, type Result } from "@/lib/errors/app-error";
import { hasPerm } from "@/lib/permissions";
import {
  createRequestSchema,
  decideRequestSchema,
  liftRestrictionSchema,
  REGISTER_PAGE_SIZE,
  retentionSettingsSchema,
  withdrawRequestSchema,
  type PrivacyDecision,
  type PrivacyRequestKind,
  type PrivacyRequestRow,
  type PrivacyRequestStatus,
  type RegisterFilter,
} from "./schema";

/**
 * Privacy requests and restriction (V2-13 13-02; P1-11, P1-17, D-2, D-4, D-9, D-10; migration 000178). Every write is one SECURITY DEFINER
 * command: the database checks the actor, the active clinic and the permission (privacy:request to record and withdraw, privacy:decide
 * — the owner — to decide, lift a restriction or set the retention), replays a repeated request id and writes the audit row in the same
 * transaction. Reads go through RLS: a restricted patient and their requests are invisible to everyone but the owner.
 */

const MESSAGES = {
  NOT_FOUND: "This patient or request was not found.",
  FORBIDDEN: "Only the clinic owner can do this.",
  VALIDATION_FAILED: "Check the details and try again.",
  REQUEST_STATE_INVALID: "This request has already been decided, withdrawn or carried out.",
  PATIENT_ERASED: "This patient's erasure is scheduled or done, so the restriction cannot be lifted.",
  PATIENT_NOT_RESTRICTED: "This patient is not restricted.",
  LOCK_TIMEOUT: "The record is busy. Try again.",
  IDEMPOTENCY_MISMATCH: "This was already submitted with different details. Refresh and try again.",
  INTERNAL: "Could not save the privacy request. Try again.",
} as const satisfies DbErrorMessages;

function invalid(): { ok: false; error: ReturnType<typeof appError> } {
  return { ok: false, error: appError("VALIDATION_FAILED", { message: MESSAGES.VALIDATION_FAILED }) };
}

const createResult = z.object({ request_id: z.string().guid(), status: z.literal("received"), due_at: z.string(), replayed: z.boolean() });
const decideResult = z.object({
  request_id: z.string().guid(),
  status: z.enum(["executed", "scheduled", "rejected"]),
  decision: z.enum(["restrict", "erase", "reject", "fulfil"]),
  cooloff_until: z.string().nullable(),
  replayed: z.boolean(),
});
const withdrawResult = z.object({ request_id: z.string().guid(), status: z.literal("withdrawn"), replayed: z.boolean() });
const liftResult = z.object({ patient_id: z.string().guid(), restricted: z.literal(false), replayed: z.boolean() });
const retentionResult = z.object({ clinical_years: z.number().int(), replayed: z.boolean() });

export async function createRequest(
  ctx: ServiceContext,
  input: unknown,
  clientRequestId: string
): Promise<Result<{ requestId: string; dueAt: string }>> {
  const parsed = createRequestSchema.safeParse(input);
  if (!parsed.success || !clientRequestIdSchema.safeParse(clientRequestId).success) return invalid();
  if (!hasPerm(ctx.roles, "privacy:request")) return { ok: false, error: appError("FORBIDDEN", { message: MESSAGES.FORBIDDEN }) };
  const out = await callCommand(
    ctx,
    "privacy_request_create",
    {
      p_patient_id: parsed.data.patientId,
      p_kind: parsed.data.kind,
      p_note: parsed.data.note ?? null,
      p_client_request_id: clientRequestId,
    },
    createResult,
    MESSAGES,
    { event: "privacy.request_create.failed" }
  );
  if (!out.ok) return out;
  return { ok: true, value: { requestId: out.value.request_id, dueAt: out.value.due_at } };
}

export async function decideRequest(
  ctx: ServiceContext,
  input: unknown,
  clientRequestId: string
): Promise<Result<{ status: string; decision: PrivacyDecision; cooloffUntil: string | null }>> {
  const parsed = decideRequestSchema.safeParse(input);
  if (!parsed.success || !clientRequestIdSchema.safeParse(clientRequestId).success) return invalid();
  if (!hasPerm(ctx.roles, "privacy:decide")) return { ok: false, error: appError("FORBIDDEN", { message: MESSAGES.FORBIDDEN }) };
  const out = await callCommand(
    ctx,
    "privacy_request_decide",
    {
      p_request_id: parsed.data.requestId,
      p_decision: parsed.data.decision,
      p_reason: parsed.data.reason,
      p_client_request_id: clientRequestId,
    },
    decideResult,
    MESSAGES,
    { event: "privacy.request_decide.failed" }
  );
  if (!out.ok) return out;
  return { ok: true, value: { status: out.value.status, decision: out.value.decision, cooloffUntil: out.value.cooloff_until } };
}

export async function withdrawRequest(ctx: ServiceContext, input: unknown, clientRequestId: string): Promise<Result<{ status: string }>> {
  const parsed = withdrawRequestSchema.safeParse(input);
  if (!parsed.success || !clientRequestIdSchema.safeParse(clientRequestId).success) return invalid();
  if (!hasPerm(ctx.roles, "privacy:request")) return { ok: false, error: appError("FORBIDDEN", { message: MESSAGES.FORBIDDEN }) };
  const out = await callCommand(
    ctx,
    "privacy_request_withdraw",
    { p_request_id: parsed.data.requestId, p_client_request_id: clientRequestId },
    withdrawResult,
    MESSAGES,
    { event: "privacy.request_withdraw.failed" }
  );
  if (!out.ok) return out;
  return { ok: true, value: { status: out.value.status } };
}

export async function liftRestriction(ctx: ServiceContext, input: unknown, clientRequestId: string): Promise<Result<{ restricted: false }>> {
  const parsed = liftRestrictionSchema.safeParse(input);
  if (!parsed.success || !clientRequestIdSchema.safeParse(clientRequestId).success) return invalid();
  if (!hasPerm(ctx.roles, "privacy:decide")) return { ok: false, error: appError("FORBIDDEN", { message: MESSAGES.FORBIDDEN }) };
  const out = await callCommand(
    ctx,
    "patient_restriction_lift",
    { p_patient_id: parsed.data.patientId, p_reason: parsed.data.reason, p_client_request_id: clientRequestId },
    liftResult,
    MESSAGES,
    { event: "privacy.restriction_lift.failed" }
  );
  if (!out.ok) return out;
  return { ok: true, value: { restricted: false } };
}

export async function setRetention(ctx: ServiceContext, input: unknown, clientRequestId: string): Promise<Result<{ clinicalYears: number }>> {
  const parsed = retentionSettingsSchema.safeParse(input);
  if (!parsed.success || !clientRequestIdSchema.safeParse(clientRequestId).success) return invalid();
  if (!hasPerm(ctx.roles, "privacy:decide")) return { ok: false, error: appError("FORBIDDEN", { message: MESSAGES.FORBIDDEN }) };
  const out = await callCommand(
    ctx,
    "retention_settings_set",
    { p_clinical_years: parsed.data.clinicalYears, p_client_request_id: clientRequestId },
    retentionResult,
    MESSAGES,
    { event: "privacy.retention_set.failed" }
  );
  if (!out.ok) return out;
  return { ok: true, value: { clinicalYears: out.value.clinical_years } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Reads (RLS)

const REQUEST_COLUMNS =
  "id, patient_id, requested_by, kind, status, decision, received_at, due_at, decided_at, cooloff_until, executed_at, patient:patients(full_name)";

interface RequestDbRow {
  id: string;
  patient_id: string;
  requested_by: string;
  kind: PrivacyRequestKind;
  status: PrivacyRequestStatus;
  decision: PrivacyDecision | null;
  received_at: string;
  due_at: string;
  decided_at: string | null;
  cooloff_until: string | null;
  executed_at: string | null;
  patient: { full_name: string | null } | null;
}

function toRow(r: RequestDbRow, now: number): PrivacyRequestRow {
  return {
    id: r.id,
    patientId: r.patient_id,
    patientName: r.patient?.full_name ?? null,
    requestedBy: r.requested_by,
    kind: r.kind,
    status: r.status,
    decision: r.decision,
    receivedAt: r.received_at,
    dueAt: r.due_at,
    decidedAt: r.decided_at,
    cooloffUntil: r.cooloff_until,
    executedAt: r.executed_at,
    overdue: r.status === "received" && Date.parse(r.due_at) < now,
  };
}

/** One page of the clinic's register (`privacy:request`), filtered by the URL view; newest first, overdue first in "open". */
export async function listRequests(
  ctx: ServiceContext,
  filter: RegisterFilter,
  now: Date = new Date()
): Promise<{ rows: PrivacyRequestRow[]; total: number; overdue: number }> {
  const from = (filter.page - 1) * REGISTER_PAGE_SIZE;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (ctx.db.from("privacy_requests") as any).select(REQUEST_COLUMNS, { count: "exact" }).eq("tenant_id", ctx.tenantId);
  if (filter.view === "open") q = q.in("status", ["received", "scheduled"]).order("due_at", { ascending: true });
  else if (filter.view === "overdue") q = q.eq("status", "received").lt("due_at", now.toISOString()).order("due_at", { ascending: true });
  else if (filter.view === "decided") q = q.in("status", ["executed", "rejected", "withdrawn"]).order("decided_at", { ascending: false, nullsFirst: false });
  else q = q.order("received_at", { ascending: false });
  q = q.order("id", { ascending: true }).range(from, from + REGISTER_PAGE_SIZE - 1);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const overdueQ = (ctx.db.from("privacy_requests") as any)
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", ctx.tenantId)
    .eq("status", "received")
    .lt("due_at", now.toISOString());

  const [{ data, count, error }, overdueRes] = await Promise.all([q, overdueQ]);
  if (error) throw new Error("privacy register read failed");
  const t = now.getTime();
  return { rows: ((data ?? []) as RequestDbRow[]).map((r) => toRow(r, t)), total: count ?? 0, overdue: overdueRes.count ?? 0 };
}

export interface PatientPrivacyState {
  restricted: boolean;
  erased: boolean;
  requests: Array<PrivacyRequestRow & { note: string | null }>;
}

/** The patient record's privacy section: the restriction state and the patient's requests (RLS hides both from non-owners when restricted). */
export async function getPatientPrivacy(ctx: ServiceContext, patientId: string, now: Date = new Date()): Promise<PatientPrivacyState> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [patient, requests] = await Promise.all([
    ctx.db.from("patients").select("status, erased_at").eq("tenant_id", ctx.tenantId).eq("id", patientId).maybeSingle(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ctx.db.from("privacy_requests") as any)
      .select(`${REQUEST_COLUMNS}, note`)
      .eq("tenant_id", ctx.tenantId)
      .eq("patient_id", patientId)
      .order("received_at", { ascending: false })
      .limit(20),
  ]);
  const status = (patient.data as { status: string | null; erased_at: string | null } | null)?.status ?? null;
  const erasedAt = (patient.data as { erased_at: string | null } | null)?.erased_at ?? null;
  const t = now.getTime();
  return {
    restricted: status === "restricted" || status === "erased" || erasedAt !== null,
    erased: status === "erased" || erasedAt !== null,
    requests: ((requests.data ?? []) as Array<RequestDbRow & { note: string | null }>).map((r) => ({ ...toRow(r, t), note: r.note })),
  };
}

/** The clinic's clinical retention in years (7 when unset). */
export async function getRetentionYears(ctx: ServiceContext): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (ctx.db.from("tenant_retention_settings") as any)
    .select("clinical_years")
    .eq("tenant_id", ctx.tenantId)
    .maybeSingle();
  return (data as { clinical_years: number } | null)?.clinical_years ?? 7;
}

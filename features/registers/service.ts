import "server-only";

import type { z } from "zod";
import { hasPerm, type Permission } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { appError, type Result } from "@/lib/errors/app-error";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { toPaise } from "@/lib/money";
import { cursorFromRow, type KeysetCursor } from "@/lib/pagination/keyset";
import { LIVE_DOMAINS, emptyVersions, type Versions } from "@/lib/live/domains";
import {
  REGISTER_MESSAGES,
  REGISTER_PAGE_SIZE,
  patientsPageSchema,
  referralsPageSchema,
  visitsPageSchema,
  type PatientsPage,
  type ReferralsPage,
  type VisitsPage,
  type REFERRAL_DIRECTIONS,
} from "./schema";

/**
 * The registers' reads (V2-11 11-01, D-1, D-2): each page is ONE call of its STABLE INVOKER function (migration 000171) on the caller's own client, the
 * tenant from the session only (ADR-0005 D1). The permission is checked here and again in the database (NULL = refused). PHI: the answers are rendered
 * server-side into `private, no-store` pages and never cached on the device.
 */
async function rpcPage<S extends z.ZodTypeAny>(
  ctx: ServiceContext,
  permission: Permission,
  fn: "patients_page" | "visits_page" | "referrals_page",
  args: Record<string, unknown>,
  schema: S,
): Promise<Result<z.infer<S>>> {
  if (!hasPerm(ctx.roles, permission)) return { ok: false, error: appError("FORBIDDEN", { message: REGISTER_MESSAGES.FORBIDDEN }) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (ctx.db as any).rpc(fn, { p_tenant_id: ctx.tenantId, ...args });
  if (error) {
    log.error({ event: `registers.${fn}.failed`, code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: REGISTER_MESSAGES.FAILED }) };
  }
  // The inputs were shaped by the caller's URL spec, so NULL is the database refusing (a role change since the session was read, a locked clinic, or an
  // out-of-range filter such as a custom range over 366 days).
  if (data === null) return { ok: false, error: appError("FORBIDDEN", { message: REGISTER_MESSAGES.FORBIDDEN }) };
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    log.error({ event: `registers.${fn}.failed`, code: "shape", requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: REGISTER_MESSAGES.FAILED }) };
  }
  return { ok: true, value: parsed.data };
}

function keyset(d: { next_cursor: unknown; prev_cursor: unknown; total: number; total_capped: boolean }) {
  return { nextCursor: cursorFromRow(d.next_cursor), prevCursor: cursorFromRow(d.prev_cursor), total: d.total, totalCapped: d.total_capped };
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

export interface PageQuery {
  cursor?: KeysetCursor | null;
  limit?: number;
}

/** The patient directory (patients:view): `q` is a name, ABHA id or mobile number (D-2, the database's rules). */
export async function readPatientsPage(ctx: ServiceContext, query: PageQuery & { q?: string }): Promise<Result<PatientsPage>> {
  const read = await rpcPage(ctx, "patients:view", "patients_page", {
    p_q: query.q ?? null,
    p_filters: {},
    p_cursor: query.cursor ?? null,
    p_limit: query.limit ?? REGISTER_PAGE_SIZE,
  }, patientsPageSchema);
  if (!read.ok) return read;
  const d = read.value;
  return {
    ok: true,
    value: {
      ...keyset(d),
      searched: d.searched,
      rows: d.rows.map((r) => ({ id: r.id, fullName: r.full_name, phone: r.phone, age: r.age, sex: r.sex, abhaId: r.abha_id, createdAt: r.created_at })),
    },
  };
}

export interface VisitsQuery extends PageQuery {
  preset?: string;
  start?: string;
  end?: string;
  doctor?: string;
  status?: string;
  specialty?: string;
  search?: string;
}

/** The clinic visits register (appointments:view), the filters of the URL; clinical parts per role (the database decides). */
export async function readVisitsPage(ctx: ServiceContext, query: VisitsQuery): Promise<Result<VisitsPage>> {
  const filters: Record<string, string> = {};
  for (const key of ["preset", "start", "end", "doctor", "status", "specialty", "search"] as const) {
    const value = query[key];
    if (value) filters[key] = value;
  }
  const read = await rpcPage(ctx, "appointments:view", "visits_page", {
    p_filters: filters,
    p_cursor: query.cursor ?? null,
    p_limit: query.limit ?? REGISTER_PAGE_SIZE,
  }, visitsPageSchema);
  if (!read.ok) {
    // A custom range the database refuses (reversed, over 366 days) is the one NULL a member gets for their own input.
    if (read.error.code === "FORBIDDEN" && query.preset === "custom" && hasPerm(ctx.roles, "appointments:view")) {
      return { ok: false, error: appError("VALIDATION_FAILED", { message: REGISTER_MESSAGES.RANGE }) };
    }
    return read;
  }
  const d = read.value;
  return {
    ok: true,
    value: {
      ...keyset(d),
      range: d.range,
      versions: versionsOf(d.versions),
      metrics: {
        total: d.metrics.total,
        completed: d.metrics.completed,
        inConsultation: d.metrics.in_consultation,
        waiting: d.metrics.waiting,
        billedPaise: toPaise(d.metrics.billed),
      },
      rows: d.rows.map((r) => ({
        id: r.id,
        at: r.at,
        scheduledAt: r.scheduled_at,
        status: r.status,
        originType: r.origin_type,
        specialty: r.specialty,
        reason: r.reason,
        token: r.token,
        patient: { id: r.patient.id, fullName: r.patient.full_name ?? "Patient", phone: r.patient.phone, age: r.patient.age, sex: r.patient.sex },
        doctor: { id: r.doctor.id, fullName: r.doctor.full_name ?? "Doctor", specialty: r.doctor.specialty },
        diagnoses: r.diagnoses,
        prescription: r.prescription,
        invoice: r.invoice
          ? { id: r.invoice.id, number: r.invoice.number, status: r.invoice.status, totalPaise: toPaise(r.invoice.total), balancePaise: toPaise(r.invoice.balance) }
          : null,
      })),
    },
  };
}

export interface ReferralsQuery extends PageQuery {
  dir?: (typeof REFERRAL_DIRECTIONS)[number];
  status?: string;
  urgency?: string;
  q?: string;
}

/** The referrals register (consultations:view, the referrals table's read permission): outbound or inbound. */
export async function readReferralsPage(ctx: ServiceContext, query: ReferralsQuery): Promise<Result<ReferralsPage>> {
  const filters: Record<string, string> = {};
  if (query.status) filters.status = query.status;
  if (query.urgency) filters.urgency = query.urgency;
  if (query.q) filters.q = query.q;
  const read = await rpcPage(ctx, "consultations:view", "referrals_page", {
    p_direction: query.dir ?? "outbound",
    p_filters: filters,
    p_cursor: query.cursor ?? null,
    p_limit: query.limit ?? REGISTER_PAGE_SIZE,
  }, referralsPageSchema);
  if (!read.ok) return read;
  const d = read.value;
  return {
    ok: true,
    value: {
      ...keyset(d),
      direction: d.direction,
      counts: { outbound: d.counts.outbound, inbound: d.counts.inbound, outboundCapped: d.counts.outbound_capped, inboundCapped: d.counts.inbound_capped },
      directoryListed: d.directory_listed,
      rows: d.rows.map((r) => ({
        id: r.id,
        at: r.at,
        status: r.status,
        urgency: r.urgency,
        referredToName: r.referred_to_name,
        referredToSpecialty: r.referred_to_specialty,
        referredToFacility: r.referred_to_facility,
        reason: r.reason,
        provisionalDiagnosis: r.provisional_diagnosis,
        closureNotes: r.closure_notes,
        consented: r.consented,
        patient: r.patient
          ? { id: r.patient.id, fullName: r.patient.full_name ?? "Patient", phone: r.patient.phone, age: r.patient.age, sex: r.patient.sex }
          : null,
        clinic: r.clinic,
        history: r.history ?? null,
      })),
    },
  };
}

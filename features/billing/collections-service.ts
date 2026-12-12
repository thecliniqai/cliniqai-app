import "server-only";

import { hasPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { appError, type Result } from "@/lib/errors/app-error";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { daysBetweenYmd } from "@/lib/datetime";
import { toPaise } from "@/lib/money";
import { cursorFromRow } from "@/lib/pagination/keyset";
import { LIVE_DOMAINS, emptyVersions, type Versions } from "@/lib/live/domains";
import {
  COLLECTIONS_MAX_DAYS,
  COLLECTIONS_MESSAGES,
  COLLECTIONS_PAGE_SIZE,
  collectionsRowSchema,
  type CollectionsPage,
  type CollectionsQuery,
  type MethodTotals,
} from "./collections-schema";

/**
 * The collections register's one read (V2-10 10-05, D-13): `public.billing_collections` (STABLE INVOKER, migration 000144) on the caller's own client, the
 * tenant from the session only (ADR-0005 D1), `billing:view`. The page, the CSV route and the daily summary (`reports-service.ts`) all read through here, so
 * the register, its export and the summary agree. Money in integer paise (D-1).
 */
export async function readCollections(ctx: ServiceContext, query: CollectionsQuery): Promise<Result<CollectionsPage>> {
  const read = await readPage(ctx, query, true);
  if (!read.ok) return read;
  const { totals, ...page } = read.value;
  if (!totals) {
    log.error({ event: "billing.collections.failed", code: "shape", requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: COLLECTIONS_MESSAGES.FAILED }) };
  }
  return { ok: true, value: { ...page, totals } };
}

type PageWithoutTotals = Omit<CollectionsPage, "totals"> & { totals: CollectionsPage["totals"] | null };

/** One page; `withTotals: false` asks the database not to compute the whole-filter totals (10-06: the CSV reads them once, on its first page). */
async function readPage(ctx: ServiceContext, query: CollectionsQuery, withTotals: boolean): Promise<Result<PageWithoutTotals>> {
  if (!hasPerm(ctx.roles, "billing:view")) return { ok: false, error: appError("FORBIDDEN", { message: COLLECTIONS_MESSAGES.FORBIDDEN }) };
  if (query.from !== undefined || query.to !== undefined) {
    const from = query.from ?? query.to!;
    const to = query.to ?? query.from!;
    const days = daysBetweenYmd(from, to);
    if (days === null || days < 0 || days > COLLECTIONS_MAX_DAYS - 1) {
      return { ok: false, error: appError("VALIDATION_FAILED", { message: COLLECTIONS_MESSAGES.RANGE }) };
    }
  }
  const filters: Record<string, string | boolean> = {};
  if (query.summary) filters.summary = true;
  if (query.method) filters.method = query.method;
  if (query.kind) filters.kind = query.kind;
  if (query.status) filters.status = query.status;
  if (query.doctor) filters.doctor = query.doctor;
  if (!withTotals) filters.totals = false;
  const from = query.from ?? query.to ?? null;
  const to = query.to ?? query.from ?? null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (ctx.db as any).rpc("billing_collections", {
    p_tenant_id: ctx.tenantId,
    p_from: from,
    p_to: to,
    p_filters: filters,
    p_cursor: query.cursor ?? null,
    p_limit: query.limit ?? COLLECTIONS_PAGE_SIZE,
  });
  if (error) {
    log.error({ event: "billing.collections.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: COLLECTIONS_MESSAGES.FAILED }) };
  }
  // The inputs were checked above, so NULL is the database refusing the caller (a locked clinic, a role change since the session was read).
  if (data === null) return { ok: false, error: appError("FORBIDDEN", { message: COLLECTIONS_MESSAGES.FORBIDDEN }) };
  const parsed = collectionsRowSchema.safeParse(data);
  if (!parsed.success) {
    log.error({ event: "billing.collections.failed", code: "shape", requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false, error: appError("INTERNAL", { message: COLLECTIONS_MESSAGES.FAILED }) };
  }
  const d = parsed.data;
  const totals = (t: { collected: number | string; refunded: number | string; net: number | string }): MethodTotals => ({
    collectedPaise: toPaise(t.collected),
    refundedPaise: toPaise(t.refunded),
    netPaise: toPaise(t.net),
  });
  return {
    ok: true,
    value: {
      range: d.range,
      versions: versionsOf(d.versions),
      rows: d.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        at: r.at,
        amountPaise: toPaise(r.amount),
        method: r.method,
        reference: r.reference,
        invoiceId: r.invoice_id,
        invoiceNumber: r.invoice_number,
        invoiceStatus: r.invoice_status,
        patientName: r.patient_name ?? "Patient",
        doctorId: r.doctor_id,
        doctorName: r.doctor_name,
      })),
      nextCursor: cursorFromRow(d.next_cursor),
      prevCursor: cursorFromRow(d.prev_cursor),
      totals: d.totals
        ? {
            count: d.totals.count,
            ...totals(d.totals),
            byMethod: { cash: totals(d.totals.by_method.cash), upi: totals(d.totals.by_method.upi), card: totals(d.totals.by_method.card) },
          }
        : null,
      invoices: d.invoices
        ? { count: d.invoices.count, billedPaise: toPaise(d.invoices.billed), outstandingPaise: toPaise(d.invoices.outstanding) }
        : null,
    },
  };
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

/**
 * Every row of a filter, page by page through the cursor (the CSV export; at most `maxRows`, then `truncated`). The whole-filter totals are read once, with
 * the first page; the later pages ask for rows only (10-06, M-1: the totals were recomputed on every page).
 */
export async function readAllCollections(
  ctx: ServiceContext,
  query: Omit<CollectionsQuery, "cursor" | "limit">,
  maxRows = 20_000,
): Promise<Result<{ page: CollectionsPage; truncated: boolean }>> {
  const first = await readCollections(ctx, { ...query, limit: 1000 });
  if (!first.ok) return first;
  const rows = [...first.value.rows];
  let cursor = first.value.nextCursor;
  while (cursor && rows.length < maxRows) {
    const next = await readPage(ctx, { ...query, cursor, limit: 1000 }, false);
    if (!next.ok) return next;
    rows.push(...next.value.rows);
    cursor = next.value.nextCursor;
  }
  return { ok: true, value: { page: { ...first.value, rows: rows.slice(0, maxRows), nextCursor: null }, truncated: cursor !== null || rows.length > maxRows } };
}

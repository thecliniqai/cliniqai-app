import { NextResponse, type NextRequest } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { readAllCollections } from "@/features/billing/collections-service";
import { COLLECTION_FILTER_SPEC } from "@/features/billing/collections-schema";
import { formatCollectionsCsv } from "@/features/billing/csv-utils";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { getTenantTimeZone } from "@/lib/datetime/server";
import { timedRoute } from "@/lib/observability/server-timing";
import { recordAudit } from "@/lib/audit/audit";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * GET /api/billing/collections/csv?from=&to=&method=&kind=&status=&doctor= : the collections register's CSV of the current filter (V2-10 10-05, D-13).
 * - Session → `resolveServiceContext("billing:view")`; the clinic comes from the session only (a `tenant` parameter is not a filter and is ignored); the
 *   rows come from `public.billing_collections` on the user's own client (INVOKER, RLS), page by page through its cursor, the same read as the register.
 * - 401 unauthenticated, 403 without the permission or a membership (and `SUBSCRIPTION_LOCKED` for a locked clinic), 400 for a range the register refuses
 *   (more than 92 days or reversed), 503 when Auth could not answer, 500 when the database could not. Fixed bodies.
 * - 200 `text/csv` as an attachment, `Cache-Control: private, no-store` on every answer.
 * - V2-10 10-06 (L-4(a), F-7): every export writes one `invoice.collections_export` audit row (the range, the row count and the NAMES of the filters used;
 *   no patient data); an export whose audit row cannot be written is not delivered (500).
 */
async function handleGet(request: NextRequest) {
  const resolved = await resolveServiceContext("billing:view");
  if (!resolved.ok) {
    if (resolved.reason === "unauthenticated") return new NextResponse("Unauthorized", { status: 401, headers: NO_STORE });
    if (resolved.reason === "locked") {
      return NextResponse.json({ error: resolved.error, code: "SUBSCRIPTION_LOCKED" }, { status: 403, headers: NO_STORE });
    }
    if (resolved.reason === "unavailable") return new NextResponse(CONTEXT_FAILURE_MESSAGE, { status: 503, headers: NO_STORE });
    return new NextResponse("Forbidden", { status: 403, headers: NO_STORE });
  }
  const ctx = resolved.ctx;
  const filters = readUrlFilters(COLLECTION_FILTER_SPEC, request.nextUrl.searchParams);
  const result = await readAllCollections(ctx, filters);
  if (!result.ok) {
    if (result.error.code === "VALIDATION_FAILED") return new NextResponse(result.error.message, { status: 400, headers: NO_STORE });
    if (result.error.code === "FORBIDDEN") return new NextResponse("Forbidden", { status: 403, headers: NO_STORE });
    return new NextResponse("Collections could not be exported.", { status: 500, headers: NO_STORE });
  }
  const { page, truncated } = result.value;
  try {
    await recordAudit(ctx, {
      action: "invoice.collections_export",
      entityType: "clinic",
      entityId: ctx.tenantId,
      metadata: {
        date_from: page.range.from,
        date_to: page.range.to,
        row_count: page.rows.length,
        filter_keys: (["method", "kind", "status", "doctor"] as const).filter((k) => filters[k] !== undefined),
      },
    });
  } catch (err: unknown) {
    log.error({ event: "billing.collections_export_audit.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return new NextResponse("Collections could not be exported.", { status: 500, headers: NO_STORE });
  }
  const zone = await getTenantTimeZone(ctx.db, ctx.tenantId);
  const csv = formatCollectionsCsv(page, zone, truncated);
  const name = `Collections_${page.range.from}_to_${page.range.to}.csv`;
  return new Response(csv, {
    status: 200,
    headers: { ...NO_STORE, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
  });
}

export const GET = timedRoute(handleGet);

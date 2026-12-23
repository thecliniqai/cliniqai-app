import { NextRequest, NextResponse } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import { DPDP_EXPORT_PERMISSION, exportPatientDpdpArchive, recordDpdpExportAudit } from "@/features/dpdp/export";
import { generateDpdpMedicalSummaryPdf } from "@/features/dpdp/pdf/generator";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";
import { getTenantTimeZone } from "@/lib/datetime/server";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/patients/[id]/export?format=json|pdf: the in-app DPDP Right to Access export for clinic staff
 * (components/patients/dpdp-export-actions.tsx). Ruling 01-09: this legal-rights feature must not depend on the
 * public `/api/v1` switch (default off), so it lives here and authenticates from the session cookie only.
 * - Session → `resolveServiceContext("exports:create")` (DPDP_EXPORT_PERMISSION, the permission
 *   `exportPatientDpdpArchive` asserts for staff; owner only today, ruling 01-09); the tenant comes from the session,
 *   reads run on the user's own JWT client (RLS applies). No service-role client.
 * - 401 unauthenticated, 403 without the permission, 404 for a patient outside the caller's tenant (or a non-UUID
 *   id). Error bodies are fixed strings; nothing from the database reaches the caller.
 * Same formats and headers as the `/api/v1` export (which stays on the API-key path, behind the switch).
 */
async function handleGet(req: NextRequest, { params }: RouteContext) {
  const resolved = await resolveServiceContext(DPDP_EXPORT_PERMISSION, "full", { sensitive: "dpdp.export" });
  if (!resolved.ok) {
    if (resolved.reason === "unauthenticated") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (resolved.reason === "forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // 06-09d: Supabase Auth could not answer: 503, never 401 (no sign-out during an Auth incident).
    if (resolved.reason === "unavailable") {
      return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
    }
    return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 500 });
  }
  const ctx = resolved.ctx;

  // D-11 (V2-11 11-04): the data export needs recent authentication at the most-sensitive level. 403 with the machine
  // reason; the export button opens the re-auth dialog on it and asks again.
  const recent = await requireRecentAuth("dpdp.export", "most-sensitive");
  if (!recent.ok) {
    if (recent.reason === "UNAUTHENTICATED") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (recent.reason === "UNAVAILABLE") {
      return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
    }
    return NextResponse.json({ error: recent.error, reason: recent.reason }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }

  const { id } = await params;
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: "Patient not found." }, { status: 404 });
  }

  const format = req.nextUrl.searchParams.get("format") === "pdf" ? "pdf" : "json";

  let bundle: Awaited<ReturnType<typeof exportPatientDpdpArchive>>;
  try {
    // One audit row per export (05-11c): the service writes it for JSON; a PDF is audited below, once rendered. An
    // unreadable section fails the whole export (ExportIncompleteError → the fixed 500 below, no audit row).
    bundle = await exportPatientDpdpArchive(ctx, id, { format, skipAudit: format === "pdf" });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.startsWith("Patient not found")) {
      return NextResponse.json({ error: "Patient not found." }, { status: 404 });
    }
    log.error({ event: "dpdp.export_route.failed", code: errorTag(err), requestId: await getRequestId() });
    return NextResponse.json({ error: "Export failed. Please try again." }, { status: 500 });
  }

  if (format === "pdf") {
    let pdfBuffer: Buffer;
    try {
      pdfBuffer = await generateDpdpMedicalSummaryPdf(bundle, await getTenantTimeZone(ctx.db, ctx.tenantId));
    } catch (err) {
      log.error({ event: "dpdp.export_pdf_render.failed", code: errorTag(err), requestId: await getRequestId() });
      return NextResponse.json({ error: "Export failed. Please try again." }, { status: 500 });
    }
    await recordDpdpExportAudit(ctx, id, "pdf");
    return new Response(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="medical-summary-${id}.pdf"`,
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(JSON.stringify(bundle, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="patient-dpdp-export-${id}.json"`,
      "Cache-Control": "no-store",
    },
  });
}

/** V2-09e 09E-02 (R-20): the answer carries `Server-Timing` and the request writes its `request.timing` line. */
export const GET = timedRoute(handleGet);

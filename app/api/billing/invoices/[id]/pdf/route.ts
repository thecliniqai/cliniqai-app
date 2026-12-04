import { NextResponse } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { isUuid } from "@/lib/utils/filter-values";
import { readSaasInvoice, renderSaasInvoicePdf } from "@/features/subscriptions/invoice-pdf/render";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * V2-13b 13B-04 (SUB-05, D-13): the clinic's SaaS tax invoice / credit note as a PDF, rendered on demand from the row. Owner/admin of
 * the session's active clinic (clinic:manage), at any access level (billing scope: also while locked or archived); the row is read
 * under RLS (authz.billing_tenant_ids), so another clinic's id is a 404. Fixed bodies; `private, no-store`.
 */
async function handleGet(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const resolved = await resolveServiceContext("clinic:manage", "billing");
    if (!resolved.ok) {
      if (resolved.reason === "unauthenticated") return new NextResponse("Unauthorized", { status: 401, headers: NO_STORE });
      if (resolved.reason === "forbidden") return new NextResponse("Forbidden", { status: 403, headers: NO_STORE });
      if (resolved.reason === "unavailable") return new NextResponse(CONTEXT_FAILURE_MESSAGE, { status: 503, headers: NO_STORE });
      return new NextResponse(CONTEXT_FAILURE_MESSAGE, { status: 500, headers: NO_STORE });
    }
    if (!isUuid(id)) return new NextResponse("Invoice not found", { status: 404, headers: NO_STORE });
    const invoice = await readSaasInvoice(resolved.ctx.db, id);
    if (!invoice) return new NextResponse("Invoice not found", { status: 404, headers: NO_STORE });
    const buffer = await renderSaasInvoicePdf(invoice);
    const download = new URL(request.url).searchParams.get("download") === "true";
    const filename = `ClinicOS-${invoice.number.replace(/[^A-Za-z0-9-]/g, "-")}.pdf`;
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
        ...NO_STORE,
      },
    });
  } catch (err) {
    log.error({ event: "subscriptions.invoice_pdf_route.failed", code: errorTag(err), requestId: await getRequestId() });
    return new NextResponse("Internal Server Error", { status: 500, headers: NO_STORE });
  }
}

export const GET = timedRoute(handleGet);

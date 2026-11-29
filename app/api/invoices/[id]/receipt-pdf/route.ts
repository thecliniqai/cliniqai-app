import { NextResponse } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { isUuid } from "@/lib/utils/filter-values";
import { compileReceiptPayload, renderReceiptPdf } from "@/features/billing/pdf/generator";
import { invoiceFileStem } from "@/features/billing/schema";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";

/** V2-10 10-06 (L-4(b), T-10-06): every answer of this route, success or refusal, is `private, no-store`. */
const NO_STORE = { "Cache-Control": "private, no-store" };

async function handleGet(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: invoiceId } = await params;

    // 1-2. Authenticate, check the same permission as the in-app receipt view (getReceiptView)
    // and resolve the tenant membership server-side (session only, never caller input) — V2-01 F3
    const resolved = await resolveServiceContext("appointments:view");
    if (!resolved.ok) {
      if (resolved.reason === "unauthenticated") {
        return new NextResponse("Unauthorized", { status: 401, headers: NO_STORE });
      }
      if (resolved.reason === "forbidden") {
        return new NextResponse("Forbidden", { status: 403, headers: NO_STORE });
      }
      // 06-09d: Supabase Auth could not answer: 503, never 401 (no sign-out during an Auth incident).
      if (resolved.reason === "unavailable") {
        return new NextResponse(CONTEXT_FAILURE_MESSAGE, { status: 503, headers: NO_STORE });
      }
      return new NextResponse(CONTEXT_FAILURE_MESSAGE, { status: 500, headers: NO_STORE });
    }

    // The id (an invoice id or a visit id) goes into a PostgREST filter string, so it must be a UUID (V2-01 F1)
    if (!isUuid(invoiceId)) {
      return new NextResponse("Invoice not found or access denied", { status: 404, headers: NO_STORE });
    }
    const ctx = resolved.ctx;
    const { searchParams } = new URL(request.url);
    const isDownload = searchParams.get("download") === "true";

    // 3-9. The one receipt builder (V2-10 10-05): the invoice (by invoice id or visit id) under the session's tenant with its patient, lines, payments and
    // refunds, the clinic's row and print settings, the doctor's name from the doctor directory (never the signed-in user's token metadata: 09D A-12).
    const payload = await compileReceiptPayload(ctx.db, ctx.tenantId, invoiceId);
    if (!payload) {
      return new NextResponse("Invoice not found or access denied", { status: 404, headers: NO_STORE });
    }

    // 10. The PDF, rendered on demand (D-12; 10-06: no Storage copy is written by this route).
    const buffer = await renderReceiptPdf(ctx, payload);

    const filename = `Receipt-${invoiceFileStem(payload.invoice_number)}.pdf`;
    const disposition = isDownload
      ? `attachment; filename="${filename}"`
      : `inline; filename="${filename}"`;

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": disposition,
        ...NO_STORE,
      },
    });
  } catch (err: unknown) {
    // Fixed body; only the error name is logged (IR-L2).
    log.error({ event: "billing.receipt_pdf_route.failed", code: errorTag(err), requestId: await getRequestId() });
    return new NextResponse("Internal Server Error", { status: 500, headers: NO_STORE });
  }
}

/** V2-09e 09E-02 (R-20): the answer carries `Server-Timing` and the request writes its `request.timing` line. */
export const GET = timedRoute(handleGet);

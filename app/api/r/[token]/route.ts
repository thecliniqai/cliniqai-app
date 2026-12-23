import { NextRequest, NextResponse } from "next/server";
import { limitPublicTokenRequest } from "@/lib/rate-limit/public";
import { DOCUMENT_LINK_KINDS, isPlausibleToken, isSharedPdf, resolveShareToken } from "@/features/sharing/public-links";
import { readSharedPdfForPreview, renderSharedReceiptPdf, resolveSharedObject } from "@/features/sharing/system";
import { MAX_PREVIEW_PDF_BYTES, PREVIEW_BUSY, renderPdfFirstPagePng } from "@/lib/pdf/rasterize";
import { SHARED_RX_PENDING_MESSAGE, SHARED_RX_UNVERIFIED_MESSAGE } from "@/features/sharing/public-links";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";

// Public document link (P0-04, ADR-0005 D3). The token is resolved by `resolve_share_token`, bound to the token's
// tenant and to the kinds this route serves; every "no such link" answer is the same 404 (no oracle between a missing
// token, a token of another type and a resource outside the token's tenant). The response carries no ids.

const NOT_FOUND_MESSAGE =
  "This document link is invalid or does not exist. Please contact your clinic for a new link.";

function notFound() {
  return NextResponse.json({ error: NOT_FOUND_MESSAGE }, { status: 404 });
}

const PREVIEW_NO_STORE = "private, no-cache, no-store, must-revalidate";

function previewRefused(status: 404 | 409 | 503) {
  const headers: Record<string, string> = { "Cache-Control": PREVIEW_NO_STORE };
  if (status === 503) headers["Retry-After"] = "30";
  return new NextResponse(null, { status, headers });
}

/**
 * CLQ-43: `?preview=page1`, page 1 of the shared PDF as a PNG for the `/r/<token>` page (phones never drew the PDF in an iframe). Behind the same gate
 * as the download (the rate limit above, `resolve_share_token` for the document kinds, then the shared object's checks: the token's tenant prefix, the
 * clinic's access, a prescription's recorded hash). Every refusal is a bodiless 404 (the page already says which state the link is in), except "being
 * prepared" (503) and "failed its integrity check" (409), as the download answers. Never cached, never logged, no ids in the answer.
 */
async function previewResponse(token: string): Promise<Response> {
  // Its own catch: a failure here is a bare no-store refusal, never the route's JSON 500.
  try {
    if (!isPlausibleToken(token)) return previewRefused(404);
    const resolved = await resolveShareToken(token, DOCUMENT_LINK_KINDS);
    if (resolved.status !== "ok") return previewRefused(404);
    const doc = resolved.document;
    if (!isSharedPdf(doc)) return previewRefused(404);
    // An upload over the preview cap is refused before it is downloaded (the bucket allows larger files than the renderer reads).
    if (typeof doc.file_size_bytes === "number" && doc.file_size_bytes > MAX_PREVIEW_PDF_BYTES) return previewRefused(404);

    const shared = await readSharedPdfForPreview(token, DOCUMENT_LINK_KINDS);
    if (!shared) return previewRefused(404);
    if (shared.status !== "ok") return previewRefused(shared.status === "pending" ? 503 : 409);

    const png = await renderPdfFirstPagePng(shared.bytes);
    // This instance is already drawing its maximum of previews: try again shortly (the page then shows its notice and the Download button).
    if (png === PREVIEW_BUSY) return previewRefused(503);
    if (!png) return previewRefused(404);
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": 'inline; filename="preview.png"',
        "Cache-Control": PREVIEW_NO_STORE,
        // Only this app's own page shows it: another site cannot embed a patient's document image.
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  } catch (err: unknown) {
    log.error({ event: "sharing.document_preview.failed", code: errorTag(err), requestId: await getRequestId() });
    return previewRefused(404);
  }
}

async function handleGet(request: NextRequest, context: { params: Promise<{ token: string }> }) {
  // V2-12A 12A-02 (D-14): 30 hits a minute per client address across the public token routes and pages; 429 before the token is read.
  const limited = await limitPublicTokenRequest(request);
  if (limited) return limited;
  try {
    const { token } = await context.params;
    const { searchParams } = new URL(request.url);
    const download = searchParams.get("download") === "true";
    if (searchParams.get("preview") === "page1") return await previewResponse(token);

    if (!isPlausibleToken(token)) {
      return NextResponse.json({ error: "Invalid or missing token parameter." }, { status: 400 });
    }

    const resolved = await resolveShareToken(token, DOCUMENT_LINK_KINDS);

    if (resolved.status === "revoked") {
      return NextResponse.json(
        { error: "This document link has been revoked. Please contact your clinic for a new link." },
        { status: 410 }
      );
    }
    if (resolved.status === "expired") {
      return NextResponse.json(
        { error: "This document link has expired. Please contact your clinic for a new link." },
        { status: 410 }
      );
    }
    if (resolved.status !== "ok") {
      return notFound();
    }

    const doc = resolved.document;
    const shared = await resolveSharedObject(token, DOCUMENT_LINK_KINDS);
    const signed = shared?.status === "ok" ? shared : null;

    if (download) {
      // V2-09a 09A-06a (review S-5): a prescription is served only after its bytes match the recorded SHA-256. Not archived yet: a fixed "being
      // prepared" answer (never the previous version's object); a mismatch or an unreadable archive: refused (the mismatch is audited). The page view
      // below gets no signed URL in either case (its link is this route).
      if (shared?.status === "pending") {
        return NextResponse.json({ error: SHARED_RX_PENDING_MESSAGE }, { status: 503, headers: { "Retry-After": "30", "Cache-Control": "private, no-store" } });
      }
      if (shared?.status === "unverified") {
        return NextResponse.json({ error: SHARED_RX_UNVERIFIED_MESSAGE }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
      }
      if (signed) {
        return NextResponse.redirect(signed.signedUrl, { status: 302 });
      }
      // An invoice receipt is always rendered on demand for the token's tenant (CLQ-26: never the stored copy, nothing written to Storage).
      if (doc.resource_type === "invoice") {
        const buffer = await renderSharedReceiptPdf(token);
        if (buffer) {
          return new Response(new Uint8Array(buffer), {
            status: 200,
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `inline; filename="${doc.original_filename.replace(/["\\\r\n]/g, "_")}"`,
              "Cache-Control": "private, no-cache, no-store, must-revalidate",
            },
          });
        }
      }
      return notFound();
    }

    return NextResponse.json(
      {
        success: true,
        resource_type: doc.resource_type,
        document: {
          title: doc.title,
          document_type: doc.document_type,
          original_filename: doc.original_filename,
          mime_type: doc.mime_type,
          report_date: doc.report_date,
        },
        clinic: {
          name: doc.clinic?.name ?? "Clinic",
          phone: doc.clinic?.phone ?? null,
          address: doc.clinic?.address ?? null,
          logo_url: doc.clinic?.logo_url ?? null,
        },
        patient_name: doc.patient_name,
        signed_url: signed?.signedUrl ?? `/api/r/${token}?download=true`,
        expires_at: doc.expires_at,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err: unknown) {
    log.error({ event: "sharing.document_token_route.failed", code: errorTag(err), requestId: await getRequestId() });
    return NextResponse.json(
      { error: "An unexpected error occurred while loading this document." },
      { status: 500 }
    );
  }
}

/** V2-09e 09E-02 (R-20): the answer carries `Server-Timing` and the request writes its `request.timing` line. */
export const GET = timedRoute(handleGet);

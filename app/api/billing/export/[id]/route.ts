import { NextRequest, NextResponse } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import { signExportPart } from "@/features/subscriptions/system";
import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";

interface RouteContext {
  params: Promise<{ id: string }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PART_RE = /^(data|data-\d{2,3}|files-\d{2,3})\.zip$/;
const NO_STORE = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };

/**
 * GET /api/billing/export/[id]?part=data.zip (V2-13c 13C-03; SUB §6.5, D-7; T-13C-03): the owner's download of one part of a
 * whole-clinic export. Session → `clinic:manage` in the session's clinic (`billing` access: a locked or archived clinic's owner
 * too; the RPC then requires the OWNER) →
 * recent authentication at the most-sensitive level (password, plus a TOTP code if enrolled; the same gate as the DPDP export) →
 * `tenant_export_download` (owner of THAT clinic, ready, unexpired, a listed part; writes `tenant.export_downloaded`) → a
 * 15-minute signed URL minted with the service role (no client policy exists on the bucket) and a 302 to it.
 * The URL is never stored, logged or put in a body; `Referrer-Policy: no-referrer`. Anyone else gets 404 with a fixed body.
 */
async function handleGet(req: NextRequest, { params }: RouteContext) {
  const resolved = await resolveServiceContext("clinic:manage", "billing", { sensitive: "dpdp.export" });
  if (!resolved.ok) {
    if (resolved.reason === "unauthenticated") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
    if (resolved.reason === "unavailable") return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: NO_STORE });
    if (resolved.reason === "forbidden") return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE });
    return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 500, headers: NO_STORE });
  }
  const recent = await requireRecentAuth("dpdp.export", "most-sensitive");
  if (!recent.ok) {
    if (recent.reason === "UNAUTHENTICATED") return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
    if (recent.reason === "UNAVAILABLE") return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: NO_STORE });
    return NextResponse.json({ error: recent.error, reason: recent.reason }, { status: 403, headers: NO_STORE });
  }

  const { id } = await params;
  const part = req.nextUrl.searchParams.get("part") ?? "data.zip";
  if (!UUID_RE.test(id) || !PART_RE.test(part)) return NextResponse.json({ error: "Not found." }, { status: 404, headers: NO_STORE });

  const db = await createClient();
  const { data, error } = await db.rpc("tenant_export_download", { p_export: id, p_part: part });
  if (error || typeof data !== "string") {
    if (error && error.code !== "P0002" && error.code !== "P0001") {
      log.warn({ event: "billing.export_download.failed", code: errorTag(error), requestId: await getRequestId() });
    }
    return NextResponse.json({ error: "Not found." }, { status: 404, headers: NO_STORE });
  }
  const url = await signExportPart(data);
  if (!url) return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: NO_STORE });
  return new NextResponse(null, { status: 302, headers: { ...NO_STORE, Location: url } });
}

export const GET = timedRoute(handleGet);

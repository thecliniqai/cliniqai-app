import { NextResponse, type NextRequest } from "next/server";
import { CONTEXT_FAILURE_MESSAGE, resolveServiceContext } from "@/lib/auth/context";
import { listMissedReminders } from "@/features/schedule/missed-reminders";
import { clinicChangedResponse } from "@/lib/live/clinic-guard";
import { timedRoute } from "@/lib/observability/server-timing";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * GET /api/schedule/missed-reminders : how many of the clinic's coming appointments have a missed reminder (CLQ-34: the count in the phone Schedule's ⋯
 * menu, read when the menu opens, so the Schedule page itself makes no extra read). A count only: no patient, no appointment.
 * - Session → `resolveServiceContext("appointments:view")` (the permission of `listMissedReminders` and of /schedule/missed-reminders); the clinic comes
 *   from the session, never from the query string; the read is on the user's own JWT client (RLS applies). No service-role client.
 * - 401 unauthenticated, 403 without the permission or a membership, 403 `SUBSCRIPTION_LOCKED` for a locked or onboarding clinic, 503 when Auth could not
 *   answer, 409 `CLINIC_CHANGED` when `x-clinicos-tenant` names another clinic than the session's, 500 when the read failed. Error bodies are fixed strings.
 * - 200 `{ count }`, `Cache-Control: private, no-store`.
 */
async function handleGet(request: NextRequest) {
  const resolved = await resolveServiceContext("appointments:view");
  if (!resolved.ok) {
    if (resolved.reason === "unauthenticated") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
    }
    if (resolved.reason === "locked") {
      return NextResponse.json({ error: resolved.error, code: "SUBSCRIPTION_LOCKED" }, { status: 403, headers: NO_STORE });
    }
    if (resolved.reason === "unavailable") {
      return NextResponse.json({ error: CONTEXT_FAILURE_MESSAGE }, { status: 503, headers: NO_STORE });
    }
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE });
  }
  const ctx = resolved.ctx;
  const changed = clinicChangedResponse(request, ctx.tenantId, NO_STORE);
  if (changed) return changed;
  const result = await listMissedReminders(ctx);
  if (!result.ok) return NextResponse.json({ error: "The missed reminders could not be loaded." }, { status: 500, headers: NO_STORE });
  return NextResponse.json({ count: result.items.length }, { status: 200, headers: NO_STORE });
}

export const GET = timedRoute(handleGet);

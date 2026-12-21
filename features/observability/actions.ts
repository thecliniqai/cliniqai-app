"use server";

/**
 * Client render error capture (V2-06 06-04a, ruling R-3; V2-03 R-29 carry-over; threats T-06-09, T-06-10).
 *
 * `reportClientRenderError` is called by the signed-in route error boundaries (`components/shell/route-error.tsx`) for
 * an uncaught render error without a digest. Membership-only (`resolveServiceContext()` with no permission): every
 * member's screens can fail, and the report carries no tenant data. The caller sends two strings, the error's class
 * name and the route pattern; the stored row is built by `lib/observability/client-render-event.ts` (no message, no
 * frames, no query, no concrete path; since 06-09a M-ERRCAP only listed class names and the dashboard's own route
 * patterns are kept, so nothing typed by the caller is logged or stored). Answers `{ ok }` only, never a message or
 * anything stored. A key repeated within a minute on this instance is dropped without a log line (C L-1); the first
 * report refused by the per-instance daily key cap writes one `observability.sink.client_cap_reached` line (C L-2).
 * V2-14 000203: at most 10 reports a minute per user (`client_error.user`), the rest dropped silently (`{ ok: true }`).
 */
import { z } from "zod";
import { resolveServiceContext } from "@/lib/auth/context";
import type { AppEnv } from "@/lib/env";
import { deploymentInfo, serverEnv } from "@/lib/env-server";
import { log } from "@/lib/log";
import {
  admitClientReport,
  buildClientRenderEvent,
  CLIENT_KEYS_PER_DAY,
  MAX_CLIENT_NAME,
  MAX_CLIENT_ROUTE,
} from "@/lib/observability/client-render-event";
import { admitToSink, sendErrorEvent } from "@/lib/observability/sink";
import { markAction } from "@/lib/observability/db-timing";
import { enforce } from "@/lib/rate-limit/limit";

// Unknown keys (a `message`, `tenant_id`, …) are stripped: only the two fields below reach the event builder.
const reportSchema = z.object({
  name: z.string().max(MAX_CLIENT_NAME),
  route: z.string().max(MAX_CLIENT_ROUTE),
});

export async function reportClientRenderError(report: { name: string; route: string }): Promise<{ ok: boolean }> {
  await markAction("observability.report_client_render_error");
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return { ok: false };
  // V2-14 000203 (06-04a): 10 reports a minute per user (`client_error.user`); over it the report is dropped silently (the
  // boundary has nothing to show, and a render-error loop or a scripted caller must not fill the sink).
  const limit = await enforce(resolved.ctx.db, "client_error.user");
  if (!limit.ok) return { ok: true };
  const parsed = reportSchema.safeParse(report);
  if (!parsed.success) return { ok: false };

  let environment: AppEnv = "development";
  try {
    environment = serverEnv().APP_ENV;
  } catch {
    // An environment the schema refuses never booted in a deployment; keep the event, tier unknown → development.
  }
  const event = buildClientRenderEvent(parsed.data, { environment, release: deploymentInfo().release });
  const admission = admitClientReport(event);
  if (admission === "cap-reached") {
    log.warn({ event: "observability.sink.client_cap_reached", module: "observability.client", count: CLIENT_KEYS_PER_DAY });
  }
  if (admission !== "new" && admission !== "repeat") return { ok: true };
  log.warn({ event: "client.render_error", route: event.route_path ?? undefined, code: event.error_name });
  if (admitToSink(event)) await sendErrorEvent(event);
  return { ok: true };
}

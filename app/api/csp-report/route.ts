/**
 * POST /api/csp-report (V2-14 F-1, P1-18, plan D-4): the endpoint the page policy names in `report-uri` and, through the
 * `Reporting-Endpoints` header, in `report-to` (lib/security/headers.ts). Anonymous by design (a browser posts reports
 * without asking the app), so:
 * - only the report content types (415 otherwise) and at most 16 kB (413, declared or read), before any other work;
 * - counted per client address against the shared Postgres limiter (`public.token_ip`, 30 a minute, fail closed) in its
 *   own key space (`csp-report:<address>`, HMAC'd), so reports never spend a token page's budget; 429 with the fixed body;
 * - JSON in one of the two report formats (400 otherwise); each violation (at most 10) becomes a closed-vocabulary
 *   error-sink event (`lib/security/csp-report.ts`): directive, route PATTERN, blocked class. No URL, path, query,
 *   referrer, sample or policy text is stored or logged, and nothing of the input is echoed;
 * - written to `ops.error_events` through `public.ops_ingest_error` (`lib/observability/sink.ts`, no service role), per
 *   instance at most 50 distinct events a day;
 * - 204, no body, `Cache-Control: private, no-store`; error bodies are fixed strings. No session is read: the proxy lists
 *   this path as sessionless.
 */
import { NextResponse, type NextRequest } from "next/server";
import type { AppEnv } from "@/lib/env";
import { deploymentInfo, serverEnv } from "@/lib/env-server";
import { clientIp, enforce, rateLimitedResponse } from "@/lib/rate-limit/limit";
import { admitToSink, sendErrorEvent } from "@/lib/observability/sink";
import { createPublicClient } from "@/lib/supabase/server";
import { cspKnownOrigins } from "@/lib/security/headers";
import {
  admitCspEvent,
  buildCspViolationEvent,
  CSP_REPORT_MAX_BYTES,
  cspReportRateKey,
  reportContentType,
  violationsOf,
} from "@/lib/security/csp-report";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

function refused(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

/** The body as text, or null once it passes `max` bytes (the stream is cancelled, never buffered past the bound). */
async function readBounded(request: NextRequest, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(request: NextRequest): Promise<Response> {
  if (!reportContentType(request.headers.get("content-type"))) return refused(415, "Unsupported report");
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > CSP_REPORT_MAX_BYTES)) {
    return refused(413, "Too large");
  }

  const decision = await enforce(createPublicClient(), "public.token_ip", cspReportRateKey(clientIp(request.headers)));
  if (!decision.ok) return rateLimitedResponse(decision.retryAfterSeconds);

  const text = await readBounded(request, CSP_REPORT_MAX_BYTES);
  if (text === null) return refused(413, "Too large");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refused(400, "Invalid report");
  }
  const violations = violationsOf(json);
  if (violations === null) return refused(400, "Invalid report");

  let environment: AppEnv = "development";
  let supabaseUrl = "";
  try {
    const env = serverEnv();
    environment = env.APP_ENV;
    supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  } catch {
    // An environment the schema refuses never booted in a deployment: keep the event under the default tier.
  }
  const meta = { environment, release: deploymentInfo().release, knownOrigins: cspKnownOrigins(supabaseUrl) };
  for (const violation of violations) {
    const event = buildCspViolationEvent(violation, meta);
    if (admitCspEvent(event) && admitToSink(event)) await sendErrorEvent(event);
  }
  return new NextResponse(null, { status: 204, headers: NO_STORE });
}

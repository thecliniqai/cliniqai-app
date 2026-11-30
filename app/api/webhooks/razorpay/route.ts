import { NextResponse, type NextRequest } from "next/server";
import { serverEnv } from "@/lib/env-server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { timedRoute } from "@/lib/observability/server-timing";
import { getSystemDb } from "@/lib/supabase/system";
import { minimiseWebhookEvent, verifyRazorpaySignature, WEBHOOK_EVENT_ID_PATTERN, WEBHOOK_MAX_BYTES } from "@/lib/billing/webhook";

/**
 * Razorpay webhook ingress (V2-13b 13B-01; SUB §10.1; threats T-13B-01 forgery/replay, T-13B-11 PII).
 *
 * No session (Razorpay calls server to server); the HMAC-SHA256 of the raw body with RAZORPAY_WEBHOOK_SECRET is the
 * authentication. In order, each refusal before any data access and with a fixed body, never logging the body:
 *   - secret unset → 503 (fail closed; Razorpay retries, reconcile catches up);
 *   - a body over 256 kB (declared or read) → 413;
 *   - no / malformed `x-razorpay-event-id` → 400;
 *   - no / wrong `x-razorpay-signature` (compared in constant time on equal-length buffers) → 400;
 *   - a body that is not a Razorpay event → 400.
 * Then the event is recorded once (`billing_webhook_record_system`: insert on conflict do nothing) and, for a subscription /
 * payment / invoice event naming a subscription, ONE `billing.sync_subscription` job is enqueued in the same transaction; a replay
 * of the event id (Razorpay retries) records and enqueues nothing. Unknown event types are recorded and ignored. 200 either way.
 * Nothing is applied from the body: the job fetches the provider (event as a trigger, API as truth). A database fault answers 500
 * so Razorpay retries.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const ROUTE = "/api/webhooks/razorpay" as const;

function answer(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** The raw body, at most `limit` bytes; `null` when longer (the rest is never read). */
async function readBounded(request: NextRequest, limit: number): Promise<Buffer | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function webhookSecret(): string | undefined {
  try {
    return serverEnv().RAZORPAY_WEBHOOK_SECRET;
  } catch {
    return undefined;
  }
}

async function refused(reason: "secret_unset" | "oversize" | "event_id" | "signature" | "body", status: number) {
  log.warn({ event: "billing.webhook.refused", route: ROUTE, reason, status, requestId: await getRequestId() });
  const error = { secret_unset: "unavailable", oversize: "payload_too_large", event_id: "bad_request", signature: "invalid_signature", body: "bad_request" }[reason];
  return answer(status, { error });
}

async function handlePost(request: NextRequest): Promise<NextResponse> {
  const secret = webhookSecret();
  if (!secret) return refused("secret_unset", 503);

  const raw = await readBounded(request, WEBHOOK_MAX_BYTES);
  if (raw === null) return refused("oversize", 413);

  const eventId = request.headers.get("x-razorpay-event-id");
  if (!eventId || !WEBHOOK_EVENT_ID_PATTERN.test(eventId)) return refused("event_id", 400);

  if (!verifyRazorpaySignature(raw, request.headers.get("x-razorpay-signature"), secret)) return refused("signature", 400);

  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return refused("body", 400);
  }
  const event = minimiseWebhookEvent(body);
  if (!event) return refused("body", 400);

  const db = getSystemDb("webhook.razorpay_inbound");
  const { data, error } = await db.rpc("billing_webhook_record_system", {
    p_event_id: eventId,
    p_event_type: event.eventType,
    p_subscription_id: event.subscriptionId ?? (null as never),
    p_payload: event.payload as never,
  });
  if (error) {
    log.error({ event: "billing.webhook.record_failed", route: ROUTE, code: errorTag(error), requestId: await getRequestId() });
    return answer(500, { error: "unavailable" });
  }
  const status = (data as { status?: unknown } | null)?.status === "duplicate" ? "duplicate" : "new";
  log.info({ event: "billing.webhook.recorded", route: ROUTE, reason: status, requestId: await getRequestId() });
  return answer(200, { ok: true });
}

export const POST = timedRoute(handlePost);

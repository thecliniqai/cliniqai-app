import "server-only";

import crypto from "crypto";
import { assertPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { recordAudit } from "@/lib/audit/audit";
import { validateWebhookEndpoint } from "@/lib/webhooks/ssrf";
import { enqueueWebhookEvent, EnqueueError } from "@/lib/jobs/enqueue";

import { WEBHOOK_LIST_COLUMNS } from "./constants";
import type {
  WebhookSubscriptionItem,
  WebhookDeliveryLogItem,
  AllowedWebhookEvent,
} from "./constants";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { unaffectedRowsError } from "@/lib/db/errors";
import { clientErrorMessage } from "@/lib/errors/client-message";

export type {
  WebhookSubscriptionItem,
  WebhookDeliveryLogItem,
  AllowedWebhookEvent,
};

// Webhook subscription use-cases (clinic:manage, as before). Tenant and creator come only from `ctx` (ADR-0005 D1).

/**
 * Test pings per tenant per {@link TEST_PING_WINDOW_MS} (03-13d; review E-8). Enforced inside
 * `public.enqueue_webhook_event` (migration 000036, counted from the tenant's ping rows across instances); these
 * constants document the SQL values.
 */
export const TEST_PING_LIMIT = 5;
export const TEST_PING_WINDOW_MS = 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toItem(r: any): WebhookSubscriptionItem {
  return {
    id: r.id,
    endpointUrl: r.endpoint_url,
    eventTypes: r.event_types || [],
    secretLast4: r.secret_last4 ?? "",
    previousSecretValidUntil:
      r.previous_secret_expires_at && Date.parse(r.previous_secret_expires_at) > Date.now() ? r.previous_secret_expires_at : null,
    isActive: r.is_active,
    createdAt: r.created_at,
  };
}

/**
 * Lists all active and inactive webhook subscriptions for the clinic tenant.
 * Enforces clinic:manage permission.
 */
export async function listWebhookSubscriptions(ctx: ServiceContext): Promise<{
  success: boolean;
  subscriptions: WebhookSubscriptionItem[];
  error?: string;
}> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    const session = ctx;
    const supabase = ctx.db;

    const { data: rows, error: fetchErr } = await (
      supabase.from("webhook_subscriptions") as any
    )
      .select(WEBHOOK_LIST_COLUMNS)
      .eq("tenant_id", session.tenantId)
      .order("created_at", { ascending: false });

    if (fetchErr) {
      log.error({ event: "webhooks.subscriptions_list_query.failed", code: errorTag(fetchErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return {
        success: false,
        subscriptions: [],
        error: "Failed to load webhook subscriptions.",
      };
    }

    const items: WebhookSubscriptionItem[] = (rows || []).map(toItem);

    return { success: true, subscriptions: items };
  } catch (err: unknown) {
    log.error({ event: "webhooks.subscriptions_list.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      subscriptions: [],
      error: clientErrorMessage(err, "Access denied."),
    };
  }
}

/**
 * Registers a new HTTPS webhook subscription.
 * Performs SSRF validation and generates a cryptographic signing secret (whsec_...).
 */
export async function createWebhookSubscription(
  ctx: ServiceContext,
  data: {
    endpointUrl: string;
    eventTypes: string[];
  }
): Promise<{
  success: boolean;
  subscription?: WebhookSubscriptionItem;
  /** Shown once (D-16): never listed again. */
  signingSecret?: string;
  error?: string;
}> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    const session = ctx;
    const supabase = ctx.db;

    const cleanUrl = (data.endpointUrl || "").trim();
    if (!cleanUrl) {
      return { success: false, error: "Endpoint URL is required." };
    }

    // SSRF Validation (must be HTTPS and not resolve to private/loopback/cloud metadata)
    const ssrfCheck = await validateWebhookEndpoint(cleanUrl);
    if (!ssrfCheck.valid) {
      return {
        success: false,
        error: ssrfCheck.error || "Invalid endpoint URL.",
      };
    }

    if (!Array.isArray(data.eventTypes) || data.eventTypes.length === 0) {
      return {
        success: false,
        error: "Please select at least one webhook event to subscribe.",
      };
    }

    // Generate signing secret
    const secret = "whsec_" + crypto.randomBytes(24).toString("hex");

    const { data: created, error: insertErr } = await (
      supabase.from("webhook_subscriptions") as any
    )
      .insert({
        tenant_id: session.tenantId,
        endpoint_url: cleanUrl,
        event_types: data.eventTypes,
        signing_secret: secret,
        is_active: true,
        created_by: session.userId,
      })
      .select(WEBHOOK_LIST_COLUMNS)
      .single();

    if (insertErr || !created) {
      log.error({ event: "webhooks.subscription_insert.failed", code: errorTag(insertErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to save webhook subscription." };
    }

    // Audit trail (D-08, AGENTS.md §10)
    try {
      await recordAudit(ctx, {
        action: "webhook.create",
        entityType: "webhook",
        entityId: created.id,
        metadata: {
          // Origin only (03-13d; review E-7): a receiver's path or query often carries its own token.
          reason: `Webhook subscription registered for ${new URL(cleanUrl).origin}`,
        },
      });
    } catch (auditErr) {
      log.warn({ event: "webhooks.subscription_create_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
    }

    return { success: true, subscription: toItem(created), signingSecret: secret };
  } catch (err: unknown) {
    log.error({ event: "webhooks.subscription_create.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error:
        clientErrorMessage(err, "Unable to register webhook endpoint."),
    };
  }
}

/**
 * Rotates the signing secret of one of the clinic's webhooks (D-16): `public.webhook_secret_rotate` (clinic:manage, the
 * active clinic; audited) returns the new secret once; the old one stays valid for 24 h and deliveries carry both
 * signatures meanwhile.
 */
export async function rotateWebhookSecret(
  ctx: ServiceContext,
  subscriptionId: string
): Promise<{ success: boolean; signingSecret?: string; previousValidUntil?: string; error?: string }> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    if (!subscriptionId || typeof subscriptionId !== "string") {
      return { success: false, error: "Webhook subscription not found." };
    }
    const { data, error } = await ctx.db.rpc("webhook_secret_rotate", { p_tenant_id: ctx.tenantId, p_subscription_id: subscriptionId });
    if (error) {
      const notFound = error.message === "NOT_FOUND";
      log.warn({ event: "webhooks.secret_rotate.refused", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: notFound ? "Webhook subscription not found." : "Failed to rotate the signing secret." };
    }
    const result = data as { secret?: string; previous_valid_until?: string } | null;
    if (!result?.secret) return { success: false, error: "Failed to rotate the signing secret." };
    return { success: true, signingSecret: result.secret, previousValidUntil: result.previous_valid_until };
  } catch (err: unknown) {
    log.error({ event: "webhooks.secret_rotate.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { success: false, error: clientErrorMessage(err, "Unable to rotate the signing secret.") };
  }
}

/**
 * Deletes a webhook subscription and records audit trail.
 */
export async function deleteWebhookSubscription(
  ctx: ServiceContext,
  subscriptionId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    const session = ctx;
    const supabase = ctx.db;

    const { data: deleted, error: deleteErr } = await (
      supabase.from("webhook_subscriptions") as any
    )
      .delete()
      .eq("id", subscriptionId)
      .eq("tenant_id", session.tenantId)
      .select("id");

    if (deleteErr) {
      log.error({ event: "webhooks.subscription_delete_query.failed", code: errorTag(deleteErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return {
        success: false,
        error: "Failed to delete webhook subscription.",
      };
    }
    // 0 rows (V2-05 05-04): an unknown id, or one RLS filters out; no success and no audit row for a no-op delete.
    if (unaffectedRowsError(deleted)) {
      log.warn({ event: "webhooks.subscription_delete.refused", reason: "row_not_affected", requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Webhook subscription not found." };
    }

    try {
      await recordAudit(ctx, {
        action: "webhook.delete",
        entityType: "webhook",
        entityId: subscriptionId,
        metadata: {
          reason: "Webhook endpoint deleted by clinic administrator",
        },
      });
    } catch (auditErr) {
      log.warn({ event: "webhooks.subscription_delete_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
    }

    return { success: true };
  } catch (err: unknown) {
    log.error({ event: "webhooks.subscription_delete.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error:
        clientErrorMessage(err, "Unable to delete webhook endpoint."),
    };
  }
}

/**
 * Queues a synthetic test ping to one of the clinic's webhook endpoints (V2-04 04-03b, R-26). Nothing is sent from the
 * request: the ping becomes a delivery row with a `webhook.deliver` job, and its result appears in the delivery logs.
 * Owner/admin only, 5 per clinic per minute (both enforced by the RPC); the subscription must belong to `ctx.tenantId`.
 */
export async function testPingWebhook(
  ctx: ServiceContext,
  subscriptionId: string
): Promise<{
  success: boolean;
  queued?: boolean;
  error?: string;
}> {
  try {
    assertPerm(ctx.role, "clinic:manage");

    const enqueued = await enqueueWebhookEvent(ctx, "ping", subscriptionId);
    // 0 rows: the subscription is inactive.
    if (enqueued.queued === 0) {
      return { success: false, error: "Failed to queue test ping event." };
    }
    return { success: true, queued: true };
  } catch (err: unknown) {
    if (err instanceof EnqueueError) {
      if (err.appError.code === "RATE_LIMITED") {
        log.warn({ event: "webhooks.test_ping.rate_limited", requestId: await getRequestId(), tenantId: ctx.tenantId });
      } else if (err.appError.code !== "NOT_FOUND") {
        log.warn({ event: "webhooks.test_ping.refused", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
      }
      return {
        success: false,
        error: err.appError.code === "NOT_FOUND" ? "Webhook subscription not found." : err.appError.message,
      };
    }
    log.error({ event: "webhooks.test_ping.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error: clientErrorMessage(err, "Test ping failed."),
    };
  }
}

/**
 * Retrieves the latest 50 delivery queue logs for a specific webhook subscription.
 */
export async function listDeliveryLogs(
  ctx: ServiceContext,
  subscriptionId: string
): Promise<{
  success: boolean;
  logs: WebhookDeliveryLogItem[];
  error?: string;
}> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    const session = ctx;
    const supabase = ctx.db;

    const { data: logs, error: fetchErr } = await (
      supabase.from("webhook_delivery_queue") as any
    )
      .select("*")
      .eq("subscription_id", subscriptionId)
      .eq("tenant_id", session.tenantId)
      .order("created_at", { ascending: false })
      .limit(50);

    if (fetchErr) {
      log.error({ event: "webhooks.delivery_logs_query.failed", code: errorTag(fetchErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return {
        success: false,
        logs: [],
        error: "Failed to load delivery logs.",
      };
    }

    const items: WebhookDeliveryLogItem[] = (logs || []).map((l: any) => ({
      id: l.id,
      subscriptionId: l.subscription_id,
      eventType: l.event_type,
      payload: l.payload,
      status: l.status,
      retryCount: l.retry_count || 0,
      maxRetries: l.max_retries || 5,
      responseStatus: l.response_status,
      durationMs: l.duration_ms,
      deliveredAt: l.delivered_at,
      createdAt: l.created_at,
    }));

    return { success: true, logs: items };
  } catch (err: unknown) {
    log.error({ event: "webhooks.delivery_logs.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      logs: [],
      error: clientErrorMessage(err, "Access denied."),
    };
  }
}

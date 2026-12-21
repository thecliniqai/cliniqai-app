"use server";

import { revalidatePath } from "next/cache";
import { resolveServiceContext } from "@/lib/auth/context";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import * as webhooksService from "./service";
import { markAction } from "@/lib/observability/db-timing";

export type { WebhookSubscriptionItem, WebhookDeliveryLogItem, AllowedWebhookEvent } from "./service";

// Each action authenticates and checks clinic:manage before it reads any input and derives the tenant and actor from
// the session (ADR-0005 D1), then delegates to the server-only service. Failure shapes are unchanged.

type Result<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;

function revalidate() {
  try {
    revalidatePath("/settings/integrations");
  } catch {
    // Outside a Next.js request (tests) revalidation is a no-op
  }
}

export async function listWebhookSubscriptions(): Promise<Result<typeof webhooksService.listWebhookSubscriptions>> {
  await markAction("webhooks.list_webhook_subscriptions");
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) return { success: false, subscriptions: [], error: resolved.error };
  return webhooksService.listWebhookSubscriptions(resolved.ctx);
}

export async function createWebhookSubscription(data: {
  endpointUrl: string;
  eventTypes: string[];
}): Promise<Result<typeof webhooksService.createWebhookSubscription>> {
  await markAction("webhooks.create_webhook_subscription");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "webhooks.create" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  // D-11 (V2-11 11-04): recent authentication.
  const recent = await requireRecentAuth("webhooks.create", "sensitive");
  if (!recent.ok) return { success: false, error: recent.error };
  const result = await webhooksService.createWebhookSubscription(resolved.ctx, data);
  if (result.success) revalidate();
  return result;
}

export async function deleteWebhookSubscription(
  subscriptionId: string
): Promise<Result<typeof webhooksService.deleteWebhookSubscription>> {
  await markAction("webhooks.delete_webhook_subscription");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "webhooks.delete" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  // D-11 (V2-11 11-04): recent authentication.
  const recent = await requireRecentAuth("webhooks.delete", "sensitive");
  if (!recent.ok) return { success: false, error: recent.error };
  const result = await webhooksService.deleteWebhookSubscription(resolved.ctx, subscriptionId);
  if (result.success) revalidate();
  return result;
}

export async function rotateWebhookSecret(
  subscriptionId: string
): Promise<Result<typeof webhooksService.rotateWebhookSecret>> {
  await markAction("webhooks.rotate_webhook_secret");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "webhooks.rotate_secret" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  const recent = await requireRecentAuth("webhooks.rotate_secret", "sensitive");
  if (!recent.ok) return { success: false, error: recent.error };
  const result = await webhooksService.rotateWebhookSecret(resolved.ctx, subscriptionId);
  if (result.success) revalidate();
  return result;
}

export async function testPingWebhook(subscriptionId: string): Promise<Result<typeof webhooksService.testPingWebhook>> {
  await markAction("webhooks.test_ping_webhook");
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return webhooksService.testPingWebhook(resolved.ctx, subscriptionId);
}

export async function listDeliveryLogs(subscriptionId: string): Promise<Result<typeof webhooksService.listDeliveryLogs>> {
  await markAction("webhooks.list_delivery_logs");
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) return { success: false, logs: [], error: resolved.error };
  return webhooksService.listDeliveryLogs(resolved.ctx, subscriptionId);
}

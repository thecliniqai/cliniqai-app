import "server-only";

import { getSystemDb } from "@/lib/supabase/system";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import { errorTag, log, logWord } from "@/lib/log";

/**
 * The owner billing actions' service-role entries (V2-13b 13B-02; D-4, ADR-0005 `features/*\/system.ts` allow-list). Callers are
 * the server actions in ./commands.ts and the status route, AFTER they authenticated the session and resolved the clinic from it;
 * the tenant passed here is always that session clinic, never caller input.
 *
 * Provider truth only (SUB §10.1): `syncCheckout` fetches the subscription (and its latest payment) from the provider and hands the
 * snapshot to `billing_sync_apply_system`, which resolves the clinic from the STORED provider_subscription_id. No client-supplied
 * state is applied anywhere.
 */

const db = () => getSystemDb("billing.owner_checkout");

export interface CheckoutPrice {
  id: string;
  providerPlanId: string | null;
  chargePaise: number;
}

/** The purchasable Standard price (the one `my_billing_overview` shows), with its provider plan id. */
export async function checkoutPrice(priceId: string): Promise<CheckoutPrice | null> {
  const { data, error } = await db()
    .from("plan_prices")
    .select("id, provider_plan_id, charge_amount_paise")
    .eq("id", priceId)
    .maybeSingle<{ id: string; provider_plan_id: string | null; charge_amount_paise: number | null }>();
  if (error || !data) return null;
  return { id: data.id, providerPlanId: data.provider_plan_id, chargePaise: Number(data.charge_amount_paise ?? 0) };
}

/** The provider subscription stored on the clinic (or null). */
export async function storedSubscriptionId(tenantId: string): Promise<string | null> {
  const { data, error } = await db()
    .from("tenant_subscriptions")
    .select("provider_subscription_id")
    .eq("tenant_id", tenantId)
    .maybeSingle<{ provider_subscription_id: string | null }>();
  if (error || !data) return null;
  return data.provider_subscription_id;
}

export type BeginCheckoutOutcome = { ok: true } | { ok: false; reason: "in_progress" | "not_incomplete" | "price" | "failed" };

export async function beginCheckout(
  tenantId: string,
  providerSubscriptionId: string,
  priceId: string,
  allowUnlinkedPrice: boolean,
): Promise<BeginCheckoutOutcome> {
  const { error } = await db().rpc("billing_begin_checkout_system", {
    p_tenant: tenantId,
    p_provider_subscription_id: providerSubscriptionId,
    p_plan_price_id: priceId,
    p_allow_unlinked_price: allowUnlinkedPrice,
    p_now: billingNow().toISOString(),
  });
  if (!error) return { ok: true };
  const message = error.message ?? "";
  if (message.includes("CHECKOUT_IN_PROGRESS")) return { ok: false, reason: "in_progress" };
  if (message.includes("NOT_INCOMPLETE")) return { ok: false, reason: "not_incomplete" };
  if (message.includes("PRICE_NOT_PURCHASABLE")) return { ok: false, reason: "price" };
  log.warn({ event: "billing.checkout.begin_failed", code: errorTag(error) });
  return { ok: false, reason: "failed" };
}

export type SyncOutcome = "applied" | "noop" | "stale" | "unknown_subscription" | "refused" | "failed";

/** Fetch the clinic's stored provider subscription and apply it (T1 on an authenticated mandate). */
export async function syncCheckout(tenantId: string): Promise<SyncOutcome> {
  const subscriptionId = await storedSubscriptionId(tenantId);
  if (!subscriptionId) return "unknown_subscription";
  try {
    const now = billingNow();
    const snapshot = await fetchProviderSnapshot(getBillingProvider(), subscriptionId, now);
    const { data, error } = await db().rpc("billing_sync_apply_system", {
      p_snapshot: snapshot as never,
      p_event_id: null as never,
      p_now: now.toISOString(),
    });
    if (error) {
      log.warn({ event: "billing.checkout.sync_failed", code: errorTag(error) });
      return "failed";
    }
    const outcome = (data as { outcome?: string } | null)?.outcome;
    log.info({ event: "billing.checkout.synced", reason: logWord(outcome ?? "none") });
    return (["applied", "noop", "stale", "unknown_subscription", "refused"] as const).find((o) => o === outcome) ?? "failed";
  } catch (error) {
    log.warn({ event: "billing.checkout.sync_failed", code: errorTag(error) });
    return "failed";
  }
}

export type OwnerCommandResult = { ok: true; data: Record<string, unknown> } | { ok: false; reason: string };

/**
 * 13B-05: the owner commands (cancel, begin/complete a replacement subscription) for the session's clinic (`tenantId` comes from the
 * caller's resolved session context, never from input). Refusals come back by their fixed P0001 reason.
 */
export async function ownerCommand(
  action: "cancel" | "begin_replacement" | "complete_replacement" | "pending",
  tenantId: string,
  actorId: string,
  args: Record<string, unknown> = {},
): Promise<OwnerCommandResult> {
  const { data, error } = await db().rpc("billing_owner_command_system", {
    p_action: action,
    p_tenant: tenantId,
    p_actor: actorId,
    p_args: args as never,
    p_now: billingNow().toISOString(),
  });
  if (error) {
    const reason = /([A-Z][A-Z_]{3,40})/.exec(error.message ?? "")?.[1] ?? "FAILED";
    if (reason === "FAILED") log.warn({ event: "billing.owner_command_failed", code: errorTag(error) });
    return { ok: false, reason };
  }
  return { ok: true, data: (data ?? {}) as Record<string, unknown> };
}

/** Marks a queued provider cancel done (13B-08a; the cancel happened at the provider). */
export async function cancelQueueDone(subscriptionId: string): Promise<void> {
  const { error } = await db().rpc("billing_cancel_queue_system", { p_action: "done", p_sub: subscriptionId, p_now: billingNow().toISOString() });
  if (error) log.warn({ event: "billing.cancel_queue_done_failed", code: errorTag(error) });
}

/** The provider snapshot of a subscription id (the pending replacement), fetched now. */
export async function fetchSnapshot(subscriptionId: string) {
  return fetchProviderSnapshot(getBillingProvider(), subscriptionId, billingNow());
}

/**
 * V2-13c 13C-03 (SUB §6.5, D-7): a 15-minute signed URL for one export part. Called only by app/api/billing/export/[id] AFTER the
 * session, recent authentication and `tenant_export_download` (owner of the export's clinic, ready, unexpired, a listed part,
 * audited) answered the object path; the bucket has no client policy, so only the service role can sign. The URL is returned to
 * the route for its 302 and never stored or logged. Null when Storage could not sign.
 */
export const EXPORT_URL_SECONDS = 15 * 60;

export async function signExportPart(objectPath: string): Promise<string | null> {
  const { data, error } = await getSystemDb("billing.export_sign")
    .storage.from("tenant-exports")
    .createSignedUrl(objectPath, EXPORT_URL_SECONDS, { download: true });
  if (error || !data?.signedUrl) {
    log.warn({ event: "billing.export_sign.failed", code: errorTag(error) });
    return null;
  }
  return data.signedUrl;
}

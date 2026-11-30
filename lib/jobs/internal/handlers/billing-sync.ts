/**
 * Job kind `billing.sync_subscription` (V2-13b 13B-01; SUB §10.1 "event as a trigger, API as truth"; D-4, D-5).
 *
 * Enqueued tenant-less by `billing_internal.record_webhook_event` (one job per verified event naming a subscription; dedupe key
 * `billing.sync:<subscription>:<event>`), and later by reconcile and the owner billing actions. The handler FETCHES the
 * subscription (+ the payment of its newest invoice) from the provider, builds the snapshot (lib/billing/snapshot.ts) at the billing
 * clock and hands it to `billing_sync_apply_system` (→ `billing_internal.sync_apply` → `apply_provider_state`): the clinic comes from
 * the stored provider_subscription_id, a duplicate or older snapshot changes nothing, a foreign one is refused. Nothing from the
 * webhook body is applied.
 *
 * 13B-04 adds the payment writer (saas_payments) to this handler. Outcomes: provider transport faults and database faults retry (8
 * attempts, the queue's backoff); an unknown subscription at the provider or a malformed snapshot dead-letters with a code. No
 * payload, provider body or id is logged.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { logWord } from "@/lib/log/fields";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { BillingProviderError, PROVIDER_ID_PATTERN, type BillingProvider, type ProviderPayment } from "@/lib/billing/provider";
import { toSnapshot } from "@/lib/billing/snapshot";
import { WEBHOOK_EVENT_ID_PATTERN } from "@/lib/billing/webhook";
import type { HandlerResult, JobHandler } from "../types";

export const BILLING_SYNC_KIND = "billing.sync_subscription";
/** Up to three provider calls of at most 10 s each; the runner aborts the job at this bound (it retries). */
export const BILLING_SYNC_MAX_MS = 20_000;

const PAYLOAD = z
  .object({
    subscription_id: z.string().regex(PROVIDER_ID_PATTERN),
    event_id: z.string().regex(WEBHOOK_EVENT_ID_PATTERN).optional(),
  })
  .strict();
type Payload = z.infer<typeof PAYLOAD>;

const RESULT = z.object({
  outcome: z.enum(["applied", "noop", "stale", "unknown_subscription", "refused"]),
  transition: z.string().optional(),
});

export interface BillingSyncOptions {
  /** The provider (specs pass a Fake); default: the configured one. */
  provider?: () => BillingProvider;
  /** The billing clock (specs pass a fixed instant); default: lib/billing/clock.ts. */
  now?: () => Date;
}

/** The payment of the subscription's newest invoice that has one (the charge facts of the snapshot). */
async function latestPayment(provider: BillingProvider, subscriptionId: string, signal: AbortSignal): Promise<ProviderPayment | null> {
  const invoices = await provider.fetchInvoices(subscriptionId, { signal });
  const withPayment = invoices.find((i) => i.payment_id !== null && PROVIDER_ID_PATTERN.test(i.payment_id));
  if (!withPayment?.payment_id) return null;
  return provider.fetchPayment(withPayment.payment_id, { signal });
}

function providerFailure(error: unknown): HandlerResult {
  if (error instanceof BillingProviderError) {
    if (error.code === "provider_not_found") return { outcome: "dead", code: "provider_not_found" };
    return { outcome: "retry", code: error.code };
  }
  return { outcome: "retry", code: "provider_failed" };
}

export function createBillingSyncHandler(options: BillingSyncOptions = {}): JobHandler<Payload> {
  const providerOf = options.provider ?? getBillingProvider;
  const now = options.now ?? billingNow;
  return {
    schema: PAYLOAD,
    maxDurationMs: BILLING_SYNC_MAX_MS,
    async run(_job, payload, ctx): Promise<HandlerResult> {
      let snapshot;
      try {
        const provider = providerOf();
        const subscription = await provider.fetchSubscription(payload.subscription_id, { signal: ctx.signal });
        const payment = await latestPayment(provider, payload.subscription_id, ctx.signal);
        snapshot = toSnapshot(subscription, payment, now());
      } catch (error) {
        return providerFailure(error);
      }

      const { data, error } = await ctx.db
        .rpc("billing_sync_apply_system", {
          p_snapshot: snapshot as never,
          p_event_id: payload.event_id ?? (null as never),
          p_now: now().toISOString(),
        })
        .abortSignal(ctx.signal);
      if (error) {
        const tag = errorTag(error);
        if (/SNAPSHOT_INVALID|INPUT_INVALID/.test(error.message ?? "")) return { outcome: "dead", code: "billing_snapshot_invalid" };
        return { outcome: "retry", code: `billing_sync_failed:${tag}`.slice(0, 64) };
      }
      const parsed = RESULT.safeParse(data);
      if (!parsed.success) return { outcome: "retry", code: "billing_sync_bad_result" };
      log.info({
        event: "jobs.billing_sync.completed",
        reason: logWord(parsed.data.outcome),
        ...(parsed.data.transition ? { action: logWord(parsed.data.transition) } : {}),
      });
      return { outcome: "done" };
    },
  };
}

export const BILLING_SYNC_HANDLERS = {
  [BILLING_SYNC_KIND]: createBillingSyncHandler() as JobHandler<unknown>,
};

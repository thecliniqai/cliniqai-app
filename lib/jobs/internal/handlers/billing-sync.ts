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
import { BillingProviderError, PROVIDER_ID_PATTERN, type BillingProvider } from "@/lib/billing/provider";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import { getEmailSender, type EmailSender } from "@/lib/email";
import { renderInvoiceIssued } from "@/lib/email/templates/billing-notice";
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
  outcome: z.enum(["applied", "noop", "stale", "unknown_subscription", "refused", "replaced"]),
  transition: z.string().optional(),
  // CLQ-23: a pending replacement completed by this snapshot; the replaced subscription to cancel at the provider.
  old_subscription_id: z.string().regex(PROVIDER_ID_PATTERN).nullable().optional(),
  old_at_cycle_end: z.boolean().optional(),
});

export interface BillingSyncOptions {
  /** The provider (specs pass a Fake); default: the configured one. */
  provider?: () => BillingProvider;
  /** The billing clock (specs pass a fixed instant); default: lib/billing/clock.ts. */
  now?: () => Date;
  /** The email sender (specs pass a recorder); default: the environment's. */
  email?: () => EmailSender;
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
  const emailOf = options.email ?? (() => getEmailSender());
  return {
    schema: PAYLOAD,
    maxDurationMs: BILLING_SYNC_MAX_MS,
    async run(_job, payload, ctx): Promise<HandlerResult> {
      let snapshot;
      try {
        snapshot = await fetchProviderSnapshot(providerOf(), payload.subscription_id, now(), ctx.signal);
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

      // CLQ-23 (review M1): the replaced subscription is cancelled now (queued in the same transaction; housekeeping retries a failure),
      // so its bank retries cannot charge after the new mandate's first charge.
      const oldId = parsed.data.outcome === "replaced" ? parsed.data.old_subscription_id : null;
      if (oldId && oldId !== payload.subscription_id) {
        try {
          await providerOf().cancelSubscription(oldId, { atCycleEnd: parsed.data.old_at_cycle_end === true });
          await ctx.db.rpc("billing_cancel_queue_system", { p_action: "done", p_sub: oldId, p_now: now().toISOString() }).abortSignal(ctx.signal);
        } catch (err) {
          log.warn({ event: "jobs.billing_sync.old_cancel_deferred", code: err instanceof BillingProviderError ? err.code : errorTag(err) });
        }
      }

      // 13B-04 (FF-3): the snapshot's latest payment is recorded for the clinic whose stored subscription it names; a captured
      // charge is invoiced once (gapless number) and the owner is told the invoice is in the app (no attachment, no link).
      const recorded = await ctx.db
        .rpc("billing_record_payment_system", { p_snapshot: snapshot as never, p_now: now().toISOString() })
        .abortSignal(ctx.signal);
      if (recorded.error) return { outcome: "retry", code: `billing_payment_failed:${errorTag(recorded.error)}`.slice(0, 64) };
      const invoice = recorded.data as { invoice_new?: boolean; invoice_number?: string; total_paise?: number; notify_to?: string } | null;
      if (invoice?.invoice_new && invoice.notify_to && invoice.invoice_number) {
        try {
          await emailOf().send(
            { to: invoice.notify_to, ...renderInvoiceIssued({ number: invoice.invoice_number, totalPaise: Number(invoice.total_paise ?? 0) }) },
            { signal: ctx.signal, idempotencyKey: `saas-invoice:${invoice.invoice_number}` },
          );
        } catch (err) {
          // The invoice exists and is listed in the app; the email is best effort.
          log.warn({ event: "jobs.billing_sync.invoice_email_failed", code: errorTag(err) });
        }
      }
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

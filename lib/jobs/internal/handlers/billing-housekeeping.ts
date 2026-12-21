/**
 * Job kind `billing.housekeeping` (V2-13b 13B-02; SUB §5.1 "subscriptions.expire_unauthenticated"). Enqueued hourly by pg_cron
 * (`billing-housekeeping`, dedupe per hour). Lists the provider subscriptions left `created` on an incomplete clinic for more than
 * 60 minutes, cancels each at the provider and clears it from the clinic (`checkout.expired` event), so the owner's next attempt
 * creates a fresh subscription whose `start_at` follows the real authorisation time ("Try again").
 *
 * Idempotent: the clear is conditional on the same id still stored, still `created`, still stale; a subscription the provider
 * already cancelled (or never knew) is cleared too; a provider that is down retries the job. Deleting incomplete clinics after
 * 7 days and purging unconfirmed auth users use V2-13's purge machinery (13B-NOTES, deferred).
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { BillingProviderError, PROVIDER_ID_PATTERN, type BillingProvider } from "@/lib/billing/provider";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import type { HandlerResult, JobHandler } from "../types";

export const BILLING_HOUSEKEEPING_KIND = "billing.housekeeping";
const MAX_MS = 50_000;
/** The queue's cap (`attempts < 50` in billing_cancel_queue_system 'list', migrations 000185 / 000207). */
export const CANCEL_QUEUE_MAX_ATTEMPTS = 50;

const STALE = z.array(z.object({ tenant_id: z.string().uuid(), subscription_id: z.string().regex(PROVIDER_ID_PATTERN) }));

export interface BillingHousekeepingOptions {
  provider?: () => BillingProvider;
  now?: () => Date;
}

export function createBillingHousekeepingHandler(options: BillingHousekeepingOptions = {}): JobHandler<Record<string, never>> {
  const providerOf = options.provider ?? getBillingProvider;
  const now = options.now ?? billingNow;
  return {
    schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
    maxDurationMs: MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const at = now().toISOString();
      const { data, error } = await ctx.db
        .rpc("billing_housekeeping_system", { p_action: "list_stale", p_tenant: null as never, p_provider_subscription_id: null as never, p_now: at })
        .abortSignal(ctx.signal);
      if (error) return { outcome: "retry", code: `billing_housekeeping_list:${errorTag(error)}`.slice(0, 64) };
      const stale = STALE.safeParse(data);
      if (!stale.success) return { outcome: "retry", code: "billing_housekeeping_bad_list" };

      let expired = 0;
      let failed = 0;
      for (const row of stale.data) {
        if (ctx.signal.aborted) break;
        // 13B-08a (iso #2): provider truth first. An owner who authorised while the webhook and the page poll were lost is applied
        // (T1), never cancelled; only a subscription still `created` (or expired unauthorised) at the provider is cancelled.
        let gone = false;
        try {
          const snapshot = await fetchProviderSnapshot(providerOf(), row.subscription_id, now(), ctx.signal);
          if (snapshot.status !== "created" && snapshot.status !== "expired") {
            const applied = await ctx.db
              .rpc("billing_sync_apply_system", { p_snapshot: snapshot as never, p_event_id: null as never, p_now: now().toISOString() })
              .abortSignal(ctx.signal);
            if (applied.error) failed += 1;
            continue;
          }
        } catch (err) {
          if (err instanceof BillingProviderError && err.code === "provider_not_found") gone = true;
          else {
            failed += 1;
            continue;
          }
        }
        if (!gone) {
          try {
            await providerOf().cancelSubscription(row.subscription_id, { atCycleEnd: false }, { signal: ctx.signal });
          } catch (err) {
            if (!(err instanceof BillingProviderError && err.code === "provider_not_found")) {
              failed += 1;
              continue;
            }
          }
        }
        const cleared = await ctx.db
          .rpc("billing_housekeeping_system", {
            p_action: "expire",
            p_tenant: row.tenant_id,
            p_provider_subscription_id: row.subscription_id,
            p_now: at,
          })
          .abortSignal(ctx.signal);
        if (cleared.error) failed += 1;
        else if (cleared.data === true) expired += 1;
      }
      // 13B-08a (adv M-4): superseded and replaced provider subscriptions queued by the commands are cancelled here with retries.
      const queued = await ctx.db.rpc("billing_cancel_queue_system", { p_action: "list", p_sub: null as never, p_now: at }).abortSignal(ctx.signal);
      if (queued.error) return { outcome: "retry", code: `billing_cancel_queue:${errorTag(queued.error)}`.slice(0, 64) };
      for (const item of (queued.data ?? []) as Array<{ subscription_id: string; at_cycle_end: boolean; attempts?: number }>) {
        if (ctx.signal.aborted || !PROVIDER_ID_PATTERN.test(item.subscription_id)) continue;
        let done = false;
        try {
          const sub = await providerOf().fetchSubscription(item.subscription_id, { signal: ctx.signal });
          if (["cancelled", "completed", "expired"].includes(sub.status)) done = true;
          else {
            await providerOf().cancelSubscription(item.subscription_id, { atCycleEnd: item.at_cycle_end && sub.status === "active" }, { signal: ctx.signal });
            done = true;
          }
        } catch (err) {
          done = err instanceof BillingProviderError && err.code === "provider_not_found";
        }
        // 000207: a marker that cannot be written is a failure, never silent (before 000207 it was 42501 every time, so the row stayed
        // queued and was cancelled again on every run).
        const marked = await ctx.db
          .rpc("billing_cancel_queue_system", { p_action: done ? "done" : "failed", p_sub: item.subscription_id, p_now: at })
          .abortSignal(ctx.signal);
        if (marked.error) log.warn({ event: "billing.cancel_queue_mark_failed", code: errorTag(marked.error) });
        if (!done || marked.error) failed += 1;
        // 000207: attempts now grow, so the cap is reachable; the row then leaves the list for good. An exhausted cancel is an
        // error event (ops alerting), never silent: a superseded provider subscription may still be live.
        if (!done && !marked.error && (item.attempts ?? 0) + 1 >= CANCEL_QUEUE_MAX_ATTEMPTS) {
          log.error({ event: "billing.cancel_queue_exhausted", count: CANCEL_QUEUE_MAX_ATTEMPTS });
        }
      }
      // 13B-06 (SUB §14.5 step 4): checkout coupon reservations past their 60 minutes free their slot.
      const released = await ctx.db
        .rpc("billing_housekeeping_system", { p_action: "release_reservations", p_tenant: null as never, p_provider_subscription_id: null as never, p_now: at })
        .abortSignal(ctx.signal);
      if (released.error) failed += 1;
      log.info({ event: "jobs.billing_housekeeping.completed", count: expired });
      if (failed > 0) return { outcome: "retry", code: "billing_housekeeping_partial" };
      return { outcome: "done" };
    },
  };
}

export const BILLING_HOUSEKEEPING_HANDLERS = {
  [BILLING_HOUSEKEEPING_KIND]: createBillingHousekeepingHandler() as JobHandler<unknown>,
};

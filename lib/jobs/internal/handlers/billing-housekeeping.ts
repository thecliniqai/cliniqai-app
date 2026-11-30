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
import type { HandlerResult, JobHandler } from "../types";

export const BILLING_HOUSEKEEPING_KIND = "billing.housekeeping";
const MAX_MS = 50_000;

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
        try {
          await providerOf().cancelSubscription(row.subscription_id, { atCycleEnd: false }, { signal: ctx.signal });
        } catch (err) {
          // Already cancelled or unknown at the provider: nothing to cancel there; clear it here too.
          const gone = err instanceof BillingProviderError && (err.code === "provider_not_found" || err.code === "provider_rejected");
          if (!gone) {
            failed += 1;
            continue;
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
      log.info({ event: "jobs.billing_housekeeping.completed", count: expired });
      if (failed > 0) return { outcome: "retry", code: "billing_housekeeping_partial" };
      return { outcome: "done" };
    },
  };
}

export const BILLING_HOUSEKEEPING_HANDLERS = {
  [BILLING_HOUSEKEEPING_KIND]: createBillingHousekeepingHandler() as JobHandler<unknown>,
};

/**
 * V2-13b 13B-07 (SUB §14.7, §10.1; T-13B-09): the refund jobs, tenant-less (a refund never depends on the clinic's access level).
 *
 * - `billing.refund` (enqueued with the `requested` row by billing_internal.refund_request; dedupe `billing.refund:<id>`): the refund is
 *   made at the provider with OUR idempotency key as the `receipt`, and only after the payment's refunds were fetched and none carries
 *   that receipt: a retried job (a lost response, a crash after the provider call) settles the refund it already made instead of
 *   refunding twice. The provider's answer (or the refund found) is settled through `billing_refund_system('settle')`: the row moves to
 *   processed or failed, refunded_paise and the credit note follow in the same transaction.
 * - `billing.sync_refund` (enqueued by the webhook route for refund.created / refund.processed / refund.failed; dedupe per payment and
 *   event): the payment's refunds are FETCHED and each is settled (event as a trigger, API as truth); a refund made in the Razorpay
 *   Dashboard is imported there.
 * Provider transport faults retry (the queue's backoff); a refused refund (`provider_rejected`) settles nothing and dead-letters with
 * its code, which the jobs backlog alert reports. No payload, amount or id is logged.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { logWord } from "@/lib/log/fields";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { BillingProviderError, PROVIDER_ID_PATTERN, type BillingProvider, type ProviderRefund } from "@/lib/billing/provider";
import { WEBHOOK_EVENT_ID_PATTERN } from "@/lib/billing/webhook";
import type { HandlerResult, JobContext, JobHandler } from "../types";

export const BILLING_REFUND_KIND = "billing.refund";
export const BILLING_SYNC_REFUND_KIND = "billing.sync_refund";
/** Two provider calls of at most 10 s each (fetch the refunds, then refund); the runner aborts the job at this bound (it retries). */
export const BILLING_REFUND_MAX_MS = 20_000;

const REFUND_PAYLOAD = z.object({ refund_id: z.string().uuid() }).strict();
const SYNC_PAYLOAD = z
  .object({ payment_id: z.string().regex(PROVIDER_ID_PATTERN), event_id: z.string().regex(WEBHOOK_EVENT_ID_PATTERN).optional() })
  .strict();

const ROW = z.object({
  refund_id: z.string().uuid(),
  status: z.enum(["requested", "processed", "failed"]),
  amount_paise: z.number().int().positive(),
  speed: z.enum(["normal", "optimum"]),
  idempotency_key: z.string(),
  payment_id: z.string().regex(PROVIDER_ID_PATTERN),
  provider_refund_id: z.string().nullable(),
});

export interface BillingRefundOptions {
  provider?: () => BillingProvider;
  now?: () => Date;
}

function providerFailure(error: unknown): HandlerResult {
  if (error instanceof BillingProviderError) {
    if (error.code === "provider_not_found" || error.code === "provider_rejected") return { outcome: "dead", code: error.code };
    return { outcome: "retry", code: error.code };
  }
  return { outcome: "retry", code: "provider_failed" };
}

/** The refund as `billing_internal.settle_refund` takes it (fetched provider truth only). */
function settleArgs(r: ProviderRefund): Record<string, unknown> {
  return {
    id: r.id,
    payment_id: r.payment_id,
    amount: r.amount,
    status: r.status,
    receipt: r.receipt,
    speed_processed: r.speed_processed ?? null,
  };
}

async function settle(ctx: JobContext, refund: ProviderRefund, at: string): Promise<string | null> {
  const { data, error } = await ctx.db
    .rpc("billing_refund_system", { p_action: "settle", p_refund: null as never, p_args: settleArgs(refund) as never, p_now: at })
    .abortSignal(ctx.signal);
  if (error) return `billing_refund_settle:${errorTag(error)}`.slice(0, 64);
  log.info({ event: "jobs.billing_refund.settled", reason: logWord((data as { outcome?: string } | null)?.outcome ?? "none") });
  return null;
}

export function createBillingRefundHandler(options: BillingRefundOptions = {}): JobHandler<z.infer<typeof REFUND_PAYLOAD>> {
  const providerOf = options.provider ?? getBillingProvider;
  const now = options.now ?? billingNow;
  return {
    schema: REFUND_PAYLOAD,
    maxDurationMs: BILLING_REFUND_MAX_MS,
    async run(_job, payload, ctx): Promise<HandlerResult> {
      const at = now().toISOString();
      const got = await ctx.db
        .rpc("billing_refund_system", { p_action: "get", p_refund: payload.refund_id, p_args: null as never, p_now: at })
        .abortSignal(ctx.signal);
      if (got.error) return { outcome: "retry", code: `billing_refund_get:${errorTag(got.error)}`.slice(0, 64) };
      const row = ROW.safeParse(got.data);
      if (!row.success) return { outcome: "dead", code: "billing_refund_unknown" };
      if (row.data.status !== "requested") return { outcome: "done" };
      await ctx.db.rpc("billing_refund_system", { p_action: "attempt", p_refund: payload.refund_id, p_args: null as never, p_now: at });

      const provider = providerOf();
      let refund: ProviderRefund;
      try {
        // Idempotency (T-13B-09): a refund already made for this receipt is settled, never repeated.
        const existing = (await provider.fetchRefunds(row.data.payment_id, { signal: ctx.signal })).find(
          (r) => r.receipt === row.data.idempotency_key,
        );
        refund =
          existing ??
          (await provider.refund(
            row.data.payment_id,
            { amountPaise: row.data.amount_paise, receipt: row.data.idempotency_key, speed: row.data.speed },
            { signal: ctx.signal },
          ));
      } catch (error) {
        const result = providerFailure(error);
        if (result.outcome === "dead") {
          // 13B-08b (ISO-2, ADV-9): the provider refused it for good: the row fails (alerted), its headroom is free again.
          await ctx.db.rpc("billing_refund_system", {
            p_action: "fail",
            p_refund: payload.refund_id,
            p_args: { code: result.code } as never,
            p_now: now().toISOString(),
          });
        }
        return result;
      }
      const failed = await settle(ctx, refund, now().toISOString());
      if (failed) return { outcome: "retry", code: failed };
      // A refund still pending at the provider is settled by its refund.processed webhook or the daily reconcile.
      return { outcome: "done" };
    },
  };
}

export function createBillingSyncRefundHandler(options: BillingRefundOptions = {}): JobHandler<z.infer<typeof SYNC_PAYLOAD>> {
  const providerOf = options.provider ?? getBillingProvider;
  const now = options.now ?? billingNow;
  return {
    schema: SYNC_PAYLOAD,
    maxDurationMs: BILLING_REFUND_MAX_MS,
    async run(_job, payload, ctx): Promise<HandlerResult> {
      let refunds: ProviderRefund[];
      let amountRefunded: number;
      try {
        refunds = await providerOf().fetchRefunds(payload.payment_id, { signal: ctx.signal });
        amountRefunded = (await providerOf().fetchPayment(payload.payment_id, { signal: ctx.signal })).amount_refunded ?? 0;
      } catch (error) {
        return providerFailure(error);
      }
      for (const refund of refunds) {
        const failed = await settle(ctx, refund, now().toISOString());
        if (failed) return { outcome: "retry", code: failed };
      }
      // 13B-08b (ADV-4): after settling, the provider's refunded sum must equal ours (else a refund_mismatch finding, alerted).
      await ctx.db.rpc("billing_refund_system", {
        p_action: "verify_payment",
        p_refund: null as never,
        p_args: { payment_id: payload.payment_id, amount_refunded: amountRefunded } as never,
        p_now: now().toISOString(),
      });
      if (payload.event_id) {
        await ctx.db.rpc("billing_refund_system", {
          p_action: "finish_event",
          p_refund: null as never,
          p_args: { event_id: payload.event_id } as never,
          p_now: now().toISOString(),
        });
      }
      return { outcome: "done" };
    },
  };
}

export const BILLING_REFUND_HANDLERS = {
  [BILLING_REFUND_KIND]: createBillingRefundHandler() as JobHandler<unknown>,
  [BILLING_SYNC_REFUND_KIND]: createBillingSyncRefundHandler() as JobHandler<unknown>,
};

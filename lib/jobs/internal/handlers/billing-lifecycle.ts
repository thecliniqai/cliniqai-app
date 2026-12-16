/**
 * V2-13b 13B-03 (SUB §6.3, §10.2): the time-based billing jobs, each tenant-less and enqueued once per slot by pg_cron
 * (`ops.enqueue_billing_job`):
 *
 * - `billing.tick` (every 15 min): `billing_tick_system` → `billing_internal.lifecycle_tick` at the billing clock (T3, T5, T6, T7). The
 *   access rule never depends on it having run (CLQ-23: tenant_access_level decides a stale row on its effective state, so a late tick
 *   never cuts the grace short); it tidies the stored status, writes events and triggers the locking side effects.
 * - `billing.reconcile` (03:00 IST): every non-terminal subscription with a provider id is fetched and applied (provider truth); a
 *   correction (`applied`) is recorded as a divergence finding, which the `billing_divergence` alert reports. 13B-07 (FF-13): EVERY
 *   paid invoice of the subscription is recorded (a charge missed across two cycles is invoiced too), and each payment whose provider
 *   `amount_refunded` differs from our processed refunds (or that has a refund still requested) has its refunds fetched and settled:
 *   a Dashboard refund is imported and alerted (SUB §14.7).
 * - `billing.notify` (09:00 IST): owner notices due today (debit −3/−1, grace −2/−1, period end −3, archive −7/−1, purge −30/−7/−1).
 *   Claim before send (the (clinic, notice, IST day) row is the dedupe), release on a failed send so the retry sends it once.
 *
 * Idempotent: a repeated tick finds nothing due, a repeated reconcile applies nothing new, a repeated notify finds the claims.
 * Nothing about a patient is read; logs carry counts only.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { billingNow } from "@/lib/billing/clock";
import { getBillingProvider } from "@/lib/billing";
import { BillingProviderError, PROVIDER_ID_PATTERN, type BillingProvider } from "@/lib/billing/provider";
import { fetchProviderSnapshot } from "@/lib/billing/sync";
import type { ProviderSnapshot } from "@/lib/billing/lifecycle";
import { toSnapshot } from "@/lib/billing/snapshot";
import { getEmailSender, type EmailSender } from "@/lib/email";
import { BILLING_NOTICE_KINDS, renderBillingNotice, type BillingNoticeKind } from "@/lib/email/templates/billing-notice";
import type { HandlerResult, JobHandler } from "../types";

export const BILLING_TICK_KIND = "billing.tick";
export const BILLING_RECONCILE_KIND = "billing.reconcile";
export const BILLING_NOTIFY_KIND = "billing.notify";

const EMPTY = z.object({}).strict() as unknown as z.ZodType<Record<string, never>>;

export interface BillingLifecycleOptions {
  provider?: () => BillingProvider;
  now?: () => Date;
  email?: () => EmailSender;
}

export function createBillingTickHandler(options: BillingLifecycleOptions = {}): JobHandler<Record<string, never>> {
  const now = options.now ?? billingNow;
  return {
    schema: EMPTY,
    maxDurationMs: 30_000,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const { data, error } = await ctx.db.rpc("billing_tick_system", { p_now: now().toISOString() }).abortSignal(ctx.signal);
      if (error) return { outcome: "retry", code: `billing_tick:${errorTag(error)}`.slice(0, 64) };
      log.info({ event: "jobs.billing_tick.completed", count: Array.isArray(data) ? data.length : 0 });
      return { outcome: "done" };
    },
  };
}

const CANDIDATES = z.array(
  z.object({ tenant_id: z.string().uuid(), subscription_id: z.string().regex(PROVIDER_ID_PATTERN), status: z.string(), version: z.number() }),
);

export function createBillingReconcileHandler(options: BillingLifecycleOptions = {}): JobHandler<Record<string, never>> {
  const providerOf = options.provider ?? getBillingProvider;
  const now = options.now ?? billingNow;
  return {
    schema: EMPTY,
    maxDurationMs: 50_000,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const at = now();
      const listed = await ctx.db
        .rpc("billing_reconcile_system", { p_action: "list", p_tenant: null as never, p_details: null as never, p_now: at.toISOString() })
        .abortSignal(ctx.signal);
      if (listed.error) return { outcome: "retry", code: `billing_reconcile_list:${errorTag(listed.error)}`.slice(0, 64) };
      const rows = CANDIDATES.safeParse(listed.data);
      if (!rows.success) return { outcome: "retry", code: "billing_reconcile_bad_list" };

      let corrected = 0;
      let failed = 0;
      for (const row of rows.data) {
        if (ctx.signal.aborted) break;
        try {
          const snapshot = await fetchProviderSnapshot(providerOf(), row.subscription_id, now(), ctx.signal);
          const applied = await ctx.db
            .rpc("billing_sync_apply_system", { p_snapshot: snapshot as never, p_event_id: null as never, p_now: now().toISOString() })
            .abortSignal(ctx.signal);
          if (applied.error) {
            failed += 1;
            continue;
          }
          // 13B-08a (iso #1), 13B-07 (FF-13): every paid invoice's payment is recorded and invoiced (idempotent per payment), not only
          // the newest; refunds are settled where the provider's refunded sum differs from ours.
          failed += await reconcilePayments(ctx, providerOf(), snapshot, now);
          const outcome = applied.data as { outcome?: string; transition?: string; status?: string } | null;
          if (outcome?.outcome === "applied") {
            corrected += 1;
            await ctx.db.rpc("billing_reconcile_system", {
              p_action: "divergence",
              p_tenant: row.tenant_id,
              p_details: { transition: outcome.transition ?? null, from_status: row.status, status: outcome.status ?? null } as never,
              p_now: now().toISOString(),
            });
          }
        } catch (err) {
          if (!(err instanceof BillingProviderError && err.code === "provider_not_found")) failed += 1;
        }
      }
      log.info({ event: "jobs.billing_reconcile.completed", count: corrected });
      if (failed > 0) return { outcome: "retry", code: "billing_reconcile_partial" };
      return { outcome: "done" };
    },
  };
}

const NOTICES = z.array(
  z.object({
    tenant_id: z.string().uuid(),
    notice: z.string(),
    due_on: z.string(),
    at: z.string(),
    amount_paise: z.number().nullable(),
    owner_email: z.string().nullable(),
    billing_email: z.string().nullable(),
    clinic_name: z.string().nullable(),
  }),
);

export function createBillingNotifyHandler(options: BillingLifecycleOptions = {}): JobHandler<Record<string, never>> {
  const now = options.now ?? billingNow;
  const emailOf = options.email ?? (() => getEmailSender());
  return {
    schema: EMPTY,
    maxDurationMs: 50_000,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const at = now().toISOString();
      const call = (action: string, row?: { tenant_id: string; notice: string; due_on: string }) =>
        ctx.db
          .rpc("billing_notices_system", {
            p_action: action,
            p_tenant: (row?.tenant_id ?? null) as never,
            p_notice: (row?.notice ?? null) as never,
            p_due_on: (row?.due_on ?? null) as never,
            p_now: at,
          })
          .abortSignal(ctx.signal);
      const listed = await call("list");
      if (listed.error) return { outcome: "retry", code: `billing_notify_list:${errorTag(listed.error)}`.slice(0, 64) };
      const rows = NOTICES.safeParse(listed.data);
      if (!rows.success) return { outcome: "retry", code: "billing_notify_bad_list" };

      let sent = 0;
      let failed = 0;
      for (const row of rows.data) {
        if (ctx.signal.aborted) break;
        const to = row.billing_email ?? row.owner_email;
        if (!to || !(BILLING_NOTICE_KINDS as readonly string[]).includes(row.notice)) continue;
        const claimed = await call("claim", row);
        if (claimed.error || claimed.data !== true) continue;
        try {
          const message = renderBillingNotice({
            kind: row.notice as BillingNoticeKind,
            clinicName: row.clinic_name ?? "your clinic",
            at: row.at,
            chargePaise: row.amount_paise,
          });
          await emailOf().send({ to, ...message }, { signal: ctx.signal, idempotencyKey: `billing-notice:${row.tenant_id}:${row.notice}:${row.due_on}` });
          await call("sent", row);
          sent += 1;
        } catch (err) {
          failed += 1;
          log.warn({ event: "jobs.billing_notify.send_failed", code: errorTag(err) });
          await call("release", row);
        }
      }
      log.info({ event: "jobs.billing_notify.completed", count: sent });
      if (failed > 0) return { outcome: "retry", code: "billing_notify_partial" };
      return { outcome: "done" };
    },
  };
}

/** FF-13 / §14.7: the subscription's paid invoices (newest first, at most 24) recorded, and their refunds reconciled. Returns the failures. */
async function reconcilePayments(
  ctx: Parameters<JobHandler<unknown>["run"]>[2],
  provider: BillingProvider,
  snapshot: ProviderSnapshot,
  now: () => Date,
): Promise<number> {
  let failed = 0;
  const invoices = (await provider.fetchInvoices(snapshot.subscription_id, { signal: ctx.signal }))
    .filter((i) => i.payment_id !== null && PROVIDER_ID_PATTERN.test(i.payment_id))
    .slice(0, 24);
  const subscription = await provider.fetchSubscription(snapshot.subscription_id, { signal: ctx.signal });
  for (const invoice of invoices) {
    if (ctx.signal.aborted) break;
    const payment = await provider.fetchPayment(invoice.payment_id!, { signal: ctx.signal });
    const one = toSnapshot(subscription, payment, now());
    const recorded = await ctx.db
      .rpc("billing_record_payment_system", { p_snapshot: one as never, p_now: now().toISOString() })
      .abortSignal(ctx.signal);
    if (recorded.error) {
      failed += 1;
      continue;
    }
    if (payment.status !== "captured" && payment.status !== "refunded") continue;
    const check = await ctx.db
      .rpc("billing_refund_system", {
        p_action: "check_payment",
        p_refund: null as never,
        p_args: { payment_id: payment.id, amount_refunded: payment.amount_refunded ?? 0 } as never,
        p_now: now().toISOString(),
      })
      .abortSignal(ctx.signal);
    if (check.error) {
      failed += 1;
      continue;
    }
    if ((check.data as { fetch?: boolean } | null)?.fetch !== true) continue;
    for (const refund of await provider.fetchRefunds(payment.id, { signal: ctx.signal })) {
      const settled = await ctx.db
        .rpc("billing_refund_system", {
          p_action: "settle",
          p_refund: null as never,
          p_args: { id: refund.id, payment_id: refund.payment_id, amount: refund.amount, status: refund.status, receipt: refund.receipt,
                    speed_processed: refund.speed_processed ?? null } as never,
          p_now: now().toISOString(),
        })
        .abortSignal(ctx.signal);
      if (settled.error) failed += 1;
    }
    // 13B-08b (ADV-4): the provider's refunded sum must now equal ours.
    const verified = await ctx.db
      .rpc("billing_refund_system", {
        p_action: "verify_payment",
        p_refund: null as never,
        p_args: { payment_id: payment.id, amount_refunded: payment.amount_refunded ?? 0 } as never,
        p_now: now().toISOString(),
      })
      .abortSignal(ctx.signal);
    if (verified.error) failed += 1;
  }
  return failed;
}

export const BILLING_LIFECYCLE_HANDLERS = {
  [BILLING_TICK_KIND]: createBillingTickHandler() as JobHandler<unknown>,
  [BILLING_RECONCILE_KIND]: createBillingReconcileHandler() as JobHandler<unknown>,
  [BILLING_NOTIFY_KIND]: createBillingNotifyHandler() as JobHandler<unknown>,
};

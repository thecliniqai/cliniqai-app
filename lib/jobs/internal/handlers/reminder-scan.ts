/**
 * Job kind `reminder.scan` (V2-12A 12A-04; P1-14, PO-8, D-7). One tenant-less job per 5-minute slot, enqueued by pg_cron
 * (`reminder-scan` → `ops.enqueue_reminder_scan()`, migration 000162) with an empty payload and dedupe key
 * `reminder-scan:<slot>`, so a late or repeated tick never adds a second scan.
 *
 * Calls `reminder_scan_system(p_now, 200)` (service role) in batches until a batch comes back short (nothing else is due)
 * or the scan's time budget is spent. Each batch is one transaction of `private.produce_appointment_reminders`: it
 * inserts the reminder rows (unique per visit, window and appointment time, so concurrent scans make one row) and queues
 * the WhatsApp messages through the governed writer; the `message.send` jobs those rows create do the sending.
 * `p_now` is the runner's clock (`ctx.now()`), which the specs move to a chosen instant (time travel).
 *
 * Budget: the runner starts a job only while its bound plus margins fits in the pass (25 s, run-config.ts), so the bound is
 * 20 s and a new batch starts only in the first 18 s. Work left over is picked up by the next slot's scan: a window stays
 * due for 30 minutes. A failed RPC retries the job (2 attempts) with a fixed code; nothing here logs patient data.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import type { HandlerResult, JobHandler } from "../types";

export const REMINDER_SCAN_KIND = "reminder.scan";
/** Visits per producer call (12A-04 plan: batches of 200). */
export const REMINDER_SCAN_BATCH = 200;
/** The handler's bound; must leave the runner's margins inside its 25 s pass. */
export const REMINDER_SCAN_MAX_MS = 20_000;
/** No batch starts after this much of the bound is spent. */
export const REMINDER_SCAN_BUDGET_MS = 18_000;

const EMPTY = z.object({}).strict();
type Payload = z.infer<typeof EMPTY>;

const BATCH_RESULT = z.object({
  seen: z.number().int().min(0),
  queued: z.number().int().min(0),
  skipped: z.number().int().min(0),
});

export interface ReminderScanOptions {
  batch?: number;
  budgetMs?: number;
  /** Wall clock for the budget (tests); the scan instant itself is `ctx.now()`. */
  clock?: () => number;
}

export function createReminderScanHandler(options: ReminderScanOptions = {}): JobHandler<Payload> {
  const batch = options.batch ?? REMINDER_SCAN_BATCH;
  const budgetMs = options.budgetMs ?? REMINDER_SCAN_BUDGET_MS;
  const clock = options.clock ?? (() => Date.now());
  return {
    schema: EMPTY,
    maxDurationMs: REMINDER_SCAN_MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const started = clock();
      const totals = { queued: 0 };
      for (;;) {
        if (ctx.signal.aborted) break;
        const { data, error } = await ctx.db
          .rpc("reminder_scan_system", { p_now: ctx.now().toISOString(), p_limit: batch })
          .abortSignal(ctx.signal);
        if (error) {
          return { outcome: "retry", code: `reminder_scan_failed:${errorTag(error)}`.slice(0, 64) };
        }
        const parsed = BATCH_RESULT.safeParse(data);
        if (!parsed.success) return { outcome: "retry", code: "reminder_scan_bad_result" };
        totals.queued += parsed.data.queued;
        // A short batch: nothing else is due now.
        if (parsed.data.seen < batch) break;
        if (clock() - started >= budgetMs) break;
      }
      log.info({ event: "jobs.reminder_scan.completed", count: totals.queued, durationMs: clock() - started });
      return { outcome: "done" };
    },
  };
}

export const REMINDER_SCAN_HANDLERS = {
  [REMINDER_SCAN_KIND]: createReminderScanHandler() as JobHandler<unknown>,
};

/**
 * Job kind `retention.sweep` (V2-13 13-01/13-03; P1-17). One tenant-less job per IST day, enqueued by pg_cron (`retention-sweep` →
 * `ops.enqueue_retention_sweep()`, migration 000171) at 02:00 IST with dedupe key `retention-sweep:<IST day>`.
 *
 * Calls `retention_sweep_system(p_now, batch)` (service role) in a loop: each call is one transaction of
 * `private.retention_sweep_step`, which takes the next unfinished run of the day (one per rule, created on the first call, locked
 * FOR UPDATE SKIP LOCKED so two runners take different rules) and runs one batch: a dry run counts the rule's candidates, a live run
 * (only for a rule a platform admin approved from a reviewed dry run) deletes or anonymises at most `batch` rows selected FOR UPDATE
 * SKIP LOCKED and records the counts, so a crash or a second runner resumes without touching a row twice. The loop stops when the day's
 * runs are done or the budget is spent; work left over defers the job a minute (the dedupe key keeps it one job per day).
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import type { HandlerResult, JobHandler } from "../types";

export const RETENTION_SWEEP_KIND = "retention.sweep";
export const RETENTION_SWEEP_BATCH = 500;
export const RETENTION_SWEEP_MAX_MS = 20_000;
export const RETENTION_SWEEP_BUDGET_MS = 18_000;

const EMPTY = z.object({}).strict();
const STEP = z.union([
  z.object({ done: z.literal(true) }),
  z.object({ done: z.literal(false), rule: z.string(), mode: z.enum(["dry_run", "live"]), rows: z.number().int().min(0) }),
]);

export interface RetentionSweepOptions {
  batch?: number;
  budgetMs?: number;
  clock?: () => number;
}

export function createRetentionSweepHandler(options: RetentionSweepOptions = {}): JobHandler<z.infer<typeof EMPTY>> {
  const batch = options.batch ?? RETENTION_SWEEP_BATCH;
  const budgetMs = options.budgetMs ?? RETENTION_SWEEP_BUDGET_MS;
  const clock = options.clock ?? (() => Date.now());
  return {
    schema: EMPTY,
    maxDurationMs: RETENTION_SWEEP_MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const started = clock();
      let rows = 0;
      for (;;) {
        if (ctx.signal.aborted || clock() - started >= budgetMs) {
          log.info({ event: "jobs.retention_sweep.deferred", count: rows });
          return { outcome: "defer", code: "retention_more", retryAt: new Date(ctx.now().getTime() + 60_000) };
        }
        const { data, error } = await ctx.db
          .rpc("retention_sweep_system", { p_now: ctx.now().toISOString(), p_batch: batch })
          .abortSignal(ctx.signal);
        if (error) return { outcome: "retry", code: `retention_sweep_failed:${errorTag(error)}`.slice(0, 64) };
        const parsed = STEP.safeParse(data);
        if (!parsed.success) return { outcome: "retry", code: "retention_sweep_bad_result" };
        if (parsed.data.done) break;
        rows += parsed.data.rows;
      }
      log.info({ event: "jobs.retention_sweep.completed", count: rows });
      return { outcome: "done" };
    },
  };
}

export const RETENTION_SWEEP_HANDLERS = {
  [RETENTION_SWEEP_KIND]: createRetentionSweepHandler() as JobHandler<unknown>,
};

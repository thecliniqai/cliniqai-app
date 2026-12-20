/**
 * Job kind `storage.delete` (V2-13 13-03; P1-17, D-8). One tenant-less job per 10-minute slot while objects are queued, enqueued by
 * pg_cron (`storage-delete` → `ops.enqueue_storage_delete()`, migration 000179) with dedupe key `storage-delete:<slot>`.
 *
 * Claims queued objects with `storage_deletion_claim_system(limit)` (FOR UPDATE SKIP LOCKED: two runners never take the same row),
 * deletes them through the Storage API with the runner's service-role client (ADR-0005 register: `jobs.run`), and reports the outcome
 * with `storage_deletion_finish_system(done, failed)`. An object that is already gone counts as done (Storage answers a remove of a
 * missing path without an error), so a rerun is harmless; a failed bucket call returns its rows to the queue (failed after 5 attempts,
 * alert `storage_deletion_stuck`). Paths are never logged.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import type { HandlerResult, JobHandler } from "../types";

export const STORAGE_DELETE_KIND = "storage.delete";
export const STORAGE_DELETE_BATCH = 100;
export const STORAGE_DELETE_MAX_MS = 20_000;
export const STORAGE_DELETE_BUDGET_MS = 15_000;

const EMPTY = z.object({}).strict();
const CLAIMED = z.array(
  z.object({ id: z.string().guid(), bucket: z.enum(["prescriptions", "clinic-records", "tenant-exports", "doctor-signatures", "clinic-logos"]), path: z.string().min(1) })
);

export interface StorageDeleteOptions {
  batch?: number;
  budgetMs?: number;
  clock?: () => number;
}

export function createStorageDeleteHandler(options: StorageDeleteOptions = {}): JobHandler<z.infer<typeof EMPTY>> {
  const batch = options.batch ?? STORAGE_DELETE_BATCH;
  const budgetMs = options.budgetMs ?? STORAGE_DELETE_BUDGET_MS;
  const clock = options.clock ?? (() => Date.now());
  return {
    schema: EMPTY,
    maxDurationMs: STORAGE_DELETE_MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const started = clock();
      let deleted = 0;
      for (;;) {
        if (ctx.signal.aborted || clock() - started >= budgetMs) break;
        const claim = await ctx.db.rpc("storage_deletion_claim_system", { p_limit: batch }).abortSignal(ctx.signal);
        if (claim.error) return { outcome: "retry", code: `storage_claim_failed:${errorTag(claim.error)}`.slice(0, 64) };
        const rows = CLAIMED.safeParse(claim.data ?? []);
        if (!rows.success) return { outcome: "retry", code: "storage_claim_bad_result" };
        if (rows.data.length === 0) break;

        const done: string[] = [];
        const failed: string[] = [];
        const byBucket = new Map<string, Array<{ id: string; path: string }>>();
        for (const r of rows.data) byBucket.set(r.bucket, [...(byBucket.get(r.bucket) ?? []), { id: r.id, path: r.path }]);
        for (const [bucket, items] of byBucket) {
          const { error } = await ctx.db.storage.from(bucket).remove(items.map((i) => i.path));
          if (error) {
            log.warn({ event: "jobs.storage_delete.bucket_failed", code: errorTag(error) });
            failed.push(...items.map((i) => i.id));
          } else {
            done.push(...items.map((i) => i.id));
          }
        }
        const fin = await ctx.db.rpc("storage_deletion_finish_system", { p_done: done, p_failed: failed }).abortSignal(ctx.signal);
        if (fin.error) return { outcome: "retry", code: `storage_finish_failed:${errorTag(fin.error)}`.slice(0, 64) };
        deleted += done.length;
        // 13-05a: a failed bucket call ends the pass (no immediate reclaim burning the row's attempts); the next slot retries.
        if (failed.length > 0 || rows.data.length < batch) break;
      }
      log.info({ event: "jobs.storage_delete.completed", count: deleted });
      return { outcome: "done" };
    },
  };
}

export const STORAGE_DELETE_HANDLERS = {
  [STORAGE_DELETE_KIND]: createStorageDeleteHandler() as JobHandler<unknown>,
};

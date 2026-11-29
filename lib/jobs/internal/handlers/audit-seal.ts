/**
 * Job kind `audit.seal` (V2-13 13-04; P2-11, D-6). One tenant-less job per IST day, enqueued by pg_cron (`audit-seal` →
 * `ops.enqueue_audit_seal()`, migration 000171) at 00:30 IST with dedupe key `audit-seal:<IST day>`.
 *
 * Calls `audit_seal_system(p_now)` (service role) once: it seals every closed IST day of the last 31 not yet sealed (one seal per clinic
 * and one for the platform log, chained), verifies the last 7 sealed days and records the outcome in `ops.audit_seal_checks`; the
 * critical alert rule `audit_seal_mismatch` fires on a mismatch. Idempotent: an existing seal is kept, so a second run seals nothing.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import type { HandlerResult, JobHandler } from "../types";

export const AUDIT_SEAL_KIND = "audit.seal";
export const AUDIT_SEAL_MAX_MS = 20_000;

const EMPTY = z.object({}).strict();
const RESULT = z.object({ sealed: z.number().int().min(0), checked: z.number().int().min(0), mismatches: z.number().int().min(0) });

export function createAuditSealHandler(): JobHandler<z.infer<typeof EMPTY>> {
  return {
    schema: EMPTY,
    maxDurationMs: AUDIT_SEAL_MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const { data, error } = await ctx.db.rpc("audit_seal_system", { p_now: ctx.now().toISOString() }).abortSignal(ctx.signal);
      if (error) return { outcome: "retry", code: `audit_seal_failed:${errorTag(error)}`.slice(0, 64) };
      const parsed = RESULT.safeParse(data);
      if (!parsed.success) return { outcome: "retry", code: "audit_seal_bad_result" };
      log.info({ event: "jobs.audit_seal.completed", count: parsed.data.sealed });
      if (parsed.data.mismatches > 0) log.error({ event: "jobs.audit_seal.mismatch", count: parsed.data.mismatches });
      return { outcome: "done" };
    },
  };
}

export const AUDIT_SEAL_HANDLERS = {
  [AUDIT_SEAL_KIND]: createAuditSealHandler() as JobHandler<unknown>,
};

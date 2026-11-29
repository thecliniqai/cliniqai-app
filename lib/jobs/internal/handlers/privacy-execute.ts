/**
 * Job kind `privacy.execute` (V2-13 13-03; P1-17, D-2, D-4). One job per erasure decision, enqueued by `privacy_request_decide`
 * (migration 000172) with run_at = the request's cool-off end and dedupe key `privacy-execute:<request id>`; a withdrawal cancels it.
 *
 * Calls `privacy_execute_system(p_request_id, p_now)` (service role): under the request's row lock, a scheduled request whose cool-off
 * has passed is executed once (communications, share tokens, command results and AI links deleted; the patient erased and restricted;
 * the clinical record kept under the legal hold); any other state is a no-op, so a second run, or a run after a withdrawal, changes
 * nothing. `not_due` (the runner's clock before the cool-off end) defers the job to the due time.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import type { HandlerResult, JobHandler } from "../types";

export const PRIVACY_EXECUTE_KIND = "privacy.execute";
export const PRIVACY_EXECUTE_MAX_MS = 15_000;

const PAYLOAD = z.object({ request_id: z.string().guid() }).strict();
const RESULT = z.object({ status: z.string(), due_at: z.string().optional() });

export function createPrivacyExecuteHandler(): JobHandler<z.infer<typeof PAYLOAD>> {
  return {
    schema: PAYLOAD,
    maxDurationMs: PRIVACY_EXECUTE_MAX_MS,
    async run(_job, payload, ctx): Promise<HandlerResult> {
      const { data, error } = await ctx.db
        .rpc("privacy_execute_system", { p_request_id: payload.request_id, p_now: ctx.now().toISOString() })
        .abortSignal(ctx.signal);
      if (error) return { outcome: "retry", code: `privacy_execute_failed:${errorTag(error)}`.slice(0, 64) };
      const parsed = RESULT.safeParse(data);
      if (!parsed.success) return { outcome: "retry", code: "privacy_execute_bad_result" };
      if (parsed.data.status === "not_due") {
        const due = parsed.data.due_at ? new Date(parsed.data.due_at) : new Date(ctx.now().getTime() + 60_000);
        return { outcome: "defer", code: "privacy_not_due", retryAt: due };
      }
      log.info({ event: "jobs.privacy_execute.completed", code: parsed.data.status });
      return { outcome: "done" };
    },
  };
}

export const PRIVACY_EXECUTE_HANDLERS = {
  [PRIVACY_EXECUTE_KIND]: createPrivacyExecuteHandler() as JobHandler<unknown>,
};

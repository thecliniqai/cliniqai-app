import "server-only";

import { after } from "next/server";
import { errorTag, log, type LogWord } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * Runs `task` once the answer has gone to the person (Next's `after()`), so nobody waits for it. The server may stop before or during it, so this is
 * only for work that something else repairs: name that repair where you call it. Work that must not be lost is queued inside the request instead
 * (`lib/jobs/enqueue.ts`: a row the job runner sends).
 *
 * The task answers "failed" (or throws) when something it was to do was not done, so the line never says `ok` for work that is still missing; what failed
 * has its own log line.
 *
 * Outside a request (a script, a job, a spec with no Next scope) there is no answer to wait for: the task runs before this returns. The task never
 * throws to the caller: a failure is logged by its tag. One line per task (`request.after`) says what ran after which request and how long it took,
 * because `request.timing` ends with the answer.
 */
export async function runAfterResponse(name: LogWord, task: () => Promise<"done" | "failed">): Promise<void> {
  const requestId = await getRequestId();
  const run = async () => {
    const startedAt = Date.now();
    try {
      const failed = (await task()) === "failed";
      log[failed ? "warn" : "info"]({ event: "request.after", action: name, requestId, durationMs: Date.now() - startedAt, outcome: failed ? "error" : "ok" });
    } catch (err) {
      log.warn({ event: "request.after", action: name, requestId, durationMs: Date.now() - startedAt, outcome: "error", code: errorTag(err) });
    }
  };
  try {
    after(run);
  } catch {
    await run();
  }
}

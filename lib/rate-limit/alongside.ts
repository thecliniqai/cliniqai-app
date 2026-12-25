import "server-only";

import { enforce } from "./limit";
import { RATE_LIMIT_POLICIES, type AppRateLimitPolicyName } from "./policies";

/**
 * A rate limit the person does not wait for: the hit is counted and the read is made at the same time, and the read's answer is handed over only when the
 * limiter has let the request through. The limit is the same (one hit per request, counted in the database, the policy's own `onError`); a refused
 * request gets no data, and its read is aborted.
 *
 * What running both costs is the one read a refused request had started. A caller who goes on after a refusal is counted FIRST again until the window
 * the limiter named is over (kept per server instance), so hammering the route does not turn into reads. `subject` is the caller the policy counts (the
 * session's user id), never request input.
 */
const refusedUntil = new Map<string, number>();
const MAX_REMEMBERED = 5_000;

export type AlongsideResult<T> = { ok: true; value: T } | { ok: false; retryAfterSeconds: number };

export async function readAlongsideLimit<T>(
  client: Parameters<typeof enforce>[0],
  policy: AppRateLimitPolicyName,
  subject: string,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<AlongsideResult<T>> {
  const key = `${policy}:${subject}`;
  const until = refusedUntil.get(key);
  const countFirst = until !== undefined && until > Date.now();
  if (until !== undefined && !countFirst) refusedUntil.delete(key);

  const abort = new AbortController();
  const started = countFirst ? null : read(abort.signal);
  // Its failure is handed over below; after a refusal nobody asks for it.
  started?.catch(() => undefined);

  const decision = await enforce(client, policy);
  if (!decision.ok) {
    abort.abort();
    if (refusedUntil.size >= MAX_REMEMBERED) refusedUntil.clear();
    refusedUntil.set(key, Date.now() + Math.min(decision.retryAfterSeconds, RATE_LIMIT_POLICIES[policy].windowSeconds) * 1000);
    return { ok: false, retryAfterSeconds: decision.retryAfterSeconds };
  }
  return { ok: true, value: await (started ?? read(abort.signal)) };
}

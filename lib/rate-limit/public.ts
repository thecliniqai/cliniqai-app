import "server-only";

import { createPublicClient } from "@/lib/supabase/server";
import { clientIp, enforce, rateLimitedResponse } from "./limit";

/**
 * V2-12A 12A-02 (D-14): the public token routes (`/api/r/[token]`, `/api/reschedule/[token]`, `/api/reports/view`) and
 * their pages (limited in `proxy.ts`) share one bucket per client address, 30 hits a minute (`public.token_ip`). Counted
 * before the token is looked at, so a token guesser is limited whatever it sends. Fail-closed: when the limiter cannot
 * answer, the request is refused as limited. Returns the 429 answer, or null to go on.
 */
export async function limitPublicTokenRequest(request: Request): Promise<Response | null> {
  const decision = await enforce(createPublicClient(), "public.token_ip", clientIp(request.headers));
  return decision.ok ? null : rateLimitedResponse(decision.retryAfterSeconds);
}

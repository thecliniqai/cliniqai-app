/**
 * V2-12A 12A-02 (D-14): the public token PAGES (`/r/<token>`, `/reschedule/<token>`, `/reports/view`) are limited in
 * `proxy.ts`, because only the proxy can answer a page request with a real 429 and `Retry-After` (a page component
 * cannot set its status). Same bucket as their API routes (`public.token_ip`, 30 a minute per client address),
 * fail-closed. No server-only import: the proxy loads it and passes its own cookieless client (P1-34: the proxy is one of
 * the client factories; no session is read or written by the limiter call).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { normaliseRequestPath } from "@/lib/api/enabled";
import { clientIp, enforce, RATE_LIMITED_HEADERS } from "./limit";

const PUBLIC_TOKEN_PAGE_PREFIXES = ["/r/", "/reschedule/", "/reports/", "/s/"] as const;

function underTokenPrefix(path: string): boolean {
  return PUBLIC_TOKEN_PAGE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** A public token page, by its raw or its normalised path (so `/%72/<token>` is counted as `/r/<token>`). */
export function isPublicTokenPagePath(pathname: string): boolean {
  return underTokenPrefix(pathname) || underTokenPrefix(normaliseRequestPath(pathname) ?? "");
}

/** The fixed 429 page: no token, clinic or patient detail; the same bytes for every caller. */
export const RATE_LIMITED_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Too many requests</title>
<style>
body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;
font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1f2937}
main{max-width:480px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;text-align:center}
h1{font-size:1.125rem;margin:0 0 8px}p{font-size:.875rem;line-height:1.5;margin:0;color:#4b5563}
</style>
</head>
<body>
<main data-testid="rate-limited">
<h1>Too many requests</h1>
<p>This link was opened too many times in a short while. Please wait a minute and try again.</p>
</main>
</body>
</html>
`;

export function rateLimitedPage(retryAfterSeconds: number, requestId: string, requestIdHeader: string): NextResponse {
  return new NextResponse(RATE_LIMITED_PAGE_HTML, {
    status: 429,
    headers: {
      ...RATE_LIMITED_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Retry-After": String(retryAfterSeconds),
      [requestIdHeader]: requestId,
    },
  });
}

/** Counts the request against `public.token_ip`; the 429 page when over the limit (or when the limiter cannot answer), else null. */
export async function limitPublicTokenPage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: SupabaseClient<any, any, any>,
  headers: Pick<Headers, "get">,
  requestId: string,
  requestIdHeader: string
): Promise<NextResponse | null> {
  const decision = await enforce(client, "public.token_ip", clientIp(headers));
  return decision.ok ? null : rateLimitedPage(decision.retryAfterSeconds, requestId, requestIdHeader);
}

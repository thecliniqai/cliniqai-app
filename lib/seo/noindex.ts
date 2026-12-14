/**
 * CLQ-20: keep a deployment out of search engines (the demo environment; also usable on staging). One switch,
 * `SITE_NOINDEX=true` (lib/env.ts), drives both signals:
 *   - `X-Robots-Tag: noindex, nofollow, noarchive` on every response (next.config.ts `headers()`, read at build/start);
 *   - `/robots.txt` (app/robots.ts) disallowing everything.
 * Unset or `false`: no header, and `/robots.txt` allows crawling (the same as having no robots.txt).
 *
 * Pure and dependency-free: next.config.ts imports it with a relative path.
 */

export const NOINDEX_HEADER = "X-Robots-Tag";
export const NOINDEX_VALUE = "noindex, nofollow, noarchive";

/** Whether the switch is on in this environment source (only the exact string "true"). */
export function noindexEnabled(source: Record<string, string | undefined>): boolean {
  return source.SITE_NOINDEX === "true";
}

/** The header rule next.config.ts adds when the switch is on (none otherwise). */
export function noindexHeaderRules(enabled: boolean): { source: string; headers: { key: string; value: string }[] }[] {
  return enabled ? [{ source: "/:path*", headers: [{ key: NOINDEX_HEADER, value: NOINDEX_VALUE }] }] : [];
}

/** The robots.txt rules (Next's `MetadataRoute.Robots` shape). */
export function robotsRules(enabled: boolean): { rules: { userAgent: string; allow?: string; disallow?: string }[] } {
  return enabled ? { rules: [{ userAgent: "*", disallow: "/" }] } : { rules: [{ userAgent: "*", allow: "/" }] };
}

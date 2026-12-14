/**
 * CLQ-20: SITE_NOINDEX keeps a deployment (the demo environment) out of search engines: an X-Robots-Tag header on every
 * response and a disallow-all robots.txt. Off (the default), neither is present and robots.txt allows crawling.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "@/app/robots";
import { pageNeedsSession } from "@/lib/auth/public-paths";
import { parseEnv } from "@/lib/env";
import { NOINDEX_HEADER, NOINDEX_VALUE, noindexEnabled } from "@/lib/seo/noindex";
import nextConfig from "@/next.config";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function robotsHeader(): Promise<{ source: string; value: string }[]> {
  const rules = (await nextConfig.headers!()) as { source: string; headers: { key: string; value: string }[] }[];
  return rules.flatMap((r) => r.headers.filter((h) => h.key === NOINDEX_HEADER).map((h) => ({ source: r.source, value: h.value })));
}

describe("SITE_NOINDEX", () => {
  it("on: every response carries X-Robots-Tag noindex and robots.txt disallows everything", async () => {
    vi.stubEnv("SITE_NOINDEX", "true");
    expect(await robotsHeader()).toEqual([{ source: "/:path*", value: NOINDEX_VALUE }]);
    expect(robots()).toEqual({ rules: [{ userAgent: "*", disallow: "/" }] });
  });

  it.each([undefined, "false"])("off (%s): no header, robots.txt allows crawling", async (value) => {
    if (value !== undefined) vi.stubEnv("SITE_NOINDEX", value);
    else vi.stubEnv("SITE_NOINDEX", "");
    expect(await robotsHeader()).toEqual([]);
    expect(robots()).toEqual({ rules: [{ userAgent: "*", allow: "/" }] });
  });

  it("only the exact value true switches it on, and the schema refuses anything but true/false", () => {
    expect(noindexEnabled({ SITE_NOINDEX: "true" })).toBe(true);
    for (const v of ["TRUE", "1", "yes", "", undefined]) expect(noindexEnabled({ SITE_NOINDEX: v })).toBe(false);
    const base = { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "x", APP_ENV: "development" };
    expect(parseEnv({ ...base, SITE_NOINDEX: "true" }).SITE_NOINDEX).toBe(true);
    expect(parseEnv(base).SITE_NOINDEX).toBe(false);
    expect(() => parseEnv({ ...base, SITE_NOINDEX: "yes" })).toThrow(/SITE_NOINDEX/);
  });

  it("robots.txt is reachable signed out (crawlers have no session)", () => {
    expect(pageNeedsSession("/robots.txt")).toBe(false);
    expect(pageNeedsSession("/robots.txt/..%2Fpatients")).toBe(true);
  });
});

import type { MetadataRoute } from "next";
import { serverEnv } from "@/lib/env-server";
import { robotsRules } from "@/lib/seo/noindex";

/**
 * CLQ-20: `/robots.txt`. With `SITE_NOINDEX=true` (the demo environment) every crawler is asked to stay out; the
 * `X-Robots-Tag` header (next.config.ts) covers crawlers that ignore robots.txt. Public by prefix (lib/auth/public-paths.ts).
 */
export default function robots(): MetadataRoute.Robots {
  return robotsRules(serverEnv().SITE_NOINDEX);
}

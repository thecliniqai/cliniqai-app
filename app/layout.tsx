import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { connection } from "next/server";
import { NONCE_HEADER } from "@/lib/security/headers";
import { fontClassNames } from "@/app/fonts/fonts";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { themeColor } from "@/lib/design/tokens";
import "./globals.css";

/**
 * V2-06 06-05 (PWA_STRATEGY §3.1, §4 D-7) and 06-01b (brand, fonts): app-wide metadata. Page titles are static words
 * ("Patients", "Offline"), never a patient's name (the app switcher shows them); the product name is the fixed brand
 * "CliniQ AI" (`PRODUCT_NAME`). The manifest link comes from `app/manifest.ts`; the icons from `app/icon.svg` (the
 * small-mark favicon) and `app/apple-icon.png`. Inter and Manrope load from `app/fonts/` (`next/font/local`).
 */
export const metadata: Metadata = {
  title: { default: PRODUCT_NAME, template: `%s · ${PRODUCT_NAME}` },
  description: "Modern, mobile-first clinic operating system for independent clinics in India",
  appleWebApp: { capable: true, title: PRODUCT_NAME, statusBarStyle: "default" },
};

/** No `maximumScale`/`userScalable`: pinch-zoom is an accessibility requirement (PWA §3.1). */
export const viewport: Viewport = {
  themeColor,
  viewportFit: "cover",
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
  colorScheme: "light",
};

const ZOD_JITLESS = "globalThis.__zod_globalConfig=Object.assign(globalThis.__zod_globalConfig||{},{jitless:true});";

/**
 * V2-14 14-01 (P1-18): every page renders per request, because the nonce CSP (proxy.ts) gives each response its own
 * nonce and Next.js can only put it on the scripts of a page it renders for that request; a prerendered page's scripts
 * would carry no nonce and be blocked. The four pages this changes (`/login`, `/forgot-password`, `/offline`, the 404)
 * read no data.
 */
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  await connection();
  const nonce = (await headers()).get(NONCE_HEADER) ?? undefined;
  return (
    <html lang="en-IN" className={fontClassNames} suppressHydrationWarning>
      <head>
        {/* V2-14 14-01: zod 4 (AI SDK, 12A/12B) probes `new Function("")` when its first object schema is built, and the
            nonce CSP reports that caught probe as a violation. Its documented switch, set before any bundle runs, skips the
            probe and the eval fast path (zod reads `globalThis.__zod_globalConfig` when it loads). */}
        <script nonce={nonce}>{ZOD_JITLESS}</script>
      </head>
      <body className="antialiased" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}

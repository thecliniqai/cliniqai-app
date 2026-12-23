import { randomUUID } from "node:crypto";
import type { NextConfig } from "next";
import { assertDeployEnv, deploymentIdFrom, TEST_CLOCK_TIERS } from "./lib/env";
import { noindexEnabled, noindexHeaderRules } from "./lib/seo/noindex";

// V2-03 03-01 (P1-15): `next build`, `next start` and `next dev` all load this file, so an environment that breaks a
// tier rule (e.g. production without real providers) stops the command here. The error names keys, never values.
assertDeployEnv(process.env);

// V2-06 06-09a (M-OFFLINE): one stamp per build, inlined by the bundler wherever `process.env.CLINICOS_BUILD_STAMP` is
// read (only `buildStamp()` in lib/env-server.ts). `/sw.js` carries it, so each deploy installs a new service worker
// and replaces the precached `/offline`. Vercel's deployment id when present, else a fresh random value per build.
const BUILD_STAMP = (process.env.VERCEL_DEPLOYMENT_ID ?? randomUUID()).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

// V2-06 06-06 (PWA_STRATEGY §3.7, R-21): Next's deployment id, from NEXT_DEPLOYMENT_ID or Vercel's VERCEL_DEPLOYMENT_ID
// (shape checked by assertDeployEnv above). With it Next adds `?dpl=` to static assets, sends `x-deployment-id` and
// writes `data-dpl-id` on `<html>`; `/api/session-status` reports the same value (`deploymentInfo()`), and the open app
// shows "A new version is ready" when they differ. Unset (local dev) → no id, no comparison. Staging is a Vercel Hobby
// project without Skew Protection, so this check is its only skew control. The service-worker stamp above stays per
// build (on Vercel both come from VERCEL_DEPLOYMENT_ID; the e2e lane's fixed NEXT_DEPLOYMENT_ID must not freeze it).
const DEPLOYMENT_ID = deploymentIdFrom(process.env) ?? undefined;

// V2-13b 13B-01 (D-3, T-13B-05): the billing clock override (`TEST_NOW`, lib/billing/clock.ts) is compiled out of every build
// whose tier is not a local one: `testClockCompiledIn()` reads this inlined constant, so a staging or production bundle carries
// `"off" !== "off"` and never reaches the override, whatever the runtime environment holds.
const TEST_CLOCK = (TEST_CLOCK_TIERS as readonly string[]).includes(process.env.APP_ENV ?? "development") ? "on" : "off";

const nextConfig: NextConfig = {
  // V2-14 14-02 (ZAP 10037): no `X-Powered-By: Next.js`.
  poweredByHeader: false,
  // CLQ-43: pdf.js and its canvas (the `/r/<token>` page-1 preview, lib/pdf/rasterize.ts) load their worker, fonts and native binary at run time.
  serverExternalPackages: ["@react-pdf/renderer", "pdfjs-dist", "@napi-rs/canvas"],
  // V2-10 10-05 (F-1): the receipt PDF's embedded font files are read from disk at render time (`lib/pdf/fonts.ts`); every server bundle may render a
  // receipt (the receipt route, Sign & Bill's post-commit receipt, the shared-receipt link), so they are traced into all of them. CLQ-33: the prescription's Noto Sans (.ttf) likewise.
  outputFileTracingIncludes: {
    "/**/*": ["./lib/pdf/fonts/*.woff", "./lib/pdf/fonts/*.ttf"],
    // CLQ-43: what pdf.js reads from disk while drawing a preview (its worker code, the standard fonts React-PDF does not embed, CMaps, the image-decoder
    // wasm and ICC profiles of scanned reports) and the canvas's native binary; none of it is imported statically, so the tracer cannot see it.
    "/api/r/*": [
      "./lib/pdf/rasterize-worker.mjs",
      "./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
      "./node_modules/pdfjs-dist/standard_fonts/**",
      "./node_modules/pdfjs-dist/cmaps/**",
      "./node_modules/pdfjs-dist/wasm/**",
      "./node_modules/pdfjs-dist/iccs/**",
      "./node_modules/@napi-rs/canvas/**",
      "./node_modules/@napi-rs/canvas-linux-x64-gnu/**",
    ],
  },
  deploymentId: DEPLOYMENT_ID,
  // With a deploymentId Next uses one constant BUILD_ID for every build; null keeps Next's random id per build, which
  // the e2e lane's stale-build guard compares (`.next/BUILD_ID` vs `e2e-build-stamp.json`, RL-16).
  generateBuildId: async () => null,
  env: { CLINICOS_BUILD_STAMP: BUILD_STAMP, CLINICOS_TEST_CLOCK: TEST_CLOCK },
  // V2-09b 09B-05 (P1-24, R-16) and 09B-06a (ruling R-U): a report is uploaded through the `uploadLabDocument` server action. Next's default body limit
  // for server actions is 1 MB, so a phone photo of a report failed before the action ran. Production runs on Vercel, which refuses bodies over 4.5 MB,
  // so the limit is 4 MB and so is the file limit (features/labs/utils.ts). The limit applies to every action (Next has no per-action setting) and the
  // body is read before an action authenticates, so `proxy.ts` refuses (413) any non-GET body over 1 MB, or of unknown length, unless the caller is
  // signed in and posts to a page that hosts the upload (`/consultation/`, `/patients/`). Larger uploads need a direct-to-Storage upload (PO decision).
  experimental: { serverActions: { bodySizeLimit: "4mb" } },
  // V2-08 08-02 (R-13): registration is the `?new=1` sheet; the retired v1 page's address still lands on it. 08-03b (R-14):
  // the queue and the cabin are modes of Today (`/` redirects from its page, so the dashboard layout still signs a visitor in
  // first); 08-04b: `/calendar` is the Schedule (`?date` carries over; the v1 booking drawers are gone).
  async redirects() {
    return [
      { source: "/patients/new", destination: "/patients?new=1", permanent: true },
      { source: "/queue", destination: "/today", permanent: true },
      { source: "/cabin", destination: "/today?mode=doctor", permanent: true },
      { source: "/calendar", destination: "/schedule", permanent: true },
      // V2-11 11-03 (D-15): settings follow the IA (`/settings/{clinic,team,schedules,plan,integrations}`); the old addresses answer 308.
      { source: "/staff", destination: "/settings/team", permanent: true },
      { source: "/settings/billing", destination: "/settings/plan", permanent: true },
      { source: "/settings/developer", destination: "/settings/integrations", permanent: true },
      { source: "/settings", destination: "/settings/clinic", permanent: false },
    ];
  },
  // V2-06 06-05 (PWA_STRATEGY §3.7, §5; T-06-05): the service worker script is never cached by the browser or a proxy,
  // so a fixed or kill-switch worker reaches every device on its next check, and it may only run same-origin script.
  // V2-14 14-01 (P1-18): the page CSP (nonce per request, with `worker-src`/`manifest-src 'self'`) and the per-route
  // headers are set by proxy.ts (lib/security/headers.ts); this file keeps the static ones for every path, static assets
  // included: HSTS (two years, subdomains, preload-ready; browsers ignore it over plain http, so the loopback e2e server
  // is unaffected) and nosniff.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      // Review L7: route handlers (the receipt, Rx and export PDFs) may be framed by the app itself only.
      { source: "/api/:path*", headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }] },
      {
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
        ],
      },
      // V2-13b 13B-06 (SUB §14.5 step 1): a UAT invite link carries its code as `?code=`; the onboarding pages never send their
      // address (and so the code) to another origin. Request logging records route patterns only (proxy.ts), never query strings.
      {
        source: "/onboarding/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // 13B-08b (ADV-10): the login page is where a signed-out invite link lands first.
      {
        source: "/login",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      // CLQ-20: SITE_NOINDEX=true (the demo environment) adds X-Robots-Tag: noindex to every response.
      ...noindexHeaderRules(noindexEnabled(process.env)),
    ];
  },
};

export default nextConfig;

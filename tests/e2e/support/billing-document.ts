import type { Page, Response } from "@playwright/test";
import { expect } from "../fixtures";

/**
 * Billing pages must run in their own document (lib/security/billing-document.ts): the Razorpay checkout needs the
 * billing page's CSP (`frame-src`/`connect-src` Razorpay), COOP and Permissions-Policy, which a soft navigation from a
 * non-billing page would not bring. Helpers for the e2e proof; nothing here reaches Razorpay (the probe requests are
 * fulfilled locally, and the loopback network block stays on for everything else).
 */

const PROBE_FRAME = "https://api.razorpay.com/e2e-billing-document-probe";
const PROBE_CONNECT = "https://lumberjack.razorpay.com/v1/track?e2e=billing-document-probe";
export const SOFT_MARKER = "__e2eSoftNavMarker";

/** Marks the current document, so a later check can tell whether the browser loaded a new one. */
export async function markDocument(page: Page): Promise<void> {
  await page.evaluate((key) => {
    (window as unknown as Record<string, unknown>)[key] = true;
  }, SOFT_MARKER);
}

/** Resolves with the document response of `pathname` (the full page load the soft navigation must turn into). */
export function documentResponse(page: Page, pathname: string): Promise<Response> {
  return page.waitForResponse(
    (r) => r.request().resourceType() === "document" && new URL(r.url()).pathname === pathname && r.request().method() === "GET",
    { timeout: 30_000 },
  );
}

/**
 * The page shown is `pathname` in a document loaded on `pathname` (not the one marked before the navigation), and that
 * document's CSP lets the Razorpay checkout frame and its tracker connect: a frame to api.razorpay.com and a fetch to
 * lumberjack.razorpay.com raise no `securitypolicyviolation`.
 */
export async function expectBillingDocument(page: Page, pathname: string): Promise<void> {
  // Polled: right after the click the old document may still be shown, or the new one may be committing.
  const documentState = () =>
    page
      .evaluate(
        ([key]) => ({
          shown: location.pathname,
          // false: the marker set on the previous document is gone, so this is a new document.
          marked: (window as unknown as Record<string, unknown>)[key] === true,
          loadedOn: new URL((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).name).pathname,
        }),
        [SOFT_MARKER],
      )
      .catch(() => null);
  await expect
    .poll(documentState, { message: "the billing page runs in a new document loaded on the billing page", timeout: 30_000 })
    .toEqual({ shown: pathname, marked: false, loadedOn: pathname });

  // Served locally: the probes never leave the machine.
  await page.route(PROBE_FRAME, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>probe</title>" }));
  await page.route(PROBE_CONNECT, (route) => route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } }));
  const violations = await page.evaluate(
    async ([frameUrl, connectUrl]) => {
      const seen: string[] = [];
      const onViolation = (e: SecurityPolicyViolationEvent) => {
        if (e.blockedURI.includes("razorpay.com")) seen.push(`${e.effectiveDirective} ${e.blockedURI}`);
      };
      document.addEventListener("securitypolicyviolation", onViolation);
      const frame = document.createElement("iframe");
      frame.title = "csp probe";
      frame.src = frameUrl;
      const loaded = new Promise<void>((resolve) => {
        frame.addEventListener("load", () => resolve(), { once: true });
        setTimeout(resolve, 5_000);
      });
      document.body.appendChild(frame);
      await loaded;
      try {
        await fetch(connectUrl, { method: "GET", mode: "cors", credentials: "omit" });
      } catch {
        // A refused connect also raises the violation event, recorded above.
      }
      // Violation events are dispatched asynchronously.
      await new Promise((r) => setTimeout(r, 300));
      frame.remove();
      document.removeEventListener("securitypolicyviolation", onViolation);
      return seen;
    },
    [PROBE_FRAME, PROBE_CONNECT],
  );
  expect(violations, "the billing document's CSP allows the Razorpay frame and connect").toEqual([]);
}

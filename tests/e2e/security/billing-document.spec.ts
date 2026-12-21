/**
 * Billing pages load their own document (lib/security/billing-document.ts). CSP, COOP and Permissions-Policy are fixed
 * when a document loads, so a client-side navigation from a non-billing page into a billing page used to keep the
 * non-billing policy, and the browser blocked the Razorpay checkout frame (`frame-src`) and its tracker (`connect-src`)
 * on staging. Each test soft-navigates into a billing page the way the app does and checks the page ends up in a new
 * document served with the billing headers, whose CSP lets a Razorpay frame and fetch through.
 *
 * Fails-without: without the proxy's non-RSC answer (and the client backstop), the billing page renders inside the
 * marked document, its navigation entry is the previous page, and the probe frame raises a `frame-src` violation.
 * Synthetic data only; nothing reaches Razorpay (the probes are fulfilled locally).
 */
import { expect, test } from "../fixtures";
import { accessRunUser, readRunData, runPassword, storageStatePath } from "../support/run-data";
import { awaitHydrated } from "../support/hydrated";
import { documentResponse, expectBillingDocument, markDocument } from "../support/billing-document";

function expectBillingHeaders(headers: Record<string, string>): void {
  const csp = headers["content-security-policy"] ?? "";
  expect(csp).toMatch(/frame-src [^;]*https:\/\/api\.razorpay\.com/);
  expect(csp).toMatch(/connect-src [^;]*https:\/\/lumberjack\.razorpay\.com/);
  expect(headers["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
  expect(headers["permissions-policy"]).toContain('payment=(self "https://api.razorpay.com")');
}

test.describe("owner", () => {
  test.use({ storageState: storageStatePath("owner") });

  test("a settings tab link into /settings/plan loads the billing document", async ({ page }) => {
    await page.goto("/settings/clinic");
    const tabs = page.getByRole("navigation", { name: "Settings" });
    await awaitHydrated(page, "nav[aria-label=Settings] a");
    await markDocument(page);

    const loaded = documentResponse(page, "/settings/plan");
    await tabs.getByRole("link", { name: "Plan & billing" }).click();
    expectBillingHeaders((await loaded).headers());
    await expect(page.getByTestId("billing-settings")).toBeVisible();
    await expectBillingDocument(page, "/settings/plan");
  });

  test("moving on to a non-billing page stays a client-side navigation", async ({ page }) => {
    await page.goto("/settings/plan");
    await awaitHydrated(page, "nav[aria-label=Settings] a");
    await markDocument(page);
    await page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Clinic", exact: true }).click();
    await page.waitForURL((u) => u.pathname === "/settings/clinic");
    expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__e2eSoftNavMarker)).toBe(true);
  });
});

test.describe("onboarding owner", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("sign-in → /today → server redirect to /onboarding/billing loads the billing document", async ({ page }) => {
    const user = accessRunUser(readRunData(), "onboarding-owner");
    await page.goto("/login");
    await awaitHydrated(page, "form");
    await markDocument(page);
    await page.getByLabel(/^Email/).fill(user.email);
    await page.getByLabel(/^Password/).fill(runPassword());

    const loaded = documentResponse(page, "/onboarding/billing");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    expectBillingHeaders((await loaded).headers());
    await expect(page.getByRole("main")).toBeVisible();
    await expectBillingDocument(page, "/onboarding/billing");
  });
});

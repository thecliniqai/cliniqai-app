/**
 * CLQ-24 (PO decision D2; roadmap SUB-10): the public legal pages Razorpay KYC checks.
 *
 * - Signed out (no cookies), each of `/legal`, `/legal/terms`, `/legal/privacy`, `/legal/refunds`, `/legal/shipping` and
 *   `/legal/contact` answers 200 without a redirect to /login, sets no cookie, carries the page security headers (nonce CSP,
 *   frame-deny, nosniff), shows its one `h1`, the single "Last updated" date and the legal footer.
 * - The contact page names the legal entity, the registered address, the support and grievance aliases, the support phone and the Grievance Officer.
 * - Sign in, sign up and password reset show the legal footer; sign up links the Terms (in the checkbox label) and the Privacy
 *   Policy (in the DPDP notice), both opening in a new tab so the typed form is kept.
 * - axe (0 serious or critical, M0 tags) and no horizontal scroll at 320, 360, 820 and 1280 px on desktop Chromium, at the device's
 *   own width on Pixel 7 (tests/e2e/public/support.ts). The signup new-tab test is @golden, so iPhone 15 (WebKit) runs it too.
 * - Settings → Legal (owner) lists the five pages and the account menu links it.
 */
import { expect, test } from "../fixtures";
import { storageStatePath } from "../support/run-data";
import { expectPublicHeaders, expectPublicPageClean, widthsFor } from "./support";

const PAGES = [
  { path: "/legal", h1: "Legal" },
  { path: "/legal/terms", h1: "Terms of Service" },
  { path: "/legal/privacy", h1: "Privacy Policy" },
  { path: "/legal/refunds", h1: "Refund & Cancellation Policy" },
  { path: "/legal/shipping", h1: "Shipping & Delivery Policy" },
  { path: "/legal/contact", h1: "Contact us" },
] as const;

const FOOTER_LINKS = ["Terms of Service", "Privacy Policy", "Refund & Cancellation", "Shipping & Delivery", "Contact us"];

test.describe("signed out", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const { path } of PAGES) {
    test(`${path} answers 200 signed out with the page security headers and no cookie`, async ({ request }) => {
      // 200 without a redirect, no-store, no Set-Cookie (the public-page helper), then the page security headers.
      await expectPublicHeaders(request, path);
      const res = await request.get(path, { maxRedirects: 0 });
      const headers = res.headers();
      expect(headers["content-security-policy"]).toMatch(/script-src[^;]*'nonce-[^']+'/);
      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
    });
  }

  for (const { path, h1 } of PAGES) {
    test(`${path} renders its heading, the last-updated date and the legal footer; axe clean, no horizontal scroll`, async ({ page }, testInfo) => {
      for (const size of widthsFor(testInfo.project.name)) {
        if (size) await page.setViewportSize(size);
        await page.goto(path);
        await expect(page).toHaveURL(new RegExp(`${path.replace(/\//g, "\\/")}$`));
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(h1);
        await expect(page.getByTestId("legal-last-updated")).toHaveText(/^Last updated: \d{1,2} [A-Z][a-z]{2} \d{4}$/);
        const footer = page.getByRole("navigation", { name: "Legal" });
        for (const name of FOOTER_LINKS) await expect(footer.getByRole("link", { name, exact: true })).toBeVisible();
        await expectPublicPageClean(page, testInfo, path);
      }
    });
  }

  test("the contact page names the company, its address, the email aliases, the support phone and the Grievance Officer", async ({ page }) => {
    await page.goto("/legal/contact");
    const main = page.getByRole("main");
    await expect(main).toContainText("Samar AI Solutions Private Limited");
    await expect(main).toContainText("Pune 411057, Maharashtra, India");
    await expect(main.getByRole("link", { name: "support@thecliniqai.com" })).toHaveAttribute("href", "mailto:support@thecliniqai.com");
    await expect(main.getByRole("link", { name: "grievance@thecliniqai.com" })).toHaveAttribute("href", "mailto:grievance@thecliniqai.com");
    await expect(main).toContainText("Amol Karkhanis");
    await expect(main.getByRole("link", { name: "+91 79725 79897" })).toHaveAttribute("href", "tel:+917972579897");
    await expect(main.locator('[data-placeholder="phone"]')).toHaveCount(0);
  });

  for (const path of ["/login", "/signup", "/forgot-password"]) {
    test(`${path} shows the legal footer`, async ({ page }) => {
      await page.goto(path);
      const footer = page.getByRole("navigation", { name: "Legal" });
      await expect(footer.getByRole("link", { name: "Terms of Service", exact: true })).toHaveAttribute("href", "/legal/terms");
      await expect(footer.getByRole("link", { name: "Privacy Policy", exact: true })).toHaveAttribute("href", "/legal/privacy");
      await expect(footer.getByRole("link", { name: "Refund & Cancellation", exact: true })).toHaveAttribute("href", "/legal/refunds");
      await expect(footer.getByRole("link", { name: "Contact us", exact: true })).toHaveAttribute("href", "/legal/contact");
    });
  }

  test("sign up links the Terms in the consent checkbox and the Privacy Policy in the notice, in a new tab @golden", async ({ page, context }) => {
    await page.goto("/signup");
    const terms = page.getByTestId("signup-terms-link");
    await expect(terms).toHaveAttribute("href", "/legal/terms");
    await expect(terms).toHaveAttribute("target", "_blank");
    await expect(page.getByRole("checkbox", { name: /Terms of Service/ })).not.toBeChecked();
    const privacy = page.getByTestId("signup-privacy-notice").getByRole("link", { name: /Privacy Policy/ });
    await expect(privacy).toHaveAttribute("href", "/legal/privacy");
    await expect(privacy).toHaveAttribute("target", "_blank");

    // Following the Terms link opens the public page in a new tab and leaves the form (and its checkbox) as it was.
    const [tab] = await Promise.all([context.waitForEvent("page"), terms.click()]);
    await tab.waitForLoadState();
    await expect(tab.getByRole("heading", { level: 1 })).toHaveText("Terms of Service");
    await tab.close();
    await expect(page).toHaveURL(/\/signup$/);
    await expect(page.getByRole("checkbox", { name: /Terms of Service/ })).not.toBeChecked();
  });
});

test.describe("settings", () => {
  test.use({ storageState: storageStatePath("owner") });

  test("Settings → Legal lists the five public pages", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chrome", "one settings page: desktop-chrome only");
    await page.goto("/settings/legal");
    await expect(page.getByRole("heading", { level: 1, name: "Legal" })).toBeVisible();
    const list = page.getByTestId("settings-legal");
    for (const [name, href] of [
      ["Terms of Service", "/legal/terms"],
      ["Privacy Policy", "/legal/privacy"],
      ["Refund & Cancellation", "/legal/refunds"],
      ["Shipping & Delivery", "/legal/shipping"],
      ["Contact us", "/legal/contact"],
    ] as const) {
      await expect(list.getByRole("link", { name, exact: true })).toHaveAttribute("href", href);
    }
    await expect(page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Legal" })).toBeVisible();
  });

  test("the account menu links Settings → Legal", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chrome", "one shell check: desktop-chrome only");
    await page.goto("/today");
    await page.getByRole("button", { name: /^Account menu/ }).click();
    await page.getByRole("menuitem", { name: "Legal" }).click();
    await expect(page).toHaveURL(/\/settings\/legal$/);
    await expect(page.getByTestId("settings-legal")).toBeVisible();
  });
});

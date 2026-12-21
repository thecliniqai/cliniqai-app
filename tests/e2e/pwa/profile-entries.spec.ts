/**
 * Profile > App and the user menu's "Check for updates" (V2-11 11-05; PWA_STRATEGY :473, the 06 hand-off).
 * - /profile shows "Check for updates" with the running version; with no new deployment it toasts "You're on the latest version"; when
 *   `/api/session-status` reports another deployment the same button shows the update toast ("A new version is ready"), never "latest";
 * - on an iPhone (Safari user agent with touch points) /profile shows "Install app" (the iOS path) and it opens the three-step install sheet;
 *   on desktop Chromium with no captured install prompt there is no install entry;
 * - the account menu's "Check for updates" (desktop) answers with the same toast;
 * - the App section is axe clean (0 serious/critical) at 360, 820 and 1280 px.
 * desktop-chrome and pixel-7 for the Profile cases; the menu and axe cases on desktop Chromium. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { E2E_DEPLOYMENT_ID } from "../../setup/test-env";
import { storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";

test.use({ storageState: storageStatePath("receptionist") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const region = (page: Page) => page.locator('section[aria-live][aria-label^="Notifications"]');
const app = (page: Page) => page.locator("[data-profile-app]");

/** Opens a page and waits for the shell's first session-status answer (a check while it is in flight is skipped). */
async function openAndSettle(page: Page, path: string): Promise<void> {
  const first = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/session-status");
  await page.goto(path);
  await first;
  await page.waitForTimeout(100);
}

async function reportNewDeployment(page: Page): Promise<void> {
  await page.route("**/api/session-status", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, deploymentId: "e2e-next-deployment" } });
  });
}

test("Profile > Check for updates: the version, 'latest' with no new deployment, the update toast when there is one", async ({ page }) => {
  await openAndSettle(page, "/profile");
  const check = app(page).getByRole("button", { name: "Check for updates" });
  await expect(check).toBeVisible();
  await expect(app(page).locator("[data-app-version]")).toHaveText(`Version ${E2E_DEPLOYMENT_ID}`);
  // No install path on this browser (no captured prompt, not iOS): no install entry.
  await expect(app(page).locator("[data-install-entry]")).toHaveCount(0);

  await check.click();
  await expect(region(page).getByRole("status").filter({ hasText: "You're on the latest version" })).toBeVisible();
  await expect(region(page).locator("[data-update-toast]")).toHaveCount(0);

  await reportNewDeployment(page);
  await check.click();
  await expect(region(page).locator("[data-update-toast]").getByText("A new version is ready")).toBeVisible();
  expect(new URL(page.url()).pathname, "nothing reloads by itself on the profile").toBe("/profile");
});

test.describe("on an iPhone", () => {
  test.use({ userAgent: IPHONE_UA });

  test("Profile > Install app opens the iOS three-step sheet", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "maxTouchPoints", { configurable: true, get: () => 5 });
    });
    await openAndSettle(page, "/profile");
    const install = app(page).getByRole("button", { name: "Install app" });
    await expect(install).toHaveAttribute("data-install-entry", "ios-sheet");
    await install.click();
    await expect(page.getByRole("dialog", { name: "Install CliniQ AI on this device" })).toBeVisible();
  });
});

test("the account menu's Check for updates answers with the toast (desktop)", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the desktop entry; the More sheet covers phones (shell/toasts.spec.ts)");
  await openAndSettle(page, "/today");
  await page.getByRole("button", { name: /^Account menu/ }).click();
  await page.getByRole("menu").getByRole("menuitem", { name: "Check for updates" }).click();
  await expect(region(page).getByRole("status").filter({ hasText: "You're on the latest version" })).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("the Profile App section is axe clean at 360, 820 and 1280 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "axe at three widths runs on desktop Chromium");
  for (const size of [
    { width: 360, height: 780 },
    { width: 820, height: 1180 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(size);
    await openAndSettle(page, "/profile");
    await expect(app(page)).toBeVisible();
    await settleAnimations(page);
    const result = await new AxeBuilder({ page }).withTags(TAGS).include("[data-profile-app]").analyze();
    expect(
      result.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id),
      `axe at ${size.width}px`,
    ).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
});

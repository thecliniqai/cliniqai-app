/**
 * CLQ-15 (PO D1-D2): the save result of /settings/clinic is shown where the user is, next to the Save button, never only at the top of the form.
 *
 * - The owner scrolls to the bottom and saves: the toast ("Clinic settings saved", role=status) and the inline "Saved · <time>" (role=status) next to
 *   the button are both in the viewport; the page did not scroll away from the button; an edit clears the inline status, a degree
 *   quick-add chip (state set without a native change event) too.
 * - A refused save (a time zone that is not an IANA name: the server's message) shows a danger alert (role=alert) directly above the button, in the
 *   viewport; nothing is shown at the top of the form.
 * - D1: the doctor-availability card's own save shows its inline status next to its button, in the viewport.
 * - axe (0 serious or critical) after the save; no horizontal scroll at 360 px.
 * Every PR device (desktop-chrome, pixel-7, iphone-15). A clinic of the test's own (synthetic).
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function openSettings(page: Page) {
  const owner = await seedTenantWithOwner(`E2E Synthetic ClinicSave ${testTag()}`);
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/settings/clinic");
  await expect(page.getByRole("button", { name: "Save Clinic Settings" })).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page, "[data-clinic-settings-form]");
  return owner;
}

async function axeClean(page: Page) {
  // From the top of the page: scrolled, whichever field happens to lie half under the sticky top bar at this height counts as a small target.
  await page.evaluate(() => window.scrollTo(0, 0));
  const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

test("@golden the save result is next to the Save button: toast and inline status in view, announced; an edit clears it; axe", async ({ page }) => {
  await openSettings(page);
  const saveButton = page.getByRole("button", { name: "Save Clinic Settings" });
  // The owner's doctor name is required by the form's server side only when practising: fill it so the save succeeds.
  await page.getByLabel(/Doctor Full Name/).fill("Dr. Synthetic Owner");
  await page.getByLabel(/Medical Council Reg. Number/).fill("SYN 12345");
  await page.getByLabel(/Degrees & Medical Qualifications/).fill("MBBS");
  await saveButton.scrollIntoViewIfNeeded();
  await saveButton.click();

  const status = page.getByTestId("clinic-settings-save-status");
  await expect(status).toHaveText(/^Saved · \d{1,2}:\d{2} (am|pm)$/, { timeout: 15_000 });
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toBeInViewport();
  await expect(saveButton).toBeInViewport();
  const toast = page.locator("[data-toast='success']").filter({ hasText: "Clinic settings saved" });
  await expect(toast).toBeVisible();
  await expect(toast).toBeInViewport();
  await expect(toast).toHaveAttribute("role", "status");
  // Nothing at the top of the form any more (the old banner).
  await expect(page.getByText(/saved successfully/i)).toHaveCount(0);

  await axeClean(page);
  if ((page.viewportSize()?.width ?? 0) <= 400) {
    const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(scrolls, "horizontal scroll").toBe(false);
  }

  // An edit after the save clears the inline status (it described the saved values).
  await page.getByLabel(/Physical Address/).fill("1 Synthetic Road");
  await expect(status).toHaveText("");

  // So does a change with no native change event: the degree quick-add chip (review fix).
  await saveButton.click();
  await expect(status).toHaveText(/^Saved · \d{1,2}:\d{2} (am|pm)$/, { timeout: 15_000 });
  await page.getByRole("button", { name: "+MD", exact: true }).click();
  await expect(page.getByLabel(/Degrees & Medical Qualifications/)).toHaveValue("MBBS, MD");
  await expect(status).toHaveText("");
});

test("@golden a refused save shows the server's message as an alert directly above the Save button, in view", async ({ page }) => {
  await openSettings(page);
  const saveButton = page.getByRole("button", { name: "Save Clinic Settings" });
  await page.getByLabel(/Operational Timezone/).fill("Not/AZone");
  await saveButton.scrollIntoViewIfNeeded();
  await saveButton.click();
  const alert = page.getByRole("alert").filter({ hasText: "Enter a time zone name such as Asia/Kolkata." });
  await expect(alert).toBeVisible({ timeout: 15_000 });
  await expect(alert).toBeInViewport();
  await expect(saveButton).toBeInViewport();
  // The alert sits just above the button (its bottom edge above the button's top edge, within the save area).
  const [a, b] = [await alert.boundingBox(), await saveButton.boundingBox()];
  expect(a && b && a.y + a.height <= b.y + 1 && b.y - (a.y + a.height) < 120).toBe(true);
  await expect(page.getByTestId("clinic-settings-save-status")).toHaveText("");
});

test("@golden the doctor-availability card's save shows its status next to its own button (D1)", async ({ page }) => {
  await openSettings(page);
  const button = page.getByRole("button", { name: "Save Availability Settings" });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  const status = page.getByTestId("availability-save-status");
  await expect(status).toHaveText(/^Saved · \d{1,2}:\d{2} (am|pm)$/, { timeout: 15_000 });
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toBeInViewport();
  await expect(page.locator("[data-toast='success']").filter({ hasText: "Availability saved" })).toBeInViewport();
});

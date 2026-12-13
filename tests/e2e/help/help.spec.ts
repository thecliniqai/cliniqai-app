/**
 * In-app help (V2-15 15-06, D-10; roadmap §17.1 "Product and operations"): `/help`.
 * - Per role (owner, admin, doctor, receptionist, nurse): the page shows that role's quick guide and no other role's guide, the support e-mail and
 *   phone, and the UAT feedback link, each read from `platform_settings` through `public.help_support()` (000206).
 * - The Help entry is in every role's navigation (sidebar on desktop; the More sheet on a phone) and opens the page.
 * - axe clean (0 serious or critical) at 360, 820 and 1280 px, and no horizontal scroll, for every role (desktop Chromium resized).
 * The support fields are global: every test writes the same synthetic values first (never cleared, so a parallel project never sees them change).
 * Every PR device for the content; axe on desktop-chrome. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { psql } from "../../helpers/sql";
import { ROLES, storageStatePath, type E2eRole } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { primaryNav } from "../shell/support/shell";

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const SUPPORT_EMAIL = "uat-support@example.test";
const SUPPORT_PHONE = "+919000001506";
const FEEDBACK_URL = "https://wa.me/919000001506";

const GUIDE: Record<E2eRole, { id: string; heading: string }> = {
  owner: { id: "owner", heading: "Quick guide: Owner and admin" },
  admin: { id: "owner", heading: "Quick guide: Owner and admin" },
  doctor: { id: "doctor", heading: "Quick guide: Doctor" },
  receptionist: { id: "receptionist", heading: "Quick guide: Receptionist" },
  nurse: { id: "nurse", heading: "Quick guide: Nurse" },
};
const ALL_GUIDE_IDS = ["owner", "doctor", "receptionist", "nurse"];

const setSupport = () =>
  psql(
    `update public.platform_settings set support_email = '${SUPPORT_EMAIL}', support_phone = '${SUPPORT_PHONE}', ` +
      `uat_feedback_url = '${FEEDBACK_URL}' where id`,
  );

test.beforeEach(() => {
  setSupport();
});

async function openHelp(page: Page): Promise<void> {
  const response = await page.goto("/help");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Help" })).toBeVisible();
}

for (const role of ROLES) {
  test.describe(`${role}`, () => {
    test.use({ storageState: storageStatePath(role) });

    test(`/help shows the ${role}'s guide, the support contact and the feedback link from settings`, async ({ page }) => {
      await openHelp(page);
      const main = page.getByRole("main");
      await expect(main.getByRole("heading", { level: 2, name: GUIDE[role].heading })).toBeVisible();
      expect(await main.locator("[data-help-guide]").evaluateAll((els) => els.map((e) => e.getAttribute("data-help-guide")))).toEqual([
        GUIDE[role].id,
      ]);
      for (const other of ALL_GUIDE_IDS.filter((g) => g !== GUIDE[role].id)) {
        await expect(main.locator(`[data-help-guide="${other}"]`)).toHaveCount(0);
      }

      const support = main.locator("[data-testid=help-support]");
      await expect(support.getByRole("link", { name: SUPPORT_EMAIL })).toHaveAttribute("href", `mailto:${SUPPORT_EMAIL}`);
      await expect(support.getByRole("link", { name: "+91 90000 01506" })).toHaveAttribute("href", `tel:${SUPPORT_PHONE}`);
      const feedback = support.getByRole("link", { name: /Send feedback on WhatsApp/ });
      await expect(feedback).toHaveAttribute("href", FEEDBACK_URL);
      await expect(feedback).toHaveAttribute("target", "_blank");
      await expect(feedback).toHaveAttribute("rel", "noopener noreferrer");
    });

    test(`the ${role}'s navigation offers Help and it opens the page`, async ({ page }) => {
      await page.goto("/today");
      if ((page.viewportSize()?.width ?? 1280) < 768) {
        // A phone: Help is a secondary destination, so it sits in the More sheet.
        await primaryNav(page).getByRole("button", { name: "More" }).click();
        const sheet = page.getByRole("dialog", { name: "More" });
        await sheet.getByRole("navigation", { name: "More" }).getByRole("link", { name: "Help", exact: true }).click();
      } else {
        await primaryNav(page).getByRole("link", { name: "Help", exact: true }).click();
      }
      await expect(page).toHaveURL(/\/help$/);
      await expect(page.getByRole("heading", { level: 1, name: "Help" })).toBeVisible();
    });

    test(`/help is axe clean with no horizontal scroll at 360, 820 and 1280 px (${role})`, async ({ page }, testInfo) => {
      test.skip(testInfo.project.name !== "desktop-chrome", "axe at three widths runs on desktop Chromium");
      for (const size of [
        { width: 360, height: 780 },
        { width: 820, height: 1180 },
        { width: 1280, height: 800 },
      ]) {
        await page.setViewportSize(size);
        await openHelp(page);
        await settleAnimations(page);
        const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        expect(
          result.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id),
          `axe at ${size.width}px`,
        ).toEqual([]);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
          `no horizontal scroll at ${size.width}px`,
        ).toBe(true);
      }
    });
  });
}

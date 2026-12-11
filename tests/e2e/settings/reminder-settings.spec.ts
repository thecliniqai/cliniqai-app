/**
 * V2-12A 12A-04 (D-7, D-8, PO-8): the "Appointment reminders" card on the clinic settings page (owner).
 *
 * - The owner sets the reminder windows to 12 h and 3 h: the save confirms and tenant_messaging_config holds {12,3} with reminders on;
 *   two equal windows are refused with the field message and nothing changes; switching reminders off is stored.
 * - D-8 / CLQ-16: at the month's appointment-reminder limit the owner sees the "limit is reached" notice on the card (skipped, not paused).
 * - axe (0 serious or critical) on the card at 360, 820 and 1280 px, no horizontal scroll at 360 px.
 * Desktop-chrome only (one clinic setting; the device does not matter). The clinic's messaging row is put back afterwards.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { readRunData, storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { psql } from "../../helpers/sql";

test.use({ storageState: storageStatePath("owner") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WIDTHS = [360, 820, 1280];
const CARD = "[data-reminder-settings]";

let tenantId: string;
let saved: string[] = [];

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "one clinic setting: desktop-chrome only");
  tenantId = readRunData().tenantA.id;
  saved = psql(
    `select reminders_enabled || '|' || array_to_string(reminder_windows_h, ',') || '|' || monthly_quota ` +
      `from public.tenant_messaging_config where tenant_id = '${tenantId}'`
  );
});

test.afterEach(() => {
  if (!tenantId) return;
  if (saved.length === 0) {
    psql(`delete from public.tenant_messaging_config where tenant_id = '${tenantId}'`);
  } else {
    const [enabled, windows, quota] = saved[0].split("|");
    psql(
      `update public.tenant_messaging_config set reminders_enabled = ${enabled === "t"}, reminder_windows_h = '{${windows}}', ` +
        `monthly_quota = ${Number(quota)} where tenant_id = '${tenantId}'`
    );
  }
});

function stored(): string[] {
  return psql(
    `select reminders_enabled || '|' || array_to_string(reminder_windows_h, ',') from public.tenant_messaging_config where tenant_id = '${tenantId}'`
  );
}

async function axeClean(page: Page) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await settleAnimations(page);
    const axe = await new AxeBuilder({ page }).include(CARD).withTags(TAGS).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${width}:${v.id}`)).toEqual([]);
    if (width === 360) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, "horizontal scroll at 360px").toBe(false);
    }
  }
}

test("the owner sets the reminder windows and the switch; equal windows are refused; axe at 360/820/1280", async ({ page }) => {
  await page.goto("/settings/clinic");
  const card = page.locator(CARD);
  await expect(card.getByRole("heading", { name: "Appointment reminders" })).toBeVisible({ timeout: 20_000 });
  const first = card.getByLabel("First reminder (hours before)");
  const second = card.getByLabel("Second reminder (hours before, optional)");
  await expect(first).toHaveValue("24");
  await expect(second).toHaveValue("2");

  await first.fill("12");
  await second.fill("3");
  await card.getByRole("button", { name: "Save reminder settings" }).click();
  await expect(card.getByText("Saved. New reminders follow these settings.")).toBeVisible();
  expect(stored()).toEqual(["true|12,3"]);

  await second.fill("12");
  await card.getByRole("button", { name: "Save reminder settings" }).click();
  await expect(card.getByText("The two reminders need different times.").first()).toBeVisible();
  expect(stored()).toEqual(["true|12,3"]);

  await second.fill("3");
  await card.getByRole("checkbox", { name: "Send appointment reminders" }).click();
  await card.getByRole("button", { name: "Save reminder settings" }).click();
  await expect(card.getByText("Saved. New reminders follow these settings.")).toBeVisible();
  expect(stored()).toEqual(["false|12,3"]);

  await axeClean(page);
});

test("D-8 / CLQ-16: at the month's reminder limit the owner sees the skipped-reminders notice", async ({ page }) => {
  psql(
    `insert into public.tenant_messaging_config (tenant_id, monthly_quota) values ('${tenantId}', 0) ` +
      `on conflict (tenant_id) do update set monthly_quota = 0`
  );
  await page.goto("/settings/clinic");
  const card = page.locator(CARD);
  await expect(card.getByText("This month's appointment reminder limit (0) is reached. Reminders that come due are skipped until next month and are not sent later.", { exact: false })).toBeVisible({
    timeout: 20_000,
  });
  await axeClean(page);
});

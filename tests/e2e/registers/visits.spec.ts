/**
 * The clinic visits register (V2-11 11-01, D-1, D-2): 52 visits today in a clinic of the test's own (51 completed, 1 waiting); page 1 has 50 rows, Next
 * (a link carrying the keyset cursor and the range it was read in) shows the other 2, Back returns; a status filter from "+ Filter" lands in the URL,
 * narrows the rows and the metrics, survives a reload, and its chip removes it; the patient search is in the URL. The register at 360, 820 and 1280 px
 * has no serious or critical axe violation (desktop Chromium). Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedPatient } from "../support/m0-data";
import { todayInTz } from "@/lib/datetime";
import { expectAxeClean, ownClinic, settled, WIDTHS } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

const rows = (page: Page) => page.locator("[data-visits-register] [data-visit-row]").filter({ visible: true });

async function seedVisits(tenantId: string, ownerId: string, tag: string): Promise<{ waitingName: string }> {
  const regular = await seedPatient(tenantId, ownerId, `E2E Synthetic Visit ${tag}`);
  const waiting = await seedPatient(tenantId, ownerId, `E2E Synthetic Waiting Heron ${tag}`);
  // Today in the clinic's zone (IST), from 00:05: every visit is the clinic's today whatever the runner's clock.
  const start = Date.parse(`${todayInTz("Asia/Kolkata")}T00:05:00+05:30`);
  await getAdminClient()
    .from("visits")
    .insert(
      Array.from({ length: 52 }, (_, i) => ({
        tenant_id: tenantId,
        patient_id: i === 51 ? waiting.id : regular.id,
        doctor_id: ownerId,
        origin_type: "walk_in",
        status: i === 51 ? "waiting" : "completed",
        created_by: ownerId,
        created_at: new Date(Math.min(start + i * 1000, Date.now() - (52 - i) * 1000)).toISOString(),
      })),
    )
    .throwOnError();
  return { waitingName: `E2E Synthetic Waiting Heron ${tag}` };
}

test("page 1 of 50, Next by cursor, Back; a status filter in the URL survives a reload; the search is in the URL", async ({ page }) => {
  const { owner, tag } = await ownClinic(page, "Visits");
  const { waitingName } = await seedVisits(owner.tenantId, owner.userId, tag);
  await page.goto("/visits");
  await settled(page, "[data-visits-register]");
  const pages = page.getByRole("navigation", { name: "Visit pages" });
  await expect(pages.getByText("Showing 1–50 of 52")).toBeVisible();
  await expect(rows(page)).toHaveCount(50);
  await expect(page.locator('[data-visits-metric="total"]')).toContainText("52");
  await expect(page.locator('[data-visits-metric="completed"]')).toContainText("51");

  await pages.getByRole("link", { name: "Next" }).click();
  await expect(pages.getByText("Showing 51–52 of 52")).toBeVisible();
  await expect(page).toHaveURL(/[?&]cursor=[A-Za-z0-9_-]+/);
  // The cursor link carries the range it was read in.
  const day = todayInTz("Asia/Kolkata");
  await expect(page).toHaveURL(new RegExp(`[?&]start=${day}&end=${day}`));
  await expect(rows(page)).toHaveCount(2);
  // V2-11 11-07 (review I L-3): Previous to page 1 is the Today preset again, not a custom range (no Dates chip, no start/end).
  await pages.getByRole("link", { name: "Previous" }).click();
  await expect(pages.getByText("Showing 1–50 of 52")).toBeVisible();
  await expect(page).not.toHaveURL(/[?&](start|end|cursor|preset)=/);
  await expect(page.locator('[data-filter-chip="dates"]')).toHaveCount(0);
  await page.goBack();
  await expect(pages.getByText("Showing 51–52 of 52")).toBeVisible();
  await page.goBack();
  await settled(page, "[data-visits-register]");
  await expect(pages.getByText("Showing 1–50 of 52")).toBeVisible();

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Status").selectOption("waiting");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/[?&]status=waiting\b/);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText(waitingName);
  await expect(page.locator('[data-visits-metric="total"]')).toContainText("1");
  await page.reload();
  await settled(page, "[data-visits-register]");
  await expect(page.locator('[data-filter-chip="status"]')).toHaveText(/Status: Waiting/);
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Remove filter Status: Waiting" }).click();
  await expect(page).not.toHaveURL(/status=/);
  await expect(rows(page)).toHaveCount(50);

  await page.getByRole("searchbox", { name: "Search visits by patient" }).fill("Heron");
  await expect(page).toHaveURL(/[?&]search=Heron\b/);
  await expect(rows(page)).toHaveCount(1);
  await page.reload();
  await settled(page, "[data-visits-register]");
  await expect(rows(page)).toHaveCount(1);
});

test("the register at 360, 820 and 1280 px: no serious or critical axe violation", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the a11y widths run on desktop Chromium");
  const { owner, tag } = await ownClinic(page, "Visits axe");
  await seedVisits(owner.tenantId, owner.userId, tag);
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await page.goto("/visits");
    await settled(page, "[data-visits-register]");
    await expect(rows(page)).toHaveCount(50);
    await expectAxeClean(page, `at ${size.width}px`);
  }
});

/**
 * CLQ-5: on /consultation the Vital Signs tiles keep their status badges ("High BP", "Tachycardia", "Low Oxygen", ...)
 * inside the tile at every width. Abnormal vitals are seeded so every badge is drawn; each badge must lie inside its
 * tile, stay one line, and not overlap the tile's label; each tile lies inside the grid and the grid does not scroll
 * sideways. desktop-chrome checks 1280, 1440 and 360 px; the phone projects check their own viewport. On a phone (360 px
 * and the phone projects) the tiles sit two per row. axe (M0 tags) on the vitals block.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { seedClinicalNotes } from "../../helpers/clinical-notes";
import { run, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { awaitHydrated } from "../support/hydrated";
import { storageStatePath } from "../support/run-data";
import { expectContained, expectNoOverlap, expectNoSidewaysOverflow, expectSingleLine } from "../support/layout";

test.use({ storageState: storageStatePath("doctor") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const BADGES = ["High BP", "Tachycardia", "Low Oxygen", "High Fever", "Obese"];

async function seedAbnormalVitals(): Promise<string> {
  const { tenantA } = run();
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Vitals ${testTag()}`);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "in_consultation",
  });
  await seedClinicalNotes(visitId, {
    vitals: { systolic: 164, diastolic: 96, pulse: 118, spo2: 92, temperature: 103.2, weight: 95, height: 170 },
  });
  return visitId;
}

async function assertTiles(page: Page, label: string): Promise<void> {
  const block = page.locator("#vitals");
  const grid = block.locator("[data-vitals-grid]");
  await expect(grid).toBeVisible();
  const tiles = grid.locator("[data-vitals-tile]");
  await expect(tiles).toHaveCount(6);
  // Every abnormal badge is drawn.
  for (const word of BADGES) await expect(grid.locator("[data-vitals-badge]").filter({ hasText: word })).toHaveCount(1);
  await expectNoSidewaysOverflow(grid, `vitals grid at ${label}`);
  for (let i = 0; i < 6; i++) {
    const tile = tiles.nth(i);
    await expectContained(tile, grid, `tile ${i} at ${label}`);
    const badge = tile.locator("[data-vitals-badge]");
    if ((await badge.count()) === 0) continue;
    const name = (await badge.textContent()) ?? "";
    await expectContained(badge, tile, `"${name}" badge at ${label}`);
    await expectSingleLine(badge, `"${name}" badge at ${label}`);
    const tileLabel = tile.locator("span.font-medium").first();
    await expectNoOverlap(badge, tileLabel, `"${name}" badge and its label at ${label}`);
    await expectNoSidewaysOverflow(tile, `tile ${i} at ${label}`);
  }
}

/** Tiles per row: how many tiles share the first tile's row. */
async function tilesPerRow(page: Page): Promise<number> {
  const tops = await page
    .locator("#vitals [data-vitals-grid] [data-vitals-tile]")
    .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
  return tops.filter((top) => Math.abs(top - tops[0]!) <= 1).length;
}

test("CLQ-5: every vitals badge stays inside its tile on desktop (1280, 1440) and at 360 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "desktop-chrome sets each width itself");
  const visitId = await seedAbnormalVitals();
  for (const width of [1280, 1440, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/consultation/${visitId}`);
    await expect(page.locator("[data-consult-workspace]")).toBeVisible();
    await awaitHydrated(page);
    await page.locator("#vitals").scrollIntoViewIfNeeded();
    await assertTiles(page, `${width}px`);
    if (width === 360) expect(await tilesPerRow(page), "two vitals tiles per row at 360 px").toBe(2);
  }
  const axe = await new AxeBuilder({ page }).withTags(TAGS).include("#vitals").analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
});

test("@golden CLQ-5: every vitals badge stays inside its tile on a phone and on a tablet", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop-chrome", "phone and tablet projects only");
  const visitId = await seedAbnormalVitals();
  await page.goto(`/consultation/${visitId}`);
  await expect(page.locator("[data-consult-workspace]")).toBeVisible();
  await awaitHydrated(page);
  await page.locator("#vitals").scrollIntoViewIfNeeded();
  await assertTiles(page, testInfo.project.name);
  const perRow = await tilesPerRow(page);
  if (page.viewportSize()!.width < 640) expect(perRow, `two vitals tiles per row on ${testInfo.project.name}`).toBe(2);
  else {
    // A tablet: as many 8 rem tiles (0.75 rem apart) as the block holds, so a wide block is never two stretched tiles nor a squeezed row.
    const width = await page.locator("#vitals [data-vitals-grid]").evaluate((el) => el.getBoundingClientRect().width);
    expect(perRow, `vitals tiles per row in ${width}px on ${testInfo.project.name}`).toBe(Math.min(6, Math.floor((width + 12) / (128 + 12))));
  }
});

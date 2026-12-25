/**
 * The calendar views at the design widths (V2-09f 09F, AC-6; CLQ-34), captured as the receptionist with a day of visits and checked for sideways
 * scroll. From 768 px: the week view (the time grid), a keyboard move in progress (its ghost) and the month view. Below 768 px the Schedule is the
 * phone screen (CLQ-34, the PO-approved phone mock) and has no week grid: its List, a move in progress on its Timeline and its month strip. Runs in
 * the design-* projects (`npm run e2e:design -- tests/e2e/design/screens/calendar.spec.ts`); the 820 project also captures 744 px (iPad mini
 * portrait, below 768 px). PNGs go to `.planning/phases/09F-calendar-views/evidence/screens/{week,month,move}-<width>.png` (`list` instead of
 * `week` on the phone screen). Synthetic data only.
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures";
import { ROOT } from "../../support/app-env";
import { freeBookingDate, istInstant, run, seedPatient, seedVisit, testTag } from "../../support/m0-data";
import { storageStatePath } from "../../support/run-data";
import { isPhone, openSchedule } from "../../support/schedule-page";
import { settleAnimations } from "../../support/settle";

test.use({ storageState: storageStatePath("receptionist") });

const OUT = path.join(ROOT, ".planning/phases/09F-calendar-views/evidence/screens");

async function shot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await settleAnimations(page);
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), animations: "disabled", caret: "hide" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), `${name} scrolls sideways`).toBe(false);
}

async function captureAt(page: Page, date: string, doctorId: string, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  if (isPhone(page)) return capturePhoneAt(page, date, doctorId, width);
  await openSchedule(page, date, `view=week&doctor=${doctorId}`);
  await expect(page.locator("[data-week-grid] [data-appointment]").first()).toBeVisible();
  await shot(page, `week-${width}`);
  // A keyboard move in progress: M picks the appointment up, ↓ moves its ghost 15 minutes; Esc puts it back.
  await page.locator("[data-week-grid] [data-appointment-block]").first().focus();
  await page.keyboard.press("m");
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("[data-move-ghost]")).toBeVisible();
  await shot(page, `move-${width}`);
  await page.keyboard.press("Escape");
  await openSchedule(page, date, `view=month&doctor=${doctorId}`);
  await expect(page.locator("[data-month-view]")).toBeVisible();
  await shot(page, `month-${width}`);
}

/** The phone screen: the List with the day's four visits, one picked up from its peek and moved 15 minutes later, and the month strip. */
async function capturePhoneAt(page: Page, date: string, doctorId: string, width: number): Promise<void> {
  await openSchedule(page, date, `view=list&doctor=${doctorId}`);
  const phone = page.locator("[data-schedule-phone]");
  await expect(phone).toHaveAttribute("data-schedule-phone", "list");
  const rows = page.locator(`[data-phone-day="${date}"] [data-list-row]`);
  await expect(rows).toHaveCount(4);
  await shot(page, `list-${width}`);
  await rows.first().click();
  await page.locator("[data-phone-reschedule]").click();
  await expect(phone).toHaveAttribute("data-schedule-phone", "timeline");
  await page.getByRole("region", { name: "Move appointment" }).getByRole("button", { name: "15 minutes later" }).click();
  await expect(page.locator("[data-move-ghost]")).toBeVisible();
  await shot(page, `move-${width}`);
  await openSchedule(page, date, `view=list&doctor=${doctorId}`);
  await page.getByRole("button", { name: "Show the whole month" }).click();
  await expect(page.locator("[data-phone-strip]")).toHaveAttribute("data-phone-strip", "month");
  await shot(page, `month-${width}`);
}

test("the calendar views at the design width: week, a move and month, captured, no sideways scroll", async ({ page }, testInfo) => {
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const date = await freeBookingDate(tenantA.id, doctorId);
  for (const [i, time] of ["10:00", "10:30", "11:00", "17:15"].entries()) {
    const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Calendar ${i} ${testTag()}`);
    await seedVisit({ tenantId: tenantA.id, patientId: patient.id, doctorId, createdBy: tenantA.users.owner.id, status: "booked", originType: "scheduled", scheduledAt: istInstant(date, time) });
  }
  const { width, height } = page.viewportSize()!;
  await captureAt(page, date, doctorId, width, height);
  if (width === 820) await captureAt(page, date, doctorId, 744, 1133);
  testInfo.annotations.push({ type: "capture", description: `${width}` });
});

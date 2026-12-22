/**
 * The phone Schedule (CLQ-34, the PO-approved phone mock; below 768 px only):
 *
 * - the List (the default) shows every doctor's appointments for today, with the now line; the toggle opens the Timeline (one doctor, the calendar
 *   grid) and the choice is remembered for the user;
 * - the doctor pill: checkboxes in the List (a doctor left out disappears; remembered across a reload), a radio in the Timeline;
 * - the week strip: Next week and a sideways swipe move a week; the handle opens the month, a day in it opens that day (Today then brings it back);
 * - a tap on a row opens the peek sheet; Reschedule opens the Timeline with the appointment picked up; Later and Move, then the confirm, save the new
 *   time (the database: 15 minutes later, the same length);
 * - Book (the floating button) opens the booking sheet; the ⋯ menu holds Go to date, Waitlist, Block time, Missed reminders and, when due, the two-step
 *   sign-in set-up (the notice itself is not shown on the phone Schedule);
 * - axe (0 serious or critical) on the List, the doctor sheet, the peek and the Timeline with a move in progress.
 * Each test has its own clinic: the owner practises (default hours 10:00 am to 1:00 pm and 5:00 pm to 9:00 pm, Sunday off) and a second doctor joins.
 * Synthetic data only.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";
import { istDate, istInstant, seedPatient, testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { bookingSheet, scheduleHydrated } from "../support/schedule-page";
import { settleAnimations } from "../support/settle";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const SCHEDULE = "#main [data-schedule]";

test.beforeEach(async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 1280) >= 768, "the phone Schedule is below 768 px; tablet and desktop keep the calendar (calendar.spec.ts)");
});

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A Monday-to-Friday clinic date `offset` days or more ahead. */
function weekday(offset: number): string {
  for (let i = offset; i < offset + 14; i++) {
    const date = istDate(i);
    const day = new Date(`${date}T12:00:00+05:30`).getUTCDay();
    if (day >= 1 && day <= 5) return date;
  }
  throw new Error("no weekday");
}

interface Clinic {
  owner: SeededTenant;
  second: { id: string; name: string };
  ownerName: string;
}

/** A clinic whose owner practises ("Dr Asha Rao") and a second doctor ("Dr Vikram Iyer"). */
async function twoDoctorClinic(): Promise<Clinic> {
  const owner = await seedTenantWithOwner(`E2E Synthetic Phone ${testTag()}`);
  const member = await addMemberToTenant(owner.tenantId, "doctor");
  const admin = getAdminClient();
  const names = [
    { id: owner.userId, name: "Dr Asha Rao" },
    { id: member.userId, name: "Dr Vikram Iyer" },
  ];
  for (const n of names) {
    const { error } = await admin.from("memberships").update({ full_name: n.name }).eq("tenant_id", owner.tenantId).eq("user_id", n.id);
    if (error) throw new Error(`phone seed: ${error.message}`);
  }
  return { owner, second: { id: member.userId, name: "Dr Vikram Iyer" }, ownerName: "Dr Asha Rao" };
}

/** A committed booking of `doctorId` at clinic `time` on `date`. */
async function book(clinic: Clinic, doctorId: string, date: string, time: string, label: string): Promise<{ visitId: string; name: string }> {
  const name = `E2E Synthetic ${label} ${testTag()}`;
  const patient = await seedPatient(clinic.owner.tenantId, clinic.owner.userId, name);
  const { data, error } = await getAdminClient()
    .from("visits")
    .insert({
      tenant_id: clinic.owner.tenantId,
      patient_id: patient.id,
      doctor_id: doctorId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: istInstant(date, time),
      estimated_duration_minutes: 15,
      created_by: clinic.owner.userId,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`phone seed: ${error?.message}`);
  return { visitId: data.id, name };
}

async function open(page: Page, clinic: Clinic, query = ""): Promise<void> {
  await uiSignIn(page, { email: clinic.owner.userEmail, password: seededUserPassword() });
  await page.goto(query ? `/schedule?${query}` : "/schedule");
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
}

async function expectAxeClean(page: Page, scope: string, what: string): Promise<void> {
  await settleAnimations(page);
  const results = await new AxeBuilder({ page }).include(scope).withTags(TAGS).analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe on ${what}`).toEqual([]);
}

const phone = (page: Page) => page.locator("[data-schedule-phone]");
const day = (page: Page, date: string) => page.locator(`[data-phone-day="${date}"]`);
const row = (page: Page, visitId: string) => page.locator(`[data-list-row="${visitId}"]`);

test("@golden the List shows every doctor's appointments for today; the toggle opens one doctor's Timeline and is remembered", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  const today = istDate(0);
  const mine = await book(clinic, clinic.owner.userId, today, "10:00", "PhoneMine");
  const theirs = await book(clinic, clinic.second.id, today, "10:30", "PhoneTheirs");
  await open(page, clinic);

  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "list");
  // The shell's top bar gives way to the Schedule's own head on a phone.
  await expect(page.locator("[data-shell-top-bar]")).toBeHidden();
  await expect(page.getByRole("button", { name: "Doctors: All doctors. Change" })).toBeVisible();
  const todays = day(page, today);
  await expect(todays.getByRole("heading", { level: 2 })).toContainText("Today");
  await expect(row(page, mine.visitId)).toHaveAccessibleName(new RegExp(`^10:00 am, 15 min\\. ${mine.name}\\. Dr Asha Rao\\.`));
  await expect(row(page, theirs.visitId)).toHaveAccessibleName(new RegExp(`^10:30 am, 15 min\\. ${theirs.name}\\. Dr Vikram Iyer\\.`));
  // In time order, with now marked on today.
  await expect(todays.locator("[data-list-row]")).toHaveCount(2);
  await expect(todays.locator("[data-list-row]").first()).toHaveAttribute("data-list-row", mine.visitId);
  await expect(todays.locator("[data-phone-now]")).toHaveCount(1);
  await expectAxeClean(page, "[data-schedule-phone]", "the phone List");

  await page.getByRole("button", { name: "Show timeline" }).click();
  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "timeline");
  // One doctor: the owner (the first doctor), so the second doctor's appointment is not on the grid.
  await expect(page.getByRole("button", { name: "Doctors: Dr Asha Rao. Change" })).toBeVisible();
  await expect(page.locator(`[data-appointment="${mine.visitId}"] [data-appointment-block]`)).toBeVisible();
  await expect(page.locator(`[data-appointment="${theirs.visitId}"]`)).toHaveCount(0);
  // Today: the red line at the clinic's current time.
  await expect(page.locator("[data-now-line]")).toHaveCount(1);

  // Remembered: the Schedule opened afresh is the Timeline.
  await page.goto("/schedule");
  await scheduleHydrated(page);
  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "timeline");
  await page.getByRole("button", { name: "Show list" }).click();
  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "list");
});

test("@golden the doctor pill: checkboxes in the List (remembered), one doctor by radio in the Timeline", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  const date = weekday(2);
  const mine = await book(clinic, clinic.owner.userId, date, "10:00", "FilterMine");
  const theirs = await book(clinic, clinic.second.id, date, "11:00", "FilterTheirs");
  await open(page, clinic, `date=${date}`);
  await expect(row(page, theirs.visitId)).toBeVisible();

  await page.getByRole("button", { name: "Doctors: All doctors. Change" }).click();
  const sheet = page.getByRole("dialog", { name: "Show doctors" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("checkbox", { name: "All doctors" })).toBeChecked();
  await expectAxeClean(page, "[data-phone-doctor-sheet]", "the doctor sheet");
  await sheet.getByRole("checkbox", { name: /Dr Vikram Iyer/ }).click();
  await expect(sheet.getByRole("checkbox", { name: "All doctors" })).not.toBeChecked();
  // At least one doctor stays shown.
  await sheet.getByRole("checkbox", { name: /Dr Asha Rao/ }).click();
  await expect(sheet.getByRole("checkbox", { name: /Dr Asha Rao/ })).toBeChecked();
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(sheet).toBeHidden();
  await expect(row(page, theirs.visitId)).toHaveCount(0);
  await expect(row(page, mine.visitId)).toBeVisible();

  await page.reload();
  await scheduleHydrated(page);
  await expect(page.getByRole("button", { name: "Doctors: Dr Asha Rao. Change" })).toBeVisible();
  await expect(row(page, theirs.visitId)).toHaveCount(0);

  await page.getByRole("button", { name: "Show timeline" }).click();
  await page.getByRole("button", { name: "Doctors: Dr Asha Rao. Change" }).click();
  const one = page.getByRole("dialog", { name: "Show timeline for" });
  await one.getByRole("radio", { name: /Dr Vikram Iyer/ }).click();
  await one.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(`[data-appointment="${theirs.visitId}"] [data-appointment-block]`)).toBeVisible();
  await expect(page.locator(`[data-appointment="${mine.visitId}"]`)).toHaveCount(0);
});

test("@golden the week strip: Next week and a swipe move a week; the handle opens the month, a day in it opens; Today comes back", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  const today = istDate(0);
  await open(page, clinic);
  const strip = page.locator("[data-phone-strip]");
  await expect(strip).toHaveAttribute("data-phone-strip", "week");
  await expect(strip.locator(`[data-strip-day="${today}"]`)).toHaveAttribute("aria-current", "date");
  await expect(strip.locator(`[data-strip-day="${today}"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-phone-today]")).toHaveCount(0);

  await page.getByRole("button", { name: "Next week" }).click();
  await expect(day(page, addDays(today, 7))).toBeVisible();
  await expect(page.locator("[data-phone-day]").first()).toHaveAttribute("data-phone-day", addDays(today, 7));

  // A swipe to the left: the week after.
  const box = (await strip.getByRole("group", { name: "Week" }).boundingBox())!;
  await page.mouse.move(box.x + box.width - 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator("[data-phone-day]").first()).toHaveAttribute("data-phone-day", addDays(today, 14));

  await page.getByRole("button", { name: "Today" }).click();
  await expect(page.locator("[data-phone-day]").first()).toHaveAttribute("data-phone-day", today);

  await page.getByRole("button", { name: "Show the whole month" }).click();
  await expect(strip).toHaveAttribute("data-phone-strip", "month");
  await expect(page.getByRole("button", { name: "Show the week only" })).toHaveAttribute("aria-expanded", "true");
  const first = `${today.slice(0, 7)}-01`;
  const pick = today === first ? `${today.slice(0, 7)}-02` : first;
  await strip.locator(`[data-strip-day="${pick}"]`).click();
  await expect(strip).toHaveAttribute("data-phone-strip", "week");
  await expect(page.locator("[data-phone-day]").first()).toHaveAttribute("data-phone-day", pick);
  await expect(page.locator("[data-phone-today]")).toBeVisible();
});

test("@golden a row's peek: Reschedule opens the Timeline with the appointment picked up; Later and Move save 15 minutes later", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  const date = weekday(2);
  const visit = await book(clinic, clinic.second.id, date, "10:00", "PhoneMove");
  await open(page, clinic, `date=${date}`);

  await row(page, visit.visitId).click();
  const peek = page.getByRole("dialog", { name: visit.name });
  await expect(peek).toBeVisible();
  await expect(peek.locator("[data-appointment-peek-panel]")).toContainText(visit.name);
  await expectAxeClean(page, "[data-phone-peek]", "the peek sheet");
  await peek.getByRole("button", { name: "Reschedule" }).click();
  await expect(peek).toBeHidden();

  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "timeline");
  await expect(page.getByRole("button", { name: "Doctors: Dr Vikram Iyer. Change" })).toBeVisible();
  const bar = page.getByRole("region", { name: "Move appointment" });
  await expect(bar).toContainText(`Moving ${visit.name}`);
  await expect(bar.locator("[data-move-bar-where]")).toContainText("10:00 am–10:15 am");
  await bar.getByRole("button", { name: "15 minutes later" }).click();
  await expect(bar.locator("[data-move-bar-where]")).toContainText("10:15 am–10:30 am");
  await expect(page.locator("[data-move-ghost]")).toHaveAttribute("data-valid", "true");
  await expectAxeClean(page, "[data-schedule-phone]", "the Timeline with a move in progress");
  await bar.getByRole("button", { name: "Move", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Reschedule appointment?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: /^Move/ }).click();
  await expect(bar).toBeHidden();

  await expect
    .poll(async () => {
      const { data } = await getAdminClient().from("visits").select("scheduled_at, estimated_duration_minutes").eq("id", visit.visitId).single();
      return data?.scheduled_at ? `${new Date(data.scheduled_at).toISOString()} ${data.estimated_duration_minutes}` : null;
    })
    .toBe(`${new Date(istInstant(date, "10:15")).toISOString()} 15`);
});

test("@golden Book floats above the tab bar and opens the booking sheet; the ⋯ menu holds the Schedule's other actions", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  await open(page, clinic);
  await page.evaluate(() => window.sessionStorage.setItem("clinicos.totp-prompt", "1"));
  await page.reload();
  await scheduleHydrated(page);
  // The two-step notice is in the menu on the phone Schedule, not above the page.
  await expect(page.locator("[data-totp-prompt]")).toBeHidden();

  const fab = page.getByRole("link", { name: "Book appointment" });
  const [fabBox, bar] = [await fab.boundingBox(), await page.locator('[data-shell-nav="bottom-bar"]').boundingBox()];
  expect(fabBox!.y + fabBox!.height, "Book sits above the tab bar").toBeLessThanOrEqual(bar!.y);
  expect(fabBox!.width).toBeGreaterThanOrEqual(44);

  await page.getByRole("button", { name: /^More options/ }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Go to date" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Waitlist (0)" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Block time" })).toBeVisible();
  // The count is read when the menu opens (not with the page): none in this clinic.
  await expect(menu.getByRole("menuitem", { name: /^Missed reminders/ })).toHaveText("Missed reminders (0)");
  await expect(menu.getByRole("menuitem", { name: "Set up two-step sign-in" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Go to date" }).click();
  const goTo = page.getByRole("dialog", { name: "Go to date" });
  const far = weekday(30);
  await goTo.getByLabel("Date").fill(far);
  await goTo.getByRole("button", { name: "Go" }).click();
  await expect(page.locator("[data-phone-day]").first()).toHaveAttribute("data-phone-day", far);

  await fab.click();
  await expect(bookingSheet(page)).toBeVisible();
});

/** A long press on `from` (held past 450 ms), then a move in steps to `to`: the pointer stays down so the ghost can be checked; `page.mouse.up()` drops. */
async function longPressDrag(page: Page, from: Locator, to: Locator): Promise<void> {
  // As a user would: the appointment in the middle of the screen first (clear of the sticky head and the tab bar).
  await from.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const a = (await from.boundingBox())!;
  const x = a.x + Math.min(a.width / 2, 24);
  await page.mouse.move(x, a.y + 5);
  await page.mouse.down();
  await page.waitForTimeout(600);
  await page.mouse.move(x, a.y + 15, { steps: 3 });
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + Math.min(b.width / 2, 24), b.y + 5, { steps: 12 });
}

test("@golden the Timeline: a booked appointment dragged to a later time asks, then moves with Undo offered; a no-show is locked", async ({ page }) => {
  const clinic = await twoDoctorClinic();
  const date = weekday(2);
  const booked = await book(clinic, clinic.owner.userId, date, "10:00", "PhoneDrag");
  const locked = await book(clinic, clinic.owner.userId, date, "12:00", "PhoneLocked");
  const { error } = await getAdminClient().from("visits").update({ status: "no_show" }).eq("id", locked.visitId);
  if (error) throw new Error(`phone seed: ${error.message}`);
  await open(page, clinic, `date=${date}&view=day`);
  await expect(phone(page)).toHaveAttribute("data-schedule-phone", "timeline");

  await expect(page.locator(`[data-appointment="${locked.visitId}"]`)).toHaveAttribute("data-draggable", "false");
  const block = page.locator(`[data-appointment="${booked.visitId}"]`);
  await expect(block).toHaveAttribute("data-draggable", "true");
  await longPressDrag(page, block.locator("[data-appointment-block]"), page.locator('[data-free-slot="11:00"]'));
  const ghost = page.locator("[data-move-ghost]");
  await expect(ghost).toHaveAttribute("data-valid", "true");
  await expect(ghost).toContainText("11:00 am");
  await page.mouse.up();

  const dialog = page.getByRole("alertdialog", { name: "Reschedule appointment?" });
  await expect(dialog).toContainText(booked.name);
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => {
      const { data } = await getAdminClient().from("visits").select("scheduled_at, estimated_duration_minutes").eq("id", booked.visitId).single();
      return data?.scheduled_at ? `${new Date(data.scheduled_at).toISOString()} ${data.estimated_duration_minutes}` : null;
    })
    .toBe(`${new Date(istInstant(date, "11:00")).toISOString()} 15`);
  await expect(page.getByText(`Moved ${booked.name}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
});

/**
 * The calendar views of the Schedule (V2-09f 09F; 09F-PLAN AC-1 to AC-7) and the Teams-style calendar (CLQ-34).
 *
 * - AC-1: the week time grid shows an appointment at its day and time and the free slots around it; a free slot opens the booking sheet with its time
 *   chosen and books it (the visit in the database);
 * - AC-3 / AC-4: the month counts each day's visits; week to month and month to week read no range (each is the other's read-ahead); a day opens its day;
 * - AC-5: a booking committed elsewhere raises the open month's count with no render request;
 * - AC-6: the month has no sideways scroll at the project's width;
 * - CLQ-34 drag: a booked appointment dragged to another day and time asks "Reschedule appointment?" and Move saves it (database: the new instant, the
 *   same length, `row_version` + 1); only booked and confirmed appointments move (D2: a no-show is locked, neither the pointer nor M picks it up); a
 *   drop on blocked time is refused with the reason and saves nothing;
 * - CLQ-34 keyboard (AC-7): M picks the focused appointment up, the arrows move it (a ghost shows where), Esc puts it back, Enter asks and Move saves;
 *   axe (0 serious or critical) on the grid, the grid with a move in progress and the month;
 * - CLQ-34 D4: the chosen view is remembered on the device for the user and survives a reload (the layout is stored with it: tests/schedule);
 * - CLQ-34: on today a red line marks the clinic's current time.
 * Each test has its own clinic (the owner practises with the default hours: 10:00 am to 1:00 pm and 5:00 pm to 9:00 pm). Synthetic data only.
 */
import AxeBuilder from "../support/axe";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { seedBlock } from "../../helpers/front-desk-commands";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";
import { istDate, istInstant, seedPatient, testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { bookingSheet, chooseExistingPatient, isPhone, scheduleHydrated, slotsLoaded } from "../support/schedule-page";
import { settleAnimations } from "../support/settle";
import { countRscRequests, countStateRequests } from "../support/today-page";

test.use({ storageState: { cookies: [], origins: [] } });

// Below 768 px the Schedule is the phone screen (CLQ-34, the PO-approved phone mock): its List, its one-day Timeline (the drag, the move bar) and its
// month strip are covered by phone.spec.ts; this file is the calendar of tablets and desktops.
test.beforeEach(async ({ page }) => {
  test.skip(isPhone(page), "the calendar head and its views are 768 px and up (phone.spec.ts covers the phone)");
});

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const SCHEDULE = "#main [data-schedule]";

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A Monday-to-Friday clinic date `offset` days or more ahead whose next day is in the same week and the same month. */
function weekdayWithNext(offset: number): string {
  for (let i = offset; i < offset + 21; i++) {
    const date = istDate(i);
    const day = new Date(`${date}T12:00:00+05:30`).getUTCDay();
    if (day >= 1 && day <= 4 && addDays(date, 1).slice(0, 7) === date.slice(0, 7)) return date;
  }
  throw new Error("no weekday");
}

/** The Monday of the week that holds `date`, and the six weeks the month view of `date` reads. */
function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
const monthRange = (date: string) => {
  const from = mondayOf(`${date.slice(0, 7)}-01`);
  return `${from}..${addDays(from, 41)}`;
};
const weekRange = (date: string) => `${mondayOf(date)}..${addDays(mondayOf(date), 6)}`;

async function ownClinic(): Promise<SeededTenant> {
  return seedTenantWithOwner(`E2E Synthetic Calendar ${testTag()}`);
}

async function open(page: Page, clinic: SeededTenant, query: string): Promise<void> {
  await uiSignIn(page, { email: clinic.userEmail, password: seededUserPassword() });
  await page.goto(`/schedule?${query}`);
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
}

/** A committed booking of the owner at clinic `time` on `date` (another device's write, as the database sees it). */
async function bookElsewhere(clinic: SeededTenant, date: string, time: string, label: string): Promise<{ visitId: string; name: string }> {
  const name = `E2E Synthetic ${label} ${testTag()}`;
  const patient = await seedPatient(clinic.tenantId, clinic.userId, name);
  const { data, error } = await getAdminClient()
    .from("visits")
    .insert({
      tenant_id: clinic.tenantId,
      patient_id: patient.id,
      doctor_id: clinic.userId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: istInstant(date, time),
      estimated_duration_minutes: 15,
      created_by: clinic.userId,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`calendar seed: ${error?.message}`);
  return { visitId: data.id, name };
}

/** Every range read of the page, as `from..to` plus ` counts` for a read without slots. */
function rangeReads(page: Page): string[] {
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/schedule/range") reads.push(`${url.searchParams.get("from")}..${url.searchParams.get("to")}${url.searchParams.get("slots") === "0" ? " counts" : ""}`);
  });
  return reads;
}

/**
 * Proves the Realtime path delivers to the open month before AC-5 measures it. "Live" means the channel is SUBSCRIBED and a check confirmed the versions, not that the
 * database's broadcasts reach it: the local Realtime tenant is terminated ("rebalancing") ten minutes after each start, and a channel joined before that stays SUBSCRIBED
 * and receives nothing until a new join (09C-NOTES; tests/realtime/today-signals.spec.ts `joined`). CI 46192757178: no frame reached the page in the 5 s after the
 * booking. The product then converges by its heartbeat (60 s on a channel that says it is healthy), which is not what AC-5 measures. So a probe (a visit's length: `schedule` moves, no count changes) must
 * re-read the month by its signal, with no state check in between; otherwise the page is reloaded (a new join restarts the tenant) and probed again.
 */
async function monthDelivers(page: Page, visitId: string, month: string): Promise<void> {
  const [from, to] = month.split("..");
  const checks = countStateRequests(page);
  for (let attempt = 1; attempt <= 4; attempt++) {
    await expect(page.locator("[data-live-status]")).toHaveText("Live", { timeout: 20_000 });
    checks.reset();
    const reread = page
      .waitForResponse((r) => r.url().includes(`/api/schedule/range?from=${from}&to=${to}&slots=0`), { timeout: 3_000 })
      .then(() => true, () => false);
    const { error } = await getAdminClient().from("visits").update({ estimated_duration_minutes: 15 + 5 * attempt }).eq("id", visitId);
    if (error) throw new Error(`calendar probe: ${error.message}`);
    if ((await reread) && checks.count() === 0) return;
    await page.reload();
    await page.locator(SCHEDULE).waitFor();
    await scheduleHydrated(page);
    await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "month");
  }
  throw new Error("Realtime delivered no probe to the open month in four joins");
}

async function expectAxeClean(page: Page, scope: string, what: string): Promise<void> {
  await settleAnimations(page);
  const results = await new AxeBuilder({ page }).include(scope).withTags(TAGS).analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe on ${what}`).toEqual([]);
}

/** The visit's row as the database holds it. */
async function visitRow(visitId: string) {
  const { data, error } = await getAdminClient().from("visits").select("scheduled_at, status, doctor_id, estimated_duration_minutes, row_version").eq("id", visitId).single();
  if (error || !data) throw new Error(`calendar read: ${error?.message}`);
  return data as { scheduled_at: string; status: string; doctor_id: string; estimated_duration_minutes: number; row_version: number };
}

async function setStatus(visitId: string, status: "no_show" | "confirmed"): Promise<void> {
  const { error } = await getAdminClient().from("visits").update({ status }).eq("id", visitId);
  if (error) throw new Error(`calendar status: ${error.message}`);
}

/**
 * Presses the mouse on `from` (5 px below its top, so the grab point is that far into the appointment), holds it past the long press, and moves it, in
 * steps, to `dy` px below the top of `to`: the pointer stays down, so the caller can check the ghost, then `page.mouse.up()` drops it.
 */
async function dragTo(page: Page, from: Locator, to: Locator, dy = 5): Promise<void> {
  // As a user would: bring the appointment to the middle of the screen first (on a short phone it can start under the bottom tab bar).
  await from.evaluate((el) => el.scrollIntoView({ block: "center", inline: "center" }));
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  const x = a.x + Math.min(a.width / 2, 24);
  await page.mouse.move(x, a.y + 5);
  await page.mouse.down();
  // A touch pointer (WebKit's touch emulation) picks the appointment up after a 450 ms long press; a mouse once it moves 4 px. Hold, then move.
  await page.waitForTimeout(600);
  await page.mouse.move(x, a.y + 15, { steps: 3 });
  await page.mouse.move(b.x + Math.min(b.width / 2, 24), b.y + dy, { steps: 12 });
}

/** The clinic's current time as the axis label shows it ("3:05"), for this minute and the ones either side. */
function nearNowLabels(): string[] {
  return [-60_000, 0, 60_000].map((d) =>
    new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true })
      .format(new Date(Date.now() + d))
      .replace(/\s?(am|pm)$/i, ""),
  );
}

const column = (page: Page, date: string) => page.locator(`[data-week-grid-column="${date}"]`);
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("@golden AC-1: the week grid shows an appointment at its day and time, and a free slot books with its time chosen", async ({ page, ux }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const booked = await bookElsewhere(clinic, date, "10:00", "GridBooked");
  const newcomer = `E2E Synthetic GridNew ${testTag()}`;
  await seedPatient(clinic.tenantId, clinic.userId, newcomer);
  await open(page, clinic, `date=${date}&view=week`);

  const block = column(page, date).locator(`[data-appointment="${booked.visitId}"] [data-appointment-block]`);
  await expect(block).toHaveAccessibleName(new RegExp(`^${booked.name}, 10:00 am–10:15 am, Booked`));
  await expect(column(page, date).locator('[data-free-slot="10:00"]')).toHaveCount(0);
  await expect(column(page, date).locator('[data-free-slot="10:15"]')).toBeVisible();
  // The block sits on the 10:00 row: the 10:15 slot starts exactly one row (one slot's height) below it.
  const [slotBox, blockBox] = [await column(page, date).locator('[data-free-slot="10:15"]').boundingBox(), await block.boundingBox()];
  expect(Math.abs(slotBox!.y - blockBox!.y - slotBox!.height), "the block is one row above the 10:15 slot").toBeLessThan(3);

  const rsc = countRscRequests(page);
  await column(page, date).locator('[data-free-slot="10:30"]').click();
  const sheet = bookingSheet(page);
  await expect(sheet).toBeVisible();
  await chooseExistingPatient(sheet, ux, newcomer);
  await slotsLoaded(sheet);
  await expect(sheet.getByRole("radio", { name: "10:30 am", exact: true })).toBeChecked();
  expect(rsc(), "opening the sheet from the grid renders no page").toBe(0);
  await sheet.getByRole("button", { name: "Book", exact: true }).click();
  await expect(sheet).toHaveCount(0);

  const { data } = await getAdminClient().from("visits").select("id, status, scheduled_at").eq("tenant_id", clinic.tenantId).neq("id", booked.visitId);
  expect(data).toHaveLength(1);
  expect(new Date(data![0]!.scheduled_at!).toISOString()).toBe(istInstant(date, "10:30"));
  await expect(column(page, date).locator(`[data-appointment="${data![0]!.id}"]`)).toBeVisible();
  await expect(column(page, date).locator('[data-free-slot="10:30"]')).toHaveCount(0);
});

test("@golden CLQ-34: a booked appointment dragged to another day and time asks, then moves with its version and length", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const next = addDays(date, 1);
  const booked = await bookElsewhere(clinic, date, "10:00", "DragMove");
  const before = await visitRow(booked.visitId);
  await open(page, clinic, `date=${date}&view=week`);

  const block = column(page, date).locator(`[data-appointment="${booked.visitId}"]`);
  await expect(block).toHaveAttribute("data-draggable", "true");
  await dragTo(page, block.locator("[data-appointment-block]"), column(page, next).locator('[data-free-slot="11:00"]'));
  // While the pointer is down, a ghost shows the new place and that it is free.
  const ghost = page.locator("[data-move-ghost]");
  await expect(ghost).toHaveAttribute("data-valid", "true");
  await expect(ghost).toContainText("11:00 am");
  await page.mouse.up();

  const dialog = page.getByRole("alertdialog", { name: "Reschedule appointment?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(booked.name);
  await expect(dialog).toContainText("11:00 am");
  expect((await visitRow(booked.visitId)).scheduled_at, "nothing is saved before the confirmation").toBe(before.scheduled_at);
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(async () => new Date((await visitRow(booked.visitId)).scheduled_at).toISOString()).toBe(istInstant(next, "11:00"));
  const after = await visitRow(booked.visitId);
  expect(after.status).toBe("booked");
  expect(after.doctor_id).toBe(clinic.userId);
  expect(after.estimated_duration_minutes, "a move keeps the visit's length").toBe(15);
  expect(after.row_version).toBe(before.row_version + 1);
  await expect(column(page, next).locator(`[data-appointment="${booked.visitId}"]`)).toBeVisible();
  await expect(column(page, date).locator(`[data-appointment="${booked.visitId}"]`)).toHaveCount(0);
});

test("CLQ-34 D2: a no-show is locked: neither a drag nor M picks it up, and nothing is saved; a confirmed one moves", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const next = addDays(date, 1);
  const locked = await bookElsewhere(clinic, date, "10:00", "Locked");
  const confirmed = await bookElsewhere(clinic, date, "11:00", "Confirmed");
  await setStatus(locked.visitId, "no_show");
  await setStatus(confirmed.visitId, "confirmed");
  const before = await visitRow(locked.visitId);
  await open(page, clinic, `date=${date}&view=week`);

  const block = column(page, date).locator(`[data-appointment="${locked.visitId}"]`);
  await expect(block).toHaveAttribute("data-status", "no_show");
  await expect(block).toHaveAttribute("data-draggable", "false");
  await expect(column(page, date).locator(`[data-appointment="${confirmed.visitId}"]`)).toHaveAttribute("data-draggable", "true");

  await dragTo(page, block.locator("[data-appointment-block]"), column(page, next).locator('[data-free-slot="11:00"]'));
  await expect(page.locator("[data-move-ghost]")).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByRole("alertdialog", { name: "Reschedule appointment?" })).toHaveCount(0);

  await page.keyboard.press("Escape"); // the press on the block may have opened its peek: close it
  await block.locator("[data-appointment-block]").focus();
  await page.keyboard.press("m");
  await expect(page.locator("[data-calendar-live]")).toHaveText(`${locked.name} cannot be moved: only a booked or confirmed appointment moves.`);
  await expect(page.locator("[data-move-ghost]")).toHaveCount(0);

  expect(await visitRow(locked.visitId)).toEqual(before);
});

test("CLQ-34: a drop on blocked time is refused with the reason and saves nothing", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const next = addDays(date, 1);
  const booked = await bookElsewhere(clinic, date, "10:00", "DragBlocked");
  // The doctor's 12:00 to 1:00 pm on the next day is blocked.
  await seedBlock(clinic, istInstant(next, "12:00"), istInstant(next, "13:00"), clinic.userId);
  const before = await visitRow(booked.visitId);
  await open(page, clinic, `date=${date}&view=week`);

  const band = column(page, next).locator("[data-band=block]");
  await expect(band).toBeVisible();
  await dragTo(page, column(page, date).locator(`[data-appointment="${booked.visitId}"] [data-appointment-block]`), band, 20);
  const ghost = page.locator("[data-move-ghost]");
  await expect(ghost).toHaveAttribute("data-valid", "false");
  await expect(ghost).toContainText("Synthetic block");
  await page.mouse.up();

  await expect(page.getByRole("alertdialog", { name: "Reschedule appointment?" })).toHaveCount(0);
  await expect(page.locator("[data-calendar-live]")).toContainText(`${booked.name} was not moved.`);
  await expect(page.getByText(`Can't move ${booked.name} there.`, { exact: false })).toBeVisible();
  expect(await visitRow(booked.visitId)).toEqual(before);
  await expect(column(page, date).locator(`[data-appointment="${booked.visitId}"]`)).toBeVisible();
});

test("CLQ-34 AC-7: the keyboard move (M, arrows, Esc, Enter) moves the visit; axe clean on the grid and on the move", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const next = addDays(date, 1);
  const booked = await bookElsewhere(clinic, date, "10:00", "KeyMove");
  const before = await visitRow(booked.visitId);
  await open(page, clinic, `date=${date}&view=week`);
  await expectAxeClean(page, "[data-week-grid]", "the week grid");

  const block = column(page, date).locator(`[data-appointment="${booked.visitId}"] [data-appointment-block]`);
  await expect(block).toHaveAttribute("aria-keyshortcuts", "M");
  await block.focus();
  await page.keyboard.press("m");
  const live = page.locator("[data-calendar-live]");
  await expect(live).toContainText(`Moving ${booked.name}.`);
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("[data-move-ghost]")).toBeVisible();
  await expect(live).toContainText("10:15 am");
  await expectAxeClean(page, "[data-week-grid]", "the grid with a move in progress");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-move-ghost]")).toHaveCount(0);
  await expect(live).toHaveText(`Move of ${booked.name} cancelled.`);

  // Again: four steps down (11:00) and one column right (the next day), then Enter asks and Move saves.
  await block.focus();
  await page.keyboard.press("m");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  await expect(live).toContainText("11:00 am");
  await expect(live).toContainText("Free.");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog", { name: "Reschedule appointment?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(async () => new Date((await visitRow(booked.visitId)).scheduled_at).toISOString()).toBe(istInstant(next, "11:00"));
  expect((await visitRow(booked.visitId)).row_version).toBe(before.row_version + 1);
  await expect(column(page, next).locator(`[data-appointment="${booked.visitId}"]`)).toBeVisible();
});

test("CLQ-34 D4: the chosen view is remembered for the user on this device and survives a reload", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  await open(page, clinic, `date=${date}`);
  // No choice yet: the Day, doctors side by side.
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "day");
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-layout", "side");

  // "Week" (a phone: "3 days").
  await page.getByRole("radio", { name: /^(Week|3 days)$/ }).click();
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "week");

  // An address with no view: the remembered one decides, after a reload too.
  await page.goto(`/schedule?date=${date}`);
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "week");
  await expect(page.locator("[data-week-grid]")).toBeVisible();
  await page.reload();
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "week");

  // A new choice replaces it.
  await page.getByRole("radio", { name: "Month" }).click();
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "month");
  await page.goto(`/schedule?date=${date}`);
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "month");
});

test("CLQ-34: on today a red line marks the clinic's current time, in the day and in the week", async ({ page }) => {
  const clinic = await ownClinic();
  const today = istDate(0);
  await open(page, clinic, `date=${today}&view=day`);
  const line = page.locator("[data-calendar] [data-now-line]");
  await expect(line).toHaveCount(1);
  // The axis label is the clinic's (IST) time now, to the minute (either side of a minute boundary), and the line is level with it.
  const label = page.locator("[data-now-label]");
  expect(nearNowLabels(), "the now label is the clinic's time").toContain((await label.textContent())!.trim());
  const [lineBox, labelBox] = [await line.boundingBox(), await label.boundingBox()];
  expect(Math.abs(lineBox!.y - (labelBox!.y + labelBox!.height / 2)), "the line is level with the label").toBeLessThan(3);

  await page.goto(`/schedule?date=${today}&view=week`);
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
  await expect(column(page, today).locator("[data-now-line]")).toHaveCount(1);
  await expect(page.locator("[data-calendar] [data-now-line]"), "only today's column has the line").toHaveCount(1);
});

test("@golden AC-3 to AC-5: the month counts each day; week and month switch with no read; a day opens its day; a booking elsewhere raises the count", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const next = addDays(date, 1);
  await bookElsewhere(clinic, date, "10:00", "MonthA");
  await bookElsewhere(clinic, date, "11:00", "MonthB");
  const later = await bookElsewhere(clinic, next, "10:00", "MonthC");
  const cancelled = await bookElsewhere(clinic, next, "12:00", "MonthCancelled");
  await getAdminClient().from("visits").update({ status: "cancelled" }).eq("id", cancelled.visitId);

  const reads = rangeReads(page);
  await uiSignIn(page, { email: clinic.userEmail, password: seededUserPassword() });
  const monthRead = page.waitForResponse((r) => r.url().includes("/api/schedule/range") && r.url().includes("slots=0"));
  await page.goto(`/schedule?date=${date}&view=week`);
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
  await monthRead; // the week read ahead its month
  expect(reads, "the month of the date was read ahead, without slots").toContain(`${monthRange(date)} counts`);

  // Week to month: held, no read.
  const switchStart = reads.length;
  await page.getByRole("radio", { name: "Month" }).click();
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "month");
  await expect(page.locator(`[data-month-day="${date}"]`)).toHaveAttribute("data-booked", "2");
  await expect(page.locator(`[data-month-day="${next}"]`)).toHaveAttribute("data-booked", "1");
  await expect(page.locator(`[data-month-day="${date}"]`)).toHaveAccessibleName(/: 2 booked$/);
  expect(reads.slice(switchStart).filter((r) => r === `${monthRange(date)} counts`), "AC-4: week to month reads nothing").toEqual([]);
  expect(await noSidewaysScroll(page), "AC-6: the month has no sideways scroll").toBe(true);
  await expectAxeClean(page, "[data-month-view]", "the month");

  // Month to week: held (the week was the page's own read), no read.
  const backStart = reads.length;
  await page.getByRole("radio", { name: /^(Week|3 days)$/ }).click();
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "week");
  await expect(page.locator("[data-week-view]")).toBeVisible();
  expect(reads.slice(backStart).filter((r) => r === weekRange(date)), "AC-4: month to week reads nothing").toEqual([]);
  // CLQ-34: the week is the time grid at every width (three days on a phone); its day header counts the day.
  await expect(page.locator("[data-week-view] [data-week-grid]")).toBeVisible();
  await expect(page.locator(`[data-week-grid-day="${date}"]`)).toContainText("2 appts");
  expect(await noSidewaysScroll(page), "the week has no sideways scroll").toBe(true);

  // AC-5: live. Back on the month, a booking made elsewhere raises the count with no render request.
  await page.getByRole("radio", { name: "Month" }).click();
  await monthDelivers(page, later.visitId, monthRange(date));
  const rsc = countRscRequests(page);
  await bookElsewhere(clinic, next, "11:30", "MonthLive");
  await expect(page.locator(`[data-month-day="${next}"]`)).toHaveAttribute("data-booked", "2", { timeout: 5_000 });
  expect(rsc(), "the re-read is the range query, not a page render").toBe(0);

  // A day opens that day (the Day calendar, CLQ-34), with its appointments.
  await page.locator(`[data-month-day="${next}"]`).click();
  await expect(page.locator(SCHEDULE)).toHaveAttribute("data-schedule-view", "day");
  await expect(page.locator("[data-appointment]").filter({ hasText: later.name })).toBeVisible();
});

test("@golden CLQ-34: the legend's i says which appointments drag, on hover, on keyboard focus and on a tap", async ({ page }) => {
  const clinic = await ownClinic();
  await open(page, clinic, `date=${weekdayWithNext(3)}&view=day`);
  const sentence = "Booked and confirmed appointments can be dragged; the others are locked.";
  const legend = page.locator("[data-schedule-legend]");
  // A phone folds the legend under "Status colours".
  if (!(await legend.evaluate((el) => (el as HTMLDetailsElement).open))) await legend.locator("summary").click();
  const info = legend.getByRole("button", { name: "About moving appointments" });
  await expect(info).toBeVisible();
  // Named, and described by the sentence for screen readers whether the bubble is open or not; the sentence is no longer on screen.
  await expect(info).toHaveAccessibleDescription(/Booked and confirmed appointments can be dragged; the others are locked\./);
  const bubble = page.locator("[data-legend-info-text]");
  await expect(bubble).toHaveCount(0);

  if (test.info().project.use.hasTouch) {
    // Touch has no hover: a tap opens it, and it stays open.
    await info.tap();
    await expect(bubble.getByText(sentence, { exact: true })).toBeVisible();
    await page.waitForTimeout(600);
    await expect(bubble.getByText(sentence, { exact: true })).toBeVisible();
    // CLQ-38: the keyboard hint is not shown on a touch screen (it stays in the button's description).
    await expect(bubble.locator("[data-legend-info-keys]")).toBeHidden();
    await expect(info).toHaveAccessibleDescription(/press M to move.*Esc to cancel/);
  } else {
    await info.hover();
    await expect(bubble).toContainText(sentence);
    // CLQ-38: the keyboard move hint is no longer a line under the grid; it is in the bubble and in the description.
    await expect(page.locator("[data-calendar-keys]")).toHaveCount(0);
    await expect(bubble).toContainText("Keyboard: focus an appointment, press M to move");
    await expect(info).toHaveAccessibleDescription(/press M to move.*Esc to cancel/);
    await page.mouse.move(0, 0);
    await expect(bubble).toHaveCount(0);
    // Keyboard: focus opens it, Escape closes it.
    await info.focus();
    await expect(bubble).toContainText(sentence);
    await expect(info).toBeFocused();
  }
  await expectAxeClean(page, "[data-schedule-head]", "the head with the legend's bubble open");
  await page.keyboard.press("Escape");
  await expect(bubble).toHaveCount(0);
});

test("AC-4: a month that is not held is one read of its six weeks, without slots", async ({ page }) => {
  const clinic = await ownClinic();
  const date = weekdayWithNext(3);
  const far = addDays(date, 100);
  const reads = rangeReads(page);
  await open(page, clinic, `date=${date}&view=month`);
  await expect(page.locator(`[data-month-day="${date}"]`)).toBeVisible();
  expect(reads.filter((r) => r === `${monthRange(date)} counts`), "the page's own month came with the page").toEqual([]);
  await page.getByLabel("Go to date").fill(far);
  await expect(page.locator(`[data-month-day="${far}"]`)).toBeVisible({ timeout: 15_000 });
  expect(reads.filter((r) => r === `${monthRange(far)} counts`), "one read of the far month").toHaveLength(1);
  expect(reads.filter((r) => r.startsWith(monthRange(far)) && !r.endsWith("counts")), "the month never reads slots").toEqual([]);
});

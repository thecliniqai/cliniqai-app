/**
 * Page helpers for the Schedule and the booking, reschedule, cancel and no-show UIs (V2-08 08-04b): appointments are found by
 * the synthetic patient's name (`[data-appointment]`, in the day grid and in the agenda alike), and a click before React has
 * hydrated the screen is ignored, so `openSchedule` waits for it.
 */
import type { Locator, Page } from "@playwright/test";
import { expect } from "../fixtures";
import { run } from "./m0-data";
import type { UxCounter } from "./ux-counter";

/**
 * The Schedule in the page's main region. Not `[data-schedule]` alone: while the page streams, React keeps the server's copy in a hidden
 * `<div hidden id="S:0">` at the end of the body until it is revealed, and a strict locator matched both (CI 44924479177 follow-up, desktop-chrome:
 * "resolved to 2 elements", the hidden agenda copy and the hydrated day view).
 */
const SCHEDULE = "#main [data-schedule]";

/** Waits until React has hydrated the Schedule (its nodes carry a `__reactFiber$` key). */
export async function scheduleHydrated(page: Page): Promise<void> {
  await page.waitForFunction((selector) => {
    const el = document.querySelector(selector);
    return Boolean(el && Object.keys(el).some((key) => key.startsWith("__reactFiber$")));
  }, SCHEDULE);
}

/** Below 768 px the Schedule is the phone screen (CLQ-34): its own head, the List or the Timeline (tests/e2e/schedule/phone.spec.ts). */
export function isPhone(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 768;
}

/**
 * Opens the Schedule on `date` (setup: reaching a day is not counted) and waits for it to be on screen and hydrated. Below 768 px (CLQ-34) a query that
 * names no view opens the phone's Timeline (`view=day`: one doctor's calendar grid, as these specs drive it), and one that names no doctor opens the run
 * clinic's doctor there, whose appointments the specs seed and book.
 */
export async function openSchedule(page: Page, date?: string, query = ""): Promise<void> {
  const params = new URLSearchParams(query);
  if (date) params.set("date", date);
  const phone = isPhone(page);
  if (phone && !params.has("view")) params.set("view", "day");
  if (phone && !params.has("doctor") && !params.has("doctors")) params.set("doctor", run().tenantA.users.doctor.id);
  const q = params.toString();
  await page.goto(q ? `/schedule?${q}` : "/schedule");
  await page.locator(SCHEDULE).waitFor();
  await scheduleHydrated(page);
}

/** The appointment of the patient named `name` (a block on the calendar, or a card in the agenda). */
export function appointmentOf(page: Page, name: string): Locator {
  return page.locator("[data-appointment]").filter({ hasText: name });
}

/**
 * The actions of the appointment of `name`: on the calendar (CLQ-34) a click on its block opens its peek (the card with Confirm and the ⋯ menu, plus
 * Mark arrived and Start consult), which is returned; so does a tap on its row of the phone's List; in the agenda the card itself holds them.
 */
export async function openAppointment(page: Page, name: string, ux?: UxCounter): Promise<Locator> {
  const card = appointmentOf(page, name);
  const block = card.locator("[data-appointment-block], [data-list-row]");
  if ((await block.count()) === 0) return card;
  const peek = page.locator("[data-appointment-peek-panel]").filter({ hasText: name });
  if (!(await peek.isVisible())) {
    if (ux) await ux.click(block, "the appointment (open its peek)");
    else await block.click();
  }
  await expect(peek).toBeVisible();
  return peek;
}

/**
 * One of the Schedule's actions besides Book (Waitlist, Block time, Missed reminders, Go to date): a button in the head from 768 px; on a phone
 * (CLQ-34) an item of the head's ⋯ menu, which is opened first.
 */
export async function scheduleAction(page: Page, name: string | RegExp): Promise<Locator> {
  if (!isPhone(page)) return page.locator("[data-schedule-head]").getByRole("button", { name });
  await page.getByRole("button", { name: /^More options/ }).click();
  return page.getByRole("menu").getByRole("menuitem", { name });
}

/** Moves the Schedule to `date` with Go to date: the head's date field from 768 px; on a phone the ⋯ menu's Go to date sheet (CLQ-34). */
export async function goToDate(page: Page, date: string): Promise<void> {
  if (!isPhone(page)) {
    await page.getByLabel("Go to date").fill(date);
    return;
  }
  await (await scheduleAction(page, "Go to date")).click();
  const sheet = page.getByRole("dialog", { name: "Go to date" });
  await sheet.getByLabel("Date").fill(date);
  await sheet.getByRole("button", { name: "Go" }).click();
  await expect(sheet).toBeHidden();
}

export function bookingSheet(page: Page): Locator {
  return page.getByRole("dialog", { name: "Book appointment" });
}

export function moveSheet(page: Page): Locator {
  return page.getByRole("dialog", { name: "Move appointment" });
}

/** Opens the booking sheet from the Schedule's "Book appointment" link (counted) and waits for its slots. */
export async function openBookingSheet(page: Page, ux: UxCounter, date: string): Promise<Locator> {
  await openSchedule(page, date);
  await ux.click(page.getByRole("link", { name: "Book appointment" }), "Book appointment");
  const sheet = bookingSheet(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText("Loading doctors…")).toHaveCount(0);
  return sheet;
}

/** Finds the patient by name in the open booking sheet and picks them (type, Enter). */
export async function chooseExistingPatient(sheet: Locator, ux: UxCounter, patientName: string): Promise<void> {
  const search = sheet.getByRole("combobox", { name: "Patient" });
  await ux.fill(search, patientName, "Patient search");
  await expect(sheet.getByRole("option", { name: new RegExp(patientName) })).toBeVisible();
  await ux.press(search, "Enter", "Enter (pick the patient)");
  await expect(sheet.locator("[data-booking-patient]")).toContainText(patientName);
}

/** Waits for the sheet's free-slot list to load. */
export async function slotsLoaded(sheet: Locator): Promise<void> {
  await expect(sheet.getByText("Loading slots…")).toHaveCount(0);
  await expect(sheet.locator("[data-slot-section]")).toBeVisible();
}

const label12 = (time: string): string => {
  const [h, m] = time.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};

/**
 * Chooses the doctor and the time in an open booking or move sheet. A time in the free list is one click on its chip; any
 * other time goes through "Pick another time" (the command then refuses it when the doctor is off duty, blocked or booked).
 */
export async function setSlot(sheet: Locator, ux: UxCounter, time: string, doctorId: string): Promise<void> {
  const doctor = sheet.getByRole("combobox", { name: "Doctor" });
  if (await doctor.isVisible()) await ux.select(doctor, doctorId, "Doctor");
  await slotsLoaded(sheet);
  const chip = sheet.getByRole("radio", { name: label12(time), exact: true });
  if ((await chip.count()) > 0) {
    await ux.click(chip, `slot ${label12(time)}`);
    await expect(chip).toBeChecked();
    return;
  }
  await ux.click(sheet.getByRole("button", { name: "Pick another time" }), "Pick another time");
  await ux.fill(sheet.getByLabel("Other time"), time, "Other time");
}

export function conflictDialog(page: Page, title: string): Locator {
  return page.getByRole("alertdialog", { name: title });
}

/**
 * CLQ-9 (D5): picks the booked slot chip of `time` in an open booking or move sheet. A booked slot is listed inline with its count, its accessible name
 * "11:00 am, 1 booked"; `setSlot` (exact name "11:00 am") does not match it and would go through "Pick another time" instead.
 */
export async function pickBookedChip(sheet: Locator, ux: UxCounter, time: string, count: number): Promise<void> {
  await slotsLoaded(sheet);
  const chip = sheet.getByRole("radio", { name: `${label12(time)}, ${count} booked`, exact: true });
  await expect(chip).toBeVisible();
  await ux.click(chip, `booked slot ${label12(time)}`);
  await expect(chip).toBeChecked();
}

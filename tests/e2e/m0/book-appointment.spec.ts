/**
 * M0 characterisation flow 3 — book an appointment, including the overbook path (V2-02 plan 02-03b; FMP M0), on the
 * Schedule's booking sheet (V2-08 08-04b: the v1 calendar and its booking drawer are gone; the outcomes asserted are the same).
 *
 * 1. Booking a free, on-duty slot (default availability Mon–Sat 10:00–13:00, 17:00–21:00) creates one `visits` row
 *    `booked` at that instant for that doctor, not overbooked, shown on the Schedule for that day.
 * 2. Overbook path: booking a slot the doctor already has asks for confirmation ("Slot already booked"); confirming
 *    creates the booking flagged `is_overbooked`.
 * 3. Overbook path with a NEW patient: one patient row for that person, however many attempts the booking took. This was
 *    known v1 bug F-04 (the drawer called `createPatient` again on confirm, creating a duplicate); since V2-07 07-03 the
 *    patient is registered by the same command as the booking (`register_and_book`), so a refused slot registers nobody.
 *
 * CLQ-9 (approved D1-D7) adds, below the three flows above (kept unchanged):
 * 4. A booked slot is listed inline as "11:00 am, 1 booked"; picking it and pressing Book warns BEFORE anything is written, and confirming
 *    books a second visit in that slot, flagged overbooked. Same-time visits are shown in booking order (Schedule and Today) and get their own
 *    tokens at check-in.
 * 5. A time outside the doctor's hours on a working day warns with the doctor's hours first; "Book anyway" books it with the stored
 *    "Outside hours" marker (not overbooked), shown on the Schedule card, the Today row and the doctor's queue.
 * 6. The doctor's day off: the sheet shows the day-off alert and Book is disabled; a walk-in for that doctor on that day still succeeds.
 *
 * The sheet's times are the clinic's (IST) whatever zone the browser runs in; this file runs in Asia/Kolkata,
 * `shell/clinic-zone-hydration.spec.ts` in other zones. `ux` records the interaction counts of flow 1 and 2.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import {
  appToday,
  freeBookingDate,
  istDate,
  istInstant,
  patientsByName,
  run,
  seedPatient,
  seedVisit,
  syntheticPhoneDigits,
  testTag,
  tokenOf,
  visitsOf,
} from "../support/m0-data";
import { retireOwnDoctor, seedOwnDoctor } from "../support/own-doctor";
import { storageStatePath } from "../support/run-data";
import { appointmentOf, chooseExistingPatient, conflictDialog, openBookingSheet, pickBookedChip, setSlot, slotsLoaded } from "../support/schedule-page";
import { filterToday, openToday, rowInLane, rowOf, showLane } from "../support/today-page";

test.use({ storageState: storageStatePath("receptionist"), timezoneId: "Asia/Kolkata" });

test("book a free slot → booked visit at that time, visible on the Schedule", async ({ page, ux }) => {
  ux.flow("book-appointment", "Front desk books an existing patient into a free slot from the Schedule");
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const patientName = `E2E Synthetic Booked ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);
  const date = await freeBookingDate(tenantA.id, doctorId);

  const sheet = await openBookingSheet(page, ux, date);
  await chooseExistingPatient(sheet, ux, patientName);
  await setSlot(sheet, ux, "10:00", doctorId);
  await ux.click(sheet.getByRole("button", { name: "Book", exact: true }), "Book");

  // No overbook question for a free slot; the sheet closes and the appointment is on the Schedule.
  await expect(sheet).toHaveCount(0);
  await expect(conflictDialog(page, "Slot already booked")).toHaveCount(0);
  await expect(appointmentOf(page, patientName)).toBeVisible();
  ux.done();

  const visits = await visitsOf(tenantA.id, patient.id);
  expect(visits).toHaveLength(1);
  expect(visits[0]).toMatchObject({ status: "booked", origin_type: "scheduled", doctor_id: doctorId, is_overbooked: false });
  expect(new Date(visits[0].scheduled_at!).getTime()).toBe(new Date(istInstant(date, "10:00")).getTime());
});

test("overbook path: a taken slot asks for confirmation; confirming books it flagged overbooked", async ({ page, ux }) => {
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const tag = testTag();
  const date = await freeBookingDate(tenantA.id, doctorId);

  // The slot is already taken by another patient.
  const other = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Slot Holder ${tag}`);
  await seedVisit({
    tenantId: tenantA.id,
    patientId: other.id,
    doctorId,
    createdBy: tenantA.users.owner.id,
    status: "booked",
    originType: "scheduled",
    scheduledAt: istInstant(date, "11:00"),
  });
  const patientName = `E2E Synthetic Overbooked ${tag}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);

  const sheet = await openBookingSheet(page, ux, date);
  await chooseExistingPatient(sheet, ux, patientName);
  await setSlot(sheet, ux, "11:00", doctorId);
  await ux.click(sheet.getByRole("button", { name: "Book", exact: true }), "Book");

  const confirm = conflictDialog(page, "Slot already booked");
  await expect(confirm).toBeVisible();
  // Nothing is booked until the conflict is confirmed.
  expect(await visitsOf(tenantA.id, patient.id)).toHaveLength(0);

  await ux.click(confirm.getByRole("button", { name: "Confirm overbooking" }), "Confirm overbooking");
  await expect(confirm).toHaveCount(0);
  await expect(appointmentOf(page, patientName)).toBeVisible();

  const visits = await visitsOf(tenantA.id, patient.id);
  expect(visits).toHaveLength(1);
  expect(visits[0]).toMatchObject({ status: "booked", doctor_id: doctorId, is_overbooked: true });
  expect(new Date(visits[0].scheduled_at!).getTime()).toBe(new Date(istInstant(date, "11:00")).getTime());
});

// The receptionist cannot create patients in v1 (F-01), so the owner exercises the new-patient path.
test.describe("owner", () => {
  test.use({ storageState: storageStatePath("owner") });

  test("overbook path with a new patient creates exactly one patient (F-04 fixed by register_and_book, V2-07)", async ({ page, ux }) => {
    const { tenantA } = run();
    const doctorId = tenantA.users.doctor.id;
    const tag = testTag();
    const date = await freeBookingDate(tenantA.id, doctorId);

    const other = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Slot Holder ${tag}`);
    await seedVisit({
      tenantId: tenantA.id,
      patientId: other.id,
      doctorId,
      createdBy: tenantA.users.owner.id,
      status: "booked",
      originType: "scheduled",
      scheduledAt: istInstant(date, "12:00"),
    });
    const newName = `E2E Synthetic New Overbook ${tag}`;
    const phoneDigits = syntheticPhoneDigits();

    const sheet = await openBookingSheet(page, ux, date);
    // New patient inside the booking: type the name, "Register as new patient", the slot, the mobile number, age and sex.
    await ux.fill(sheet.getByRole("combobox", { name: "Patient" }), newName, "Patient search");
    await ux.click(sheet.getByRole("option", { name: /Register as new patient/ }), "Register as new patient");
    await setSlot(sheet, ux, "12:00", doctorId);
    await ux.fill(sheet.getByRole("textbox", { name: "Mobile number" }), phoneDigits, "Mobile number");
    await ux.fill(sheet.getByRole("textbox", { name: "Age" }), "41", "Age");
    await ux.click(sheet.getByRole("radio", { name: "Male", exact: true }), "Sex");
    await ux.click(sheet.getByRole("button", { name: "Register and book" }), "Register and book");

    const confirm = conflictDialog(page, "Slot already booked");
    await expect(confirm).toBeVisible();
    await ux.click(confirm.getByRole("button", { name: "Confirm overbooking" }), "Confirm overbooking");
    await expect(confirm).toHaveCount(0);
    await expect(appointmentOf(page, newName)).toBeVisible();

    // One patient row for this person, booked once, flagged overbooked.
    const patients = await patientsByName(tenantA.id, newName);
    expect(patients.map((p) => p.phone), "exactly one patient row for the new patient").toEqual([`+91${phoneDigits}`]);
    const visits = await visitsOf(tenantA.id, patients[0].id);
    expect(visits, "the patient is booked once").toHaveLength(1);
    expect(visits[0].is_overbooked, "the booking is flagged overbooked").toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// CLQ-9: outside the doctor's hours, booked slots, and the day off.

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function expectAxeClean(page: Page, selector: string, where: string): Promise<void> {
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).include(selector).analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

/** The two CLQ-9 flags of a visit, read back with the service role. */
async function flagsOf(visitId: string): Promise<{ is_overbooked: boolean; booked_outside_hours: boolean }> {
  const { data, error } = await getAdminClient().from("visits").select("is_overbooked, booked_outside_hours").eq("id", visitId).single();
  if (error || !data) throw new Error(`clq9 read: visit flags: ${error?.message}`);
  return data as unknown as { is_overbooked: boolean; booked_outside_hours: boolean };
}

/** A booked visit for today at clinic `time` with `doctorId`, inserted as overbooked so it never collides with another spec's slot. */
async function seedTodayVisit(name: string, time: string, doctorId: string): Promise<string> {
  const { tenantA } = run();
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, name);
  const { data, error } = await getAdminClient()
    .from("visits")
    .insert({
      tenant_id: tenantA.id,
      patient_id: patient.id,
      doctor_id: doctorId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: istInstant(appToday(), time),
      is_overbooked: true,
      estimated_duration_minutes: 15,
      created_by: tenantA.users.receptionist.id,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`clq9 seed: today visit: ${error?.message}`);
  return (data as { id: string }).id;
}

/** The next Sunday (the default schedule's day off) within the booking sheet's 21-day strip. */
function nextSunday(): string {
  for (let offset = 1; offset <= 7; offset++) {
    const date = istDate(offset);
    if (new Date(`${date}T12:00:00+05:30`).getUTCDay() === 0) return date;
  }
  throw new Error("no Sunday in the next week");
}

test("CLQ-9 booked chip: listed inline with its count, warned before any write, confirmed as an overbooking", async ({ page, ux }) => {
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const tag = testTag();
  const date = await freeBookingDate(tenantA.id, doctorId);
  // The holder's name sorts after the new patient's: booking order, not the name, puts the holder first.
  const holderName = `E2E Synthetic Zz Holder ${tag}`;
  const holder = await seedPatient(tenantA.id, tenantA.users.owner.id, holderName);
  await seedVisit({ tenantId: tenantA.id, patientId: holder.id, doctorId, createdBy: tenantA.users.owner.id, status: "booked", originType: "scheduled", scheduledAt: istInstant(date, "11:00") });
  const patientName = `E2E Synthetic Aa Second ${tag}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);

  const sheet = await openBookingSheet(page, ux, date);
  await chooseExistingPatient(sheet, ux, patientName);
  const doctor = sheet.getByRole("combobox", { name: "Doctor" });
  if (await doctor.isVisible()) await ux.select(doctor, doctorId, "Doctor");
  await pickBookedChip(sheet, ux, "11:00", 1);
  await expect(sheet.getByText("11:00 am already has 1 appointment. Booking it overbooks the slot.")).toBeVisible();
  await ux.click(sheet.getByRole("button", { name: "Book", exact: true }), "Book");

  const confirm = conflictDialog(page, "Slot already booked");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("1 appointment is already booked at 11:00 am.");
  // The warning comes before the booking: nothing is written while the dialog is open.
  expect(await visitsOf(tenantA.id, patient.id)).toHaveLength(0);
  await expectAxeClean(page, "[role=alertdialog]", "booked-slot warning");

  await ux.click(confirm.getByRole("button", { name: "Confirm overbooking" }), "Confirm overbooking");
  await expect(confirm).toHaveCount(0);
  await expect(sheet).toHaveCount(0);

  const [visit] = await visitsOf(tenantA.id, patient.id);
  expect(visit).toMatchObject({ status: "booked", doctor_id: doctorId, is_overbooked: true });
  expect(new Date(visit.scheduled_at!).getTime()).toBe(new Date(istInstant(date, "11:00")).getTime());
  const [held] = await visitsOf(tenantA.id, holder.id);
  expect(held.is_overbooked, "the holder keeps its slot").toBe(false);

  // Both are on the Schedule, the earlier booking first.
  await expect(appointmentOf(page, patientName)).toBeVisible();
  await expect(appointmentOf(page, holderName)).toBeVisible();
  const order = await page.locator("[data-appointment]").filter({ hasText: tag }).filter({ visible: true }).allTextContents();
  expect(order.map((t) => (t.includes(holderName) ? "holder" : "second"))).toEqual(["holder", "second"]);
});

test("CLQ-9 same slot today: the Booked lane is in booking order and each visit gets its own token at check-in", async ({ page }) => {
  const { tenantA } = run();
  const tag = testTag();
  const first = `E2E Synthetic Zz First ${tag}`;
  const second = `E2E Synthetic Aa Second ${tag}`;
  const firstId = await seedTodayVisit(first, "21:00", tenantA.users.doctor.id);
  const secondId = await seedTodayVisit(second, "21:00", tenantA.users.doctor.id);

  await openToday(page);
  await filterToday(page, tag);
  await showLane(page, "Booked");
  const rows = page.locator('[data-lane="booked"] [data-queue-row]').filter({ hasText: tag }).filter({ visible: true });
  await expect(rows).toHaveCount(2);
  const names = await rows.allTextContents();
  expect(names.map((t) => (t.includes(first) ? "first" : "second"))).toEqual(["first", "second"]);

  for (const name of [first, second]) {
    const row = rowInLane(page, "booked", name).filter({ visible: true });
    await row.getByRole("button", { name: `Check in ${name}` }).click();
    await expect(rowOf(page, name).getByRole("button", { name: `Check in ${name}` })).toHaveCount(0);
  }
  await expect.poll(async () => (await tokenOf(secondId))?.token_number ?? null).not.toBeNull();
  const a = await tokenOf(firstId);
  const b = await tokenOf(secondId);
  expect(a!.token_number).not.toBe(b!.token_number);
  expect(b!.token_number).toBeGreaterThan(a!.token_number);
});

test("CLQ-9 outside hours: warned with the doctor's hours before any write; Book anyway stores the marker, not an overbooking", async ({ page, ux }) => {
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const tag = testTag();
  const date = await freeBookingDate(tenantA.id, doctorId);
  const patientName = `E2E Synthetic Outside ${tag}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);

  const sheet = await openBookingSheet(page, ux, date);
  await chooseExistingPatient(sheet, ux, patientName);
  await setSlot(sheet, ux, "15:00", doctorId);
  await ux.click(sheet.getByRole("button", { name: "Book", exact: true }), "Book");

  const confirm = conflictDialog(page, "Outside doctor's hours");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(/Outside .+'s hours \(10:00 am to 1:00 pm and 5:00 pm to 9:00 pm\)\./);
  expect(await visitsOf(tenantA.id, patient.id)).toHaveLength(0);

  await ux.click(confirm.getByRole("button", { name: "Book anyway" }), "Book anyway");
  await expect(confirm).toHaveCount(0);
  await expect(sheet).toHaveCount(0);

  const [visit] = await visitsOf(tenantA.id, patient.id);
  expect(new Date(visit.scheduled_at!).getTime()).toBe(new Date(istInstant(date, "15:00")).getTime());
  expect(await flagsOf(visit.id)).toEqual({ is_overbooked: false, booked_outside_hours: true });
  await expect(appointmentOf(page, patientName).filter({ visible: true }).locator("[data-outside-hours-flag], [data-outside-hours-icon]")).toBeVisible();
});

test("CLQ-9 outside hours on Today: the front desk row carries the marker", async ({ page }) => {
  const { tenantA } = run();
  const name = `E2E Synthetic Today Outside ${testTag()}`;
  const visitId = await seedTodayVisit(name, "15:00", tenantA.users.doctor.id);
  expect((await flagsOf(visitId)).booked_outside_hours, "the trigger stores the marker").toBe(true);

  await openToday(page);
  await filterToday(page, name);
  await showLane(page, "Booked");
  const row = rowOf(page, name).filter({ visible: true });
  await expect(row.locator("[data-outside-hours-flag]")).toHaveText("Outside hours");
  await expectAxeClean(page, "#main", "Today row with the outside-hours flag");
});

test.describe("doctor", () => {
  test.use({ storageState: storageStatePath("doctor") });

  test("CLQ-9 outside hours in the doctor's queue: the marker shows", async ({ page }) => {
    const { tenantA } = run();
    const name = `E2E Synthetic Queue Outside ${testTag()}`;
    await seedTodayVisit(name, "15:00", tenantA.users.doctor.id);
    await openToday(page);
    await filterToday(page, name);
    await showLane(page, "Booked");
    await expect(rowOf(page, name).filter({ visible: true }).locator("[data-outside-hours-flag]")).toBeVisible();
  });
});

test("CLQ-9 day off: the sheet says so and Book is disabled; nothing is booked", async ({ page, ux }) => {
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const patientName = `E2E Synthetic Day Off ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);
  const sunday = nextSunday();

  const sheet = await openBookingSheet(page, ux, sunday);
  await chooseExistingPatient(sheet, ux, patientName);
  const doctor = sheet.getByRole("combobox", { name: "Doctor" });
  if (await doctor.isVisible()) await ux.select(doctor, doctorId, "Doctor");
  await slotsLoaded(sheet);
  await expect(sheet.locator("[data-day-off]")).toContainText("is off on Sunday. Appointments can't be booked on a day off.");
  await expect(sheet.locator("[data-slot-picker]")).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Pick another time" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Book", exact: true })).toBeDisabled();
  expect(await visitsOf(tenantA.id, patient.id)).toHaveLength(0);
});

test("CLQ-9 day off: a walk-in for the doctor on their day off is still added", async ({ page, ux }) => {
  const { tenantA } = run();
  // A doctor of this test whose weekly schedule has today off (the run's doctor works every day but Sunday).
  const own = await seedOwnDoctor("DayOff");
  try {
    const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
    const todayName = weekdays[new Date(`${appToday()}T12:00:00+05:30`).getUTCDay()];
    const schedule = Object.fromEntries(
      weekdays.map((d) => [d, d === todayName ? { enabled: false, shifts: [] } : { enabled: true, shifts: [{ start: "10:00", end: "13:00" }] }]),
    );
    const { error } = await getAdminClient().from("memberships").update({ availability_schedule: schedule }).eq("tenant_id", tenantA.id).eq("user_id", own.id);
    if (error) throw new Error(`clq9 seed: schedule: ${error.message}`);
    const patientName = `E2E Synthetic Day Off Walk-in ${testTag()}`;
    const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);

    // Booking today with this doctor is refused up front.
    const booking = await openBookingSheet(page, ux, appToday());
    await chooseExistingPatient(booking, ux, patientName);
    await ux.select(booking.getByRole("combobox", { name: "Doctor" }), own.id, "Doctor");
    await slotsLoaded(booking);
    await expect(booking.locator("[data-day-off]")).toBeVisible();
    await expect(booking.getByRole("button", { name: "Book", exact: true })).toBeDisabled();

    // The walk-in is not.
    await openToday(page);
    await ux.click(page.getByRole("link", { name: "Add walk-in" }), "Add walk-in");
    const sheet = page.getByRole("dialog", { name: "Add walk-in" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText("Loading doctors…")).toHaveCount(0);
    await ux.fill(sheet.getByRole("combobox", { name: "Patient" }), patientName, "Patient");
    await expect(sheet.getByRole("option", { name: new RegExp(patientName) })).toBeVisible();
    await ux.press(sheet.getByRole("combobox", { name: "Patient" }), "Enter", "Enter (pick the patient)");
    await expect(sheet.locator("[data-walkin-patient]")).toContainText(patientName);
    await ux.select(sheet.getByRole("combobox", { name: "Doctor" }), own.id, "Doctor");
    await ux.click(sheet.getByRole("button", { name: "Add to queue" }), "Add to queue");
    await expect(page.getByRole("dialog", { name: "Add walk-in" })).toHaveCount(0);

    const visits = await visitsOf(tenantA.id, patient.id);
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ origin_type: "walk_in", status: "waiting", doctor_id: own.id });
  } finally {
    await retireOwnDoctor(own);
  }
});


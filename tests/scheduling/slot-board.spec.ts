/**
 * CLQ-9 (migration 000196): the slot board and the slot check, through their services (`getSlotBoard`, `checkSlot`) with an explicit
 * context, against the local stack.
 *   - the board: every grid slot with its booked count (overbooked visits counted; cancelled and the excluded visit not), held (a
 *     regular booking overlaps), the weekday's shifts and the day off;
 *   - the check: day off, outside hours, blocked, held, the booked count, a time that has passed;
 *   - FORBIDDEN without appointments:view, VALIDATION_FAILED for a bad id, date, instant or duration (before the database);
 *   - the clinic comes from the session: asking about another clinic's doctor gives an empty board and NOT_FOUND (no tenant parameter
 *     exists).
 * Every slot is in March 2031 (IST). Synthetic data only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { UserRole } from "@/lib/db/types";
import { SLOT_BOARD_MESSAGES, checkSlot, getSlotBoard } from "@/features/visits/scheduling-service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { seedBlock, seedBookedVisit, seedPatient, setSchedule, weekSchedule } from "../helpers/front-desk-commands";

// Monday 3 Mar 2031 and the Sunday after it (IST).
const MONDAY = "2031-03-03";
const SUNDAY = "2031-03-09";

/** The instant of IST wall-clock `h:mm` on `day`. */
function ist(day: string, h: number, mm = 0): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, h, mm) - 330 * 60_000).toISOString();
}

let tenantA: SeededTenant;
let tenantB: SeededTenant;
let desk: SeededTenant;
let doctor: SeededTenant;
let regular: string;

beforeAll(async () => {
  tenantA = await seedTenantWithOwner("CI Slot Board Clinic A");
  tenantB = await seedTenantWithOwner("CI Slot Board Clinic B");
  desk = await addMemberToTenant(tenantA.tenantId, "receptionist");
  doctor = await addMemberToTenant(tenantA.tenantId, "doctor");
  // Monday-Saturday 10:00-12:00, Sunday off; 15-minute slots.
  await setSchedule(tenantA.tenantId, doctor.userId, weekSchedule([{ start: "10:00", end: "12:00" }], { sunday: false }), 15);
  // 10:00 a regular booking and an overbooking; 10:15 an overbooking only; 10:30 a cancelled visit; 11:00-11:30 a block.
  regular = await seedBookedVisit(tenantA, await seedPatient(tenantA), doctor.userId, ist(MONDAY, 10, 0));
  await seedBookedVisit(tenantA, await seedPatient(tenantA), doctor.userId, ist(MONDAY, 10, 0), { is_overbooked: true });
  await seedBookedVisit(tenantA, await seedPatient(tenantA), doctor.userId, ist(MONDAY, 10, 15), { is_overbooked: true });
  await seedBookedVisit(tenantA, await seedPatient(tenantA), doctor.userId, ist(MONDAY, 10, 30), { status: "cancelled" });
  await seedBlock(tenantA, ist(MONDAY, 11, 0), ist(MONDAY, 11, 30), doctor.userId);
});

describe("getSlotBoard", () => {
  it("lists every grid slot outside the block with its booked count and hold, and the weekday's shifts", async () => {
    const res = await getSlotBoard(ctxFor(desk), doctor.userId, MONDAY);
    if (!res.ok) throw new Error(res.error.code);
    expect(res.value.dayOff).toBe(false);
    expect(res.value.shifts).toEqual([{ start: "10:00", end: "12:00" }]);
    expect(res.value.slots).toEqual([
      { start: ist(MONDAY, 10, 0), end: ist(MONDAY, 10, 15), booked: 2, held: true },
      { start: ist(MONDAY, 10, 15), end: ist(MONDAY, 10, 30), booked: 1, held: false },
      { start: ist(MONDAY, 10, 30), end: ist(MONDAY, 10, 45), booked: 0, held: false },
      { start: ist(MONDAY, 10, 45), end: ist(MONDAY, 11, 0), booked: 0, held: false },
      { start: ist(MONDAY, 11, 30), end: ist(MONDAY, 11, 45), booked: 0, held: false },
      { start: ist(MONDAY, 11, 45), end: ist(MONDAY, 12, 0), booked: 0, held: false },
    ]);
  });

  it("the visit being moved is left out of the count and the hold", async () => {
    const res = await getSlotBoard(ctxFor(desk), doctor.userId, MONDAY, regular);
    if (!res.ok) throw new Error(res.error.code);
    expect(res.value.slots[0]).toEqual({ start: ist(MONDAY, 10, 0), end: ist(MONDAY, 10, 15), booked: 1, held: false });
  });

  it("a day off answers dayOff with no slot", async () => {
    const res = await getSlotBoard(ctxFor(desk), doctor.userId, SUNDAY);
    expect(res).toEqual({ ok: true, value: { dayOff: true, shifts: [], slots: [] } });
  });

  it("the clinic comes from the session: clinic B's doctor asked from A gives an empty board, never B's day", async () => {
    await seedBookedVisit(tenantB, await seedPatient(tenantB), tenantB.userId, ist(MONDAY, 10, 0));
    expect(await getSlotBoard(ctxFor(desk), tenantB.userId, MONDAY)).toEqual({ ok: true, value: { dayOff: false, shifts: [], slots: [] } });
    // The same doctor from B's own session has a board (the default hours, with the 10:00 booking held).
    const own = await getSlotBoard(ctxFor(tenantB), tenantB.userId, MONDAY);
    if (!own.ok) throw new Error(own.error.code);
    expect(own.value.slots.find((s) => s.start === ist(MONDAY, 10, 0))).toMatchObject({ booked: 1, held: true });
  });

  it("FORBIDDEN without appointments:view and VALIDATION_FAILED for a bad doctor, date or excluded visit, before the database", async () => {
    const noView = ctxFor({ ...desk, roles: ["patient" as unknown as UserRole] });
    expect(await getSlotBoard(noView, doctor.userId, MONDAY)).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "FORBIDDEN", message: SLOT_BOARD_MESSAGES.FORBIDDEN }),
    });
    for (const [doctorId, date, exclude] of [
      ["not-a-uuid", MONDAY, undefined],
      [doctor.userId, "2031-3-3", undefined],
      [doctor.userId, MONDAY, "nope"],
    ] as const) {
      expect(await getSlotBoard(ctxFor(desk), doctorId, date, exclude), `${doctorId} ${date} ${exclude}`).toEqual({
        ok: false,
        error: expect.objectContaining({ code: "VALIDATION_FAILED", message: SLOT_BOARD_MESSAGES.VALIDATION_FAILED }),
      });
    }
  });
});

describe("checkSlot", () => {
  const check = (scheduled_at: string, over: { duration_minutes?: number; exclude_visit_id?: string; doctor_id?: string } = {}) =>
    checkSlot(ctxFor(desk), { doctor_id: doctor.userId, scheduled_at, duration_minutes: 15, ...over });

  it("names each cause: outside hours, held (with the overbooked visit counted), overbooked only, blocked, day off, in the past", async () => {
    const shifts = [{ start: "10:00", end: "12:00" }];
    expect(await check(ist(MONDAY, 14, 0))).toEqual({
      ok: true,
      value: { dayOff: false, outsideHours: true, blocked: false, held: false, booked: 0, inPast: false, shifts },
    });
    expect(await check(ist(MONDAY, 10, 0))).toEqual({
      ok: true,
      value: { dayOff: false, outsideHours: false, blocked: false, held: true, booked: 2, inPast: false, shifts },
    });
    expect(await check(ist(MONDAY, 10, 15))).toMatchObject({ ok: true, value: { held: false, booked: 1 } });
    expect(await check(ist(MONDAY, 10, 0), { exclude_visit_id: regular })).toMatchObject({ ok: true, value: { held: false, booked: 1 } });
    expect(await check(ist(MONDAY, 11, 15))).toMatchObject({ ok: true, value: { blocked: true, outsideHours: false, held: false } });
    // 11:45 for 30 minutes runs past the 12:00 end of the shift.
    expect(await check(ist(MONDAY, 11, 45), { duration_minutes: 30 })).toMatchObject({ ok: true, value: { outsideHours: true } });
    expect(await check(ist(SUNDAY, 11, 0))).toMatchObject({ ok: true, value: { dayOff: true, outsideHours: true, shifts: [] } });
    expect(await check(new Date(Date.now() - 3_600_000).toISOString())).toMatchObject({ ok: true, value: { inPast: true } });
  });

  it("the clinic comes from the session: another clinic's doctor, or a member who is not a clinician, is NOT_FOUND", async () => {
    for (const doctor_id of [tenantB.userId, desk.userId]) {
      expect(await check(ist(MONDAY, 10, 0), { doctor_id }), doctor_id).toEqual({
        ok: false,
        error: expect.objectContaining({ code: "NOT_FOUND", message: SLOT_BOARD_MESSAGES.NOT_FOUND }),
      });
    }
  });

  it("FORBIDDEN without appointments:view; VALIDATION_FAILED for a bad doctor, instant, duration or excluded visit", async () => {
    const noView = ctxFor({ ...desk, roles: ["patient" as unknown as UserRole] });
    expect(await checkSlot(noView, { doctor_id: doctor.userId, scheduled_at: ist(MONDAY, 10, 0), duration_minutes: 15 })).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    for (const over of [
      { doctor_id: "not-a-uuid" },
      { scheduled_at: "tomorrow at ten" },
      { duration_minutes: 4 },
      { duration_minutes: 481 },
      { duration_minutes: 7.5 },
      { exclude_visit_id: "nope" },
    ]) {
      expect(await checkSlot(ctxFor(desk), { doctor_id: doctor.userId, scheduled_at: ist(MONDAY, 10, 0), duration_minutes: 15, ...over }), JSON.stringify(over)).toEqual({
        ok: false,
        error: expect.objectContaining({ code: "VALIDATION_FAILED", message: SLOT_BOARD_MESSAGES.VALIDATION_FAILED }),
      });
    }
  });
});

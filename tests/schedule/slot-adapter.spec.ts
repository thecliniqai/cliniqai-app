import { afterEach, describe, expect, it } from "vitest";
import { clinicHHmm, earliestSlot, slotInstant, toPickerSlots } from "@/components/front-desk/slot-adapter";

/**
 * The slot adapter is the one place that turns the database's UTC slot instants into the clinic's `HH:mm` and back
 * (V2-08 08-04b, ADR-016). Whatever zone the process or the browser runs in, 10:00 am IST is 10:00 on the picker and
 * 04:30Z on the wire.
 */
const IST = "Asia/Kolkata";
const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe.each(["UTC", "America/Los_Angeles", "Asia/Kolkata"])("with the process zone %s", (zone) => {
  it("shows a 04:30Z slot as 10:00 in the clinic's zone and sends 10:00 as 04:30Z", () => {
    process.env.TZ = zone;
    const slots = toPickerSlots([{ start: "2026-12-01T04:30:00.000Z", end: "2026-12-01T04:45:00.000Z" }], IST);
    expect(slots).toEqual([{ time: "10:00" }]);
    expect(slotInstant("2026-12-01", "10:00", IST)).toBe("2026-12-01T04:30:00.000Z");
  });

  it("keeps the clinic date line: 00:30 IST is 19:00Z of the day before", () => {
    process.env.TZ = zone;
    expect(clinicHHmm("2026-11-30T19:00:00.000Z", IST)).toBe("00:30");
    expect(slotInstant("2026-12-01", "00:30", IST)).toBe("2026-11-30T19:00:00.000Z");
  });

  it("is the identity round trip for every quarter hour of an evening shift", () => {
    process.env.TZ = zone;
    for (const time of ["17:00", "17:15", "20:45"]) {
      expect(clinicHHmm(slotInstant("2026-12-02", time, IST), IST)).toBe(time);
    }
  });
});

describe("toPickerSlots and earliestSlot", () => {
  it("sorts, drops duplicates and names the earliest", () => {
    const slots = toPickerSlots(
      [
        { start: "2026-12-01T12:00:00.000Z", end: "2026-12-01T12:15:00.000Z" },
        { start: "2026-12-01T04:30:00.000Z", end: "2026-12-01T04:45:00.000Z" },
        { start: "2026-12-01T04:30:00.000Z", end: "2026-12-01T04:45:00.000Z" },
      ],
      IST,
    );
    expect(slots.map((s) => s.time)).toEqual(["10:00", "17:30"]);
    expect(earliestSlot(slots)).toBe("10:00");
    expect(earliestSlot([])).toBeNull();
  });
});

describe("slotLengths", () => {
  it("is each slot's length by its clinic time", async () => {
    const { slotLengths } = await import("@/components/front-desk/slot-adapter");
    const lengths = slotLengths(
      [
        { start: "2026-12-01T04:30:00.000Z", end: "2026-12-01T05:00:00.000Z" },
        { start: "2026-12-01T05:00:00.000Z", end: "2026-12-01T05:15:00.000Z" },
      ],
      IST,
    );
    expect([...lengths]).toEqual([["10:00", 30], ["10:30", 15]]);
  });
});

describe.each(["UTC", "America/Los_Angeles"])("CLQ-9 board helpers with the process zone %s", (zone) => {
  // 00:30 IST on 1 Dec is 19:00Z on 30 Nov; 10:00 IST is 04:30Z; 11:00 IST is 05:30Z.
  const slots = [
    { start: "2026-12-01T05:30:00.000Z", end: "2026-12-01T05:45:00.000Z", booked: 2, held: true },
    { start: "2026-11-30T19:00:00.000Z", end: "2026-11-30T19:15:00.000Z", booked: 0, held: false },
    { start: "2026-12-01T04:30:00.000Z", end: "2026-12-01T05:00:00.000Z", booked: 0, held: false },
    { start: "2026-12-01T06:00:00.000Z", end: "2026-12-01T06:15:00.000Z", booked: 1, held: false },
  ];

  it("boardPickerSlots: clinic HH:mm with the count, ascending; the 00:30 IST slot sits on its IST date at 00:30", async () => {
    process.env.TZ = zone;
    const { boardPickerSlots } = await import("@/components/front-desk/slot-adapter");
    expect(boardPickerSlots(slots, IST)).toEqual([
      { time: "00:30", booked: 0 },
      { time: "10:00", booked: 0 },
      { time: "11:00", booked: 2 },
      { time: "11:30", booked: 1 },
    ]);
  });

  it("freeTimes: only slots nobody is booked in (a slot holding only overbooked visits is not free)", async () => {
    process.env.TZ = zone;
    const { freeTimes, boardLengths } = await import("@/components/front-desk/slot-adapter");
    expect(freeTimes(slots, IST)).toEqual(["00:30", "10:00"]);
    expect(boardLengths(slots, IST).get("10:00")).toBe(30);
  });

  it("toBoardView drops started slots and keeps counts and lengths by clinic time", async () => {
    process.env.TZ = zone;
    const { toBoardView, viewFreeSlots, viewPickerSlots } = await import("@/components/front-desk/slot-adapter");
    const view = toBoardView({ dayOff: false, shifts: [{ start: "10:00:00", end: "13:00:00" }], slots }, IST, Date.parse("2026-12-01T00:00:00.000Z"));
    expect([...view.byTime.keys()].sort()).toEqual(["10:00", "11:00", "11:30"]);
    expect(view.byTime.get("11:00")).toEqual({ booked: 2, held: true, minutes: 15 });
    expect(view.shifts).toEqual([{ start: "10:00", end: "13:00" }]);
    expect(viewFreeSlots(view)).toEqual([{ time: "10:00", minutes: 30 }]);
    expect(viewPickerSlots(view).map((s) => s.time)).toEqual(["10:00", "11:00", "11:30"]);
  });
});

describe("formatShifts (D7: the design-system time format)", () => {
  it("joins the day's shifts", async () => {
    const { formatShifts } = await import("@/components/front-desk/slot-adapter");
    expect(
      formatShifts([
        { start: "10:00", end: "13:00" },
        { start: "17:00", end: "21:00" },
      ]),
    ).toBe("10:00 am to 1:00 pm and 5:00 pm to 9:00 pm");
    expect(formatShifts([{ start: "09:00", end: "12:30" }])).toBe("9:00 am to 12:30 pm");
    expect(formatShifts([])).toBe("");
  });
});

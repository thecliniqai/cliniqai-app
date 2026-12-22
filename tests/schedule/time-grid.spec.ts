/**
 * CLQ-34: the calendar's model (`features/schedule/time-grid.ts`) and the remembered view (`features/schedule/prefs.ts`). The drop check is what the
 * screen refuses before anything is sent (a past time, a closed day, blocked time, outside the hours) and what it warns about (an overlap); the command
 * checks again.
 */
import { describe, expect, it } from "vitest";
import type { ScheduleAppointment, ScheduleBlockView } from "@/features/schedule/schema";
import {
  axisFor,
  buildGrid,
  canDrag,
  checkDrop,
  doctorsParam,
  initialsOf,
  offBands,
  sameSpot,
  selectedDoctors,
  snapMinute,
  type DayInput,
} from "@/features/schedule/time-grid";
import { DEFAULT_SCHEDULE_PREF, doctorsOfPref, marksOf, readPhonePref, readSchedulePref, userMark, timelineOfPref, withPhonePref, withSchedulePref } from "@/features/schedule/prefs";

const TZ = "Asia/Kolkata";
const DATE = "2030-03-12"; // a Tuesday, far in the future
const DOC_A = "00000000-0000-4000-8000-00000000000a";
const DOC_B = "00000000-0000-4000-8000-00000000000b";

function appt(over: Partial<ScheduleAppointment> & Pick<ScheduleAppointment, "visitId" | "time" | "minutes">): ScheduleAppointment {
  const [h, m] = over.time.split(":").map(Number) as [number, number];
  const end = h * 60 + m + over.minutes;
  return {
    patientId: "p",
    name: `Synthetic ${over.visitId}`,
    doctorId: DOC_A,
    doctorName: "Dr. A",
    endTime: `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`,
    status: "booked",
    overbooked: false,
    outsideHours: false,
    bookedAt: null,
    confirmed: false,
    actions: ["reschedule", "cancel"],
    canConfirm: true,
    rowVersion: 1,
    ...over,
  };
}

const SHIFTS = [
  { start: "09:00", end: "13:30" },
  { start: "17:00", end: "21:00" },
];

function day(over: Partial<DayInput> = {}): DayInput {
  return {
    date: DATE,
    appointments: [],
    blocks: [],
    free: [],
    shifts: new Map([
      [DOC_A, SHIFTS],
      [DOC_B, [{ start: "10:00", end: "14:00" }]],
    ]),
    ...over,
  };
}

const block = (over: Partial<ScheduleBlockView>): ScheduleBlockView => ({ id: "b1", doctorId: DOC_A, time: "11:00", endTime: "12:00", allDay: false, reason: null, ...over });
const now = new Date("2030-03-01T00:00:00Z");
const ctx = (d: DayInput, visitId = "v1") => ({ now, timeZone: TZ, doctorName: "Dr. A", day: d, visitId });

describe("canDrag (D2)", () => {
  it("moves only a booked or confirmed appointment the state machine offers a move for, to a role that edits appointments", () => {
    expect(canDrag(appt({ visitId: "v", time: "10:00", minutes: 15 }), true)).toBe(true);
    expect(canDrag(appt({ visitId: "v", time: "10:00", minutes: 15, status: "confirmed" }), true)).toBe(true);
    for (const status of ["waiting", "in_consultation", "completed", "no_show", "cancelled"] as const) {
      expect(canDrag(appt({ visitId: "v", time: "10:00", minutes: 15, status }), true), status).toBe(false);
    }
    expect(canDrag(appt({ visitId: "v", time: "10:00", minutes: 15 }), false)).toBe(false);
    expect(canDrag(appt({ visitId: "v", time: "10:00", minutes: 15, actions: ["cancel"] }), true)).toBe(false);
  });
});

describe("checkDrop", () => {
  const target = (start: number, minutes = 15, doctorId = DOC_A, date = DATE) => ({ doctorId, date, start, minutes });

  it("allows a free time inside a shift, with no overlap", () => {
    expect(checkDrop(target(10 * 60), ctx(day()))).toEqual({ ok: true, overlaps: [] });
  });

  it("refuses a time that has passed", () => {
    const late = { ...ctx(day()), now: new Date("2030-03-12T06:00:00Z") }; // 11:30 IST
    const result = checkDrop(target(10 * 60), late);
    expect(result).toEqual({ ok: false, reason: "That time has already passed." });
    expect(checkDrop(target(12 * 60), late).ok).toBe(true);
  });

  it("refuses a break and the time outside the shifts, naming the hours", () => {
    const lunch = checkDrop(target(14 * 60), ctx(day()));
    expect(lunch.ok).toBe(false);
    expect(lunch.ok ? "" : lunch.reason).toBe("Outside Dr. A's working hours (9:00 am–1:30 pm, 5:00 pm–9:00 pm).");
    // Starting inside a shift but running past its end is outside too.
    expect(checkDrop(target(13 * 60 + 20, 20), ctx(day())).ok).toBe(false);
    expect(checkDrop(target(8 * 60 + 45), ctx(day())).ok).toBe(false);
  });

  it("refuses a closed day: no shift that weekday, an all-day block of the doctor or of the clinic", () => {
    const off = day({ shifts: new Map([[DOC_A, []]]) });
    expect(checkDrop(target(10 * 60), ctx(off))).toEqual({ ok: false, reason: "Dr. A does not work on Tue, 12 Mar 2030." });
    const away = checkDrop(target(10 * 60), ctx(day({ blocks: [block({ allDay: true, time: "00:00", endTime: "00:00", reason: "Conference" })] })));
    expect(away).toEqual({ ok: false, reason: "Dr. A is away on Tue, 12 Mar 2030 (Conference)." });
    const holiday = checkDrop(target(10 * 60), ctx(day({ blocks: [block({ doctorId: null, allDay: true, time: "00:00", endTime: "00:00" })] })));
    expect(holiday).toEqual({ ok: false, reason: "The clinic is closed on Tue, 12 Mar 2030." });
  });

  it("refuses blocked time, the doctor's or the clinic's, and ignores another doctor's block", () => {
    const blocked = day({ blocks: [block({ reason: "Hospital rounds" })] });
    expect(checkDrop(target(11 * 60 + 30), ctx(blocked))).toEqual({ ok: false, reason: "Dr. A has blocked this time (Hospital rounds), 11:00 am–12:00 pm." });
    // Ending exactly when the block starts is fine.
    expect(checkDrop(target(10 * 60 + 45), ctx(blocked)).ok).toBe(true);
    const other = day({ blocks: [block({ doctorId: DOC_B })] });
    expect(checkDrop(target(11 * 60 + 30), ctx(other)).ok).toBe(true);
  });

  it("warns about (and allows) an overlap; the appointment itself, a missed one and another doctor's do not count", () => {
    const holder = appt({ visitId: "holder", time: "10:00", minutes: 20 });
    const missed = appt({ visitId: "missed", time: "10:00", minutes: 15, status: "no_show" });
    const self = appt({ visitId: "v1", time: "10:05", minutes: 15 });
    const otherDoctor = appt({ visitId: "b", time: "10:00", minutes: 15, doctorId: DOC_B });
    const result = checkDrop(target(10 * 60 + 10), ctx(day({ appointments: [holder, missed, self, otherDoctor] })));
    expect(result).toEqual({ ok: true, overlaps: [holder] });
  });

  it("refuses a length the command would refuse", () => {
    expect(checkDrop(target(10 * 60, 0), ctx(day())).ok).toBe(false);
    expect(checkDrop(target(10 * 60, 500), ctx(day())).ok).toBe(false);
  });
});

describe("the grid", () => {
  it("shades before the first shift, the break and after the last, with what each is", () => {
    expect(offBands(SHIFTS, { start: 8 * 60, end: 22 * 60 })).toEqual([
      { start: 480, end: 540, kind: "off", label: "Opens 9:00 am" },
      { start: 810, end: 1020, kind: "off", label: "Break 1:30 pm–5:00 pm" },
      { start: 1260, end: 1320, kind: "off", label: "Closed from 9:00 pm" },
    ]);
  });

  it("the axis holds every shift and appointment of the shown doctors, whole hours; 9 to 6 when empty", () => {
    expect(axisFor([day()], [DOC_A])).toEqual({ start: 540, end: 1260 });
    expect(axisFor([day({ appointments: [appt({ visitId: "late", time: "21:10", minutes: 30 })] })], [DOC_A])).toEqual({ start: 540, end: 1320 });
    expect(axisFor([day({ shifts: new Map() })], [DOC_A])).toEqual({ start: 540, end: 1080 });
  });

  it("side by side: a column per doctor with their own appointments, free slots and blocks; a doctor off is closed", () => {
    const d = day({
      appointments: [appt({ visitId: "a1", time: "10:00", minutes: 15 }), appt({ visitId: "b1", time: "10:00", minutes: 15, doctorId: DOC_B })],
      blocks: [block({ doctorId: DOC_B, time: "12:00", endTime: "13:00" })],
      free: [{ doctorId: DOC_A, time: "10:15", minutes: 15 }],
      shifts: new Map([
        [DOC_A, SHIFTS],
        [DOC_B, []],
      ]),
    });
    const [grid] = buildGrid([d], [DOC_A, DOC_B], "side", { start: 540, end: 1260 }, 15, () => "Dr");
    expect(grid!.columns.map((c) => [c.key, c.events.map((e) => e.appointment.visitId), c.free.length, c.closed])).toEqual([
      [`${DATE}|${DOC_A}`, ["a1"], 1, false],
      [`${DATE}|${DOC_B}`, ["b1"], 0, true],
    ]);
    expect(grid!.columns[1]!.bands).toEqual([{ start: 540, end: 1260, kind: "closed", label: "Not working" }]);
    expect(grid!.closed).toBe(false);
  });

  it("combined: one column per day with every selected doctor, side by side when they overlap, open while any doctor works", () => {
    const d = day({ appointments: [appt({ visitId: "a1", time: "10:00", minutes: 15 }), appt({ visitId: "b1", time: "10:00", minutes: 15, doctorId: DOC_B })] });
    const [grid] = buildGrid([d], [DOC_A, DOC_B], "combined", { start: 540, end: 1260 }, 15, () => "Dr");
    const column = grid!.columns[0]!;
    expect(column.doctorId).toBeNull();
    expect(column.events.map((e) => [e.appointment.visitId, e.lane, e.lanes])).toEqual([
      ["a1", 0, 2],
      ["b1", 1, 2],
    ]);
    // Doctor B works 10 to 2, so the break starts at 2 pm, not 1:30.
    expect(column.bands.find((b) => b.label.startsWith("Break"))).toMatchObject({ start: 840, end: 1020 });
  });
});

describe("doctor selection", () => {
  const known = [DOC_A, DOC_B];
  it("reads ?doctors, then the older ?doctor, then the doctor's own column, then every doctor", () => {
    expect(selectedDoctors({ doctors: `${DOC_B},${DOC_A}`, doctor: null }, known)).toEqual([DOC_A, DOC_B]);
    expect(selectedDoctors({ doctors: "all", doctor: DOC_A }, known, DOC_A)).toEqual(known);
    expect(selectedDoctors({ doctors: "unknown", doctor: DOC_B }, known)).toEqual([DOC_B]);
    expect(selectedDoctors({ doctors: null, doctor: null }, known, DOC_A)).toEqual([DOC_A]);
    expect(selectedDoctors({ doctors: null, doctor: null }, known)).toEqual(known);
  });
  it("writes the shortest address that reads back the same", () => {
    expect(doctorsParam(known, known)).toBeNull();
    expect(doctorsParam(known, known, DOC_A)).toBe("all");
    expect(doctorsParam([DOC_A], known, DOC_A)).toBeNull();
    expect(doctorsParam([DOC_B], known, DOC_A)).toBe(DOC_B);
    for (const fallback of [undefined, DOC_A]) {
      for (const pick of [[DOC_A], [DOC_B], known]) {
        expect(selectedDoctors({ doctors: doctorsParam(pick, known, fallback), doctor: null }, known, fallback)).toEqual(pick);
      }
    }
  });
});

describe("helpers", () => {
  it("snaps, compares spots and makes initials", () => {
    expect(snapMinute(602)).toBe(600);
    expect(snapMinute(603)).toBe(605);
    expect(snapMinute(608, 15)).toBe(615);
    expect(sameSpot({ doctorId: DOC_A, date: DATE, start: 600, minutes: 15 }, { doctorId: DOC_A, date: DATE, start: 600, minutes: 15 })).toBe(true);
    expect(sameSpot({ doctorId: DOC_A, date: DATE, start: 600, minutes: 15 }, { doctorId: DOC_B, date: DATE, start: 600, minutes: 15 })).toBe(false);
    expect(initialsOf("Dr. Ramesh Iyer")).toBe("RI");
    expect(initialsOf("Dr Priya")).toBe("PR");
    expect(initialsOf("Doctor 2")).toBe("Dr");
  });
});

describe("the remembered view and layout (D4)", () => {
  it("is per user, never stores the id, and keeps the latest 20 users", () => {
    expect(readSchedulePref(null, "user-1")).toBeNull();
    const one = withSchedulePref(null, "user-1", { view: "week", layout: "combined" });
    expect(one).not.toContain("user-1");
    expect(one).toBe(`${userMark("user-1")}:week:combined`);
    const two = withSchedulePref(one, "user-2", DEFAULT_SCHEDULE_PREF);
    expect(readSchedulePref(two, "user-1")).toEqual({ view: "week", layout: "combined" });
    expect(readSchedulePref(two, "user-2")).toEqual({ view: "day", layout: "side" });
    const changed = withSchedulePref(two, "user-1", { view: "month", layout: "side" });
    expect(readSchedulePref(changed, "user-1")).toEqual({ view: "month", layout: "side" });
    expect(changed.split(",")).toHaveLength(2);
    let many: string | null = changed;
    for (let i = 0; i < 30; i++) many = withSchedulePref(many, `u${i}`, DEFAULT_SCHEDULE_PREF);
    expect(many!.split(",")).toHaveLength(20);
    expect(readSchedulePref("garbage,:::,zzzzzzzz:day:side", "user-1")).toBeNull();
    expect(readSchedulePref(`${userMark("user-1")}:agenda:side`, "user-1")).toBeNull();
  });
});

describe("the phone's remembered List or Timeline and doctors (CLQ-34)", () => {
  const known = ["doc-a", "doc-b", "doc-c"];
  it("keeps marks, never the user's or the doctors' ids, and resolves them against the clinic's doctors", () => {
    expect(readPhonePref(null, "user-1")).toBeNull();
    const all = withPhonePref(null, "user-1", { mode: "list", doctors: marksOf(known, known), timeline: null });
    expect(all).toBe(`${userMark("user-1")}:list:all:-`);
    expect(doctorsOfPref(readPhonePref(all, "user-1"), known)).toEqual(known);
    expect(timelineOfPref(readPhonePref(all, "user-1"), known)).toBeNull();

    const two = withPhonePref(all, "user-1", { mode: "timeline", doctors: marksOf(["doc-c", "doc-a"], known), timeline: userMark("doc-b") });
    for (const id of ["user-1", ...known]) expect(two).not.toContain(id);
    expect(two.split(",")).toHaveLength(1);
    expect(readPhonePref(two, "user-1")?.mode).toBe("timeline");
    expect(timelineOfPref(readPhonePref(two, "user-1"), known)).toBe("doc-b");
    // In the clinic's order, whatever order they were chosen in.
    expect(doctorsOfPref(readPhonePref(two, "user-1"), known)).toEqual(["doc-a", "doc-c"]);
    // A doctor who left the clinic is dropped; a choice that names nobody left is no choice.
    expect(doctorsOfPref(readPhonePref(two, "user-1"), ["doc-a"])).toEqual(["doc-a"]);
    expect(doctorsOfPref(readPhonePref(two, "user-1"), ["doc-z"])).toBeNull();
    expect(timelineOfPref(readPhonePref(two, "user-1"), ["doc-a"])).toBeNull();

    const other = withPhonePref(two, "user-2", { mode: "list", doctors: "all", timeline: null });
    expect(readPhonePref(other, "user-1")?.mode).toBe("timeline");
    let many: string | null = other;
    for (let i = 0; i < 30; i++) many = withPhonePref(many, `u${i}`, { mode: "list", doctors: "all", timeline: null });
    expect(many!.split(",")).toHaveLength(20);
    expect(readPhonePref("garbage,zzzzzzzz:list:all:-", "user-1")).toBeNull();
    expect(readPhonePref(`${userMark("user-1")}:grid:all:-`, "user-1")).toBeNull();
    expect(readPhonePref(`${userMark("user-1")}:list:doc-a:-`, "user-1")).toBeNull();
    expect(readPhonePref(`${userMark("user-1")}:list:all`, "user-1")).toBeNull();
  });
});

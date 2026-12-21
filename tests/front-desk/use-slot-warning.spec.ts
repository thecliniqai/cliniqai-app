/**
 * CLQ-9: the decision the booking, move and waitlist sheets make before they send (`assessSlot`, the pure core of `useSlotWarning`). A grid slot
 * answers from the loaded slot board with no read; anything else asks `slot_check` once. `checkSlot` is a mock here (the RPC is covered by
 * `tests/scheduling/slot-board.spec.ts` against the local stack).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/visits/scheduling", () => ({ checkSlot: vi.fn() }));

import { assessSlot, warningFromReason, type SlotWarningDeps } from "@/components/front-desk/use-slot-warning";
import { warningFlags, warningText } from "@/features/visits/slot-conflicts";
import type { SlotBoardView } from "@/features/schedule/range";
import type { SlotCheck } from "@/features/visits/scheduling";

const IST = "Asia/Kolkata";
const DOCTOR = "00000000-0000-4000-8000-0000000000d1";
const board = (over: Partial<SlotBoardView> = {}): SlotBoardView => ({
  dayOff: false,
  shifts: [
    { start: "10:00", end: "13:00" },
    { start: "17:00", end: "21:00" },
  ],
  byTime: new Map([
    ["10:00", { booked: 0, held: false, minutes: 15 }],
    ["11:00", { booked: 2, held: true, minutes: 15 }],
  ]),
  ...over,
});
const check = (value: Partial<SlotCheck>) =>
  vi.fn(async () => ({
    ok: true as const,
    value: { dayOff: false, outsideHours: false, blocked: false, held: false, booked: 0, inPast: false, shifts: [{ start: "10:00", end: "13:00" }], ...value },
  }));
const deps = (b: SlotBoardView | null, c: SlotWarningDeps["check"]): SlotWarningDeps => ({ board: b, doctorName: "Dr. Synthetic", timeZone: IST, check: c });
const plan = (time: string) => ({ doctorId: DOCTOR, date: "2031-03-04", time, minutes: 15 });

describe("assessSlot", () => {
  it("a grid slot nobody is booked in is free, with no read", async () => {
    const c = check({});
    expect(await assessSlot(deps(board(), c), plan("10:00"), 15)).toEqual({ kind: "free" });
    expect(c).not.toHaveBeenCalled();
  });

  it("a grid slot with 2 bookings warns with its count, with no read", async () => {
    const c = check({});
    const a = await assessSlot(deps(board(), c), plan("11:00"), 15);
    expect(c).not.toHaveBeenCalled();
    expect(a).toMatchObject({ kind: "warn", warning: { booked: 2, outside: false, blocked: false, time: "11:00", doctor: "Dr. Synthetic" } });
    if (a.kind === "warn") expect(warningFlags(a.warning)).toEqual({ overbook: true, offDuty: false, block: false });
  });

  it("a time typed by hand asks slot_check once, with the clinic instant, the duration and the excluded visit", async () => {
    const c = check({ outsideHours: true });
    const a = await assessSlot({ ...deps(board(), c), excludeVisitId: "00000000-0000-4000-8000-00000000000a" }, plan("15:00"), 30);
    expect(c).toHaveBeenCalledTimes(1);
    expect(c).toHaveBeenCalledWith({
      doctor_id: DOCTOR,
      scheduled_at: "2031-03-04T09:30:00.000Z",
      duration_minutes: 30,
      exclude_visit_id: "00000000-0000-4000-8000-00000000000a",
    });
    expect(a).toMatchObject({ kind: "warn", warning: { outside: true, booked: 0, hours: "10:00 am to 1:00 pm" } });
    if (a.kind === "warn") expect(warningFlags(a.warning)).toEqual({ overbook: false, offDuty: true, block: false });
  });

  it("a typed time that is free after the check is free; blocked and booked are both warned", async () => {
    expect(await assessSlot(deps(board(), check({})), plan("12:00"), 15)).toEqual({ kind: "free" });
    const a = await assessSlot(deps(board(), check({ blocked: true, booked: 1, held: true })), plan("12:00"), 15);
    expect(a.kind === "warn" && warningFlags(a.warning)).toEqual({ overbook: true, offDuty: false, block: true });
  });

  it("a day off gives day_off, from the board with no read or from the check", async () => {
    const c = check({});
    expect(await assessSlot(deps(board({ dayOff: true }), c), plan("10:00"), 15)).toEqual({ kind: "day_off" });
    expect(c).not.toHaveBeenCalled();
    expect(await assessSlot(deps(null, check({ dayOff: true })), plan("10:00"), 15)).toEqual({ kind: "day_off" });
  });

  it("a time that has passed is an error with the SLOT_IN_PAST text", async () => {
    const a = await assessSlot(deps(null, check({ inPast: true })), plan("10:00"), 15);
    expect(a).toMatchObject({ kind: "error", error: { message: "Pick a time that has not passed." } });
  });

  it("force re-checks a grid slot (a refusal after the board said free) and a failed check is an error", async () => {
    const c = check({ held: true, booked: 1 });
    const a = await assessSlot(deps(board(), c), plan("10:00"), 15, { force: true });
    expect(c).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ kind: "warn", warning: { booked: 1 } });
    const failed = vi.fn(async () => ({ ok: false as const, error: { code: "FORBIDDEN" as const, message: "No." } }));
    expect(await assessSlot(deps(null, failed), plan("10:00"), 15)).toMatchObject({ kind: "error", error: { code: "FORBIDDEN" } });
  });

  it("warningFromReason maps a late refusal to its cause", () => {
    const base = { doctor: "Dr. Synthetic", time: "11:00", date: "2031-03-04", hours: "" };
    expect(warningFlags(warningFromReason("SLOT_TAKEN", base))).toEqual({ overbook: true, offDuty: false, block: false });
    expect(warningFlags(warningFromReason("SLOT_OFF_DUTY", base))).toEqual({ overbook: false, offDuty: true, block: false });
    expect(warningFlags(warningFromReason("SLOT_BLOCKED", base))).toEqual({ overbook: false, offDuty: false, block: true });
  });

  it("a late SLOT_OFF_DUTY with no board loaded does not claim the day has no hours", () => {
    const unknown = warningText(warningFromReason("SLOT_OFF_DUTY", { doctor: "Dr. Synthetic", time: "15:00", date: "2031-03-04", hours: "" }), "Book");
    expect(unknown.lines).toEqual(["This time is outside Dr. Synthetic's hours."]);
    expect(unknown.title).toBe("Outside doctor's hours");
    const known = warningText(
      warningFromReason("SLOT_OFF_DUTY", { doctor: "Dr. Synthetic", time: "15:00", date: "2031-03-04", hours: "10:00 am to 1:00 pm" }),
      "Book",
    );
    expect(known.lines).toEqual(["Outside Dr. Synthetic's hours (10:00 am to 1:00 pm)."]);
  });

  it("the grid fast path answers only for a visit that fits the grid slot; a longer one is checked", async () => {
    const free = check({});
    expect(await assessSlot(deps(board(), free), plan("10:00"), 15)).toEqual({ kind: "free" });
    expect(free).not.toHaveBeenCalled();
    const longer = check({ booked: 1 });
    const a = await assessSlot(deps(board(), longer), plan("10:00"), 30);
    expect(longer).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ kind: "warn", warning: { booked: 1 } });
  });
});

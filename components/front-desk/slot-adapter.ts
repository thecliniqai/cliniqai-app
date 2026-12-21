import type { Slot } from "@/components/ui/slot-picker";
import type { SlotBoardView } from "@/features/schedule/range";
import { clockOf, zonedDateTimeToUtcIso } from "@/lib/datetime";
import { formatClinicTime } from "@/lib/datetime/format";
import { fill } from "@/features/visits/slot-conflicts";
import { en } from "@/messages/en";

/**
 * The one place that converts between the database's slot instants and the clinic's wall-clock `HH:mm` the pickers show
 * (V2-08 08-04b, R-16, ADR-016). `available_slots` answers UTC instants; staff think in the clinic's time, never in the browser's
 * zone, so every conversion goes through the clinic's IANA zone and never `Date#getHours()`. Pure (no React, no zone of the
 * process): `tests/schedule/slot-adapter.spec.ts` runs it with the process zone set to UTC and to America/Los_Angeles.
 */
export interface SlotInstants {
  /** ISO instants; the slot is the half-open interval [start, end). */
  start: string;
  end: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The clinic wall-clock `HH:mm` of an instant. */
export function clinicHHmm(instant: string, timeZone: string): string {
  const { hour, minute } = clockOf(instant, timeZone);
  return `${pad(hour)}:${pad(minute)}`;
}

/** Free slots as `SlotPicker` slots: clinic `HH:mm`, ascending, one per start. */
export function toPickerSlots(slots: readonly SlotInstants[], timeZone: string): Slot[] {
  const times = new Set(slots.map((s) => clinicHHmm(s.start, timeZone)));
  return [...times].sort().map((time) => ({ time }));
}

/** The instant (ISO, UTC) of clinic date `date` at wall-clock `hhmm`: what the booking commands are sent. */
export function slotInstant(date: string, hhmm: string, timeZone: string): string {
  return zonedDateTimeToUtcIso(date, hhmm, timeZone);
}

/** The earliest free slot's `HH:mm`, or null when there is none. */
export function earliestSlot(slots: readonly Slot[]): string | null {
  return slots.length === 0 ? null : slots.reduce((min, s) => (s.time < min ? s.time : min), slots[0]!.time);
}

/** Each slot's length in minutes by its clinic `HH:mm` (the booking sends it as the visit's duration). */
export function slotLengths(slots: readonly SlotInstants[], timeZone: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of slots) out.set(clinicHHmm(s.start, timeZone), Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60_000));
  return out;
}

/** A grid slot with its load (CLQ-9, `slot_board`): the visits booked in it (overbooked ones included) and whether a regular booking holds it. */
export interface BoardSlot extends SlotInstants {
  booked: number;
  held: boolean;
}

/** The slot board's grid as `SlotPicker` slots: clinic `HH:mm` with the visits booked in it, ascending, one per start (the larger count wins). */
export function boardPickerSlots(slots: readonly BoardSlot[], timeZone: string): Slot[] {
  const byTime = new Map<string, number>();
  for (const s of slots) {
    const time = clinicHHmm(s.start, timeZone);
    byTime.set(time, Math.max(byTime.get(time) ?? 0, s.booked));
  }
  return [...byTime].sort(([a], [b]) => a.localeCompare(b)).map(([time, booked]) => ({ time, booked }));
}

/** Each grid slot's length in minutes by its clinic `HH:mm` (as `slotLengths`). */
export function boardLengths(slots: readonly BoardSlot[], timeZone: string): Map<string, number> {
  return slotLengths(slots, timeZone);
}

/**
 * The grid slots nobody is booked in, clinic `HH:mm`, ascending: what is preselected and suggested. A slot holding only overbooked visits is not free
 * (it has a booking), so it is never offered as one.
 */
export function freeTimes(slots: readonly BoardSlot[], timeZone: string): string[] {
  const booked = new Set(slots.filter((s) => s.booked > 0).map((s) => clinicHHmm(s.start, timeZone)));
  return [...new Set(slots.map((s) => clinicHHmm(s.start, timeZone)))].filter((t) => !booked.has(t)).sort();
}

/** The slot board as the sheets hold it (`SlotBoardView`): the slots that have not started at `nowMs`, by clinic `HH:mm`. */
export function toBoardView(
  board: { dayOff: boolean; shifts: readonly { start: string; end: string }[]; slots: readonly BoardSlot[] },
  timeZone: string,
  nowMs: number,
): SlotBoardView {
  const byTime: SlotBoardView["byTime"] = new Map();
  for (const s of board.slots) {
    // A slot that has started is not offered: the command refuses a time that has passed (SLOT_IN_PAST).
    if (Date.parse(s.start) < nowMs) continue;
    const time = clinicHHmm(s.start, timeZone);
    const prev = byTime.get(time);
    const minutes = Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60_000);
    byTime.set(time, { booked: Math.max(prev?.booked ?? 0, s.booked), held: (prev?.held ?? false) || s.held, minutes: prev?.minutes ?? minutes });
  }
  return { dayOff: board.dayOff, shifts: board.shifts.map((s) => ({ start: s.start.slice(0, 5), end: s.end.slice(0, 5) })), byTime };
}

/** A board view's grid as `SlotPicker` slots, ascending. */
export function viewPickerSlots(view: SlotBoardView): Slot[] {
  return [...view.byTime].sort(([a], [b]) => a.localeCompare(b)).map(([time, load]) => ({ time, booked: load.booked }));
}

/** A board view's free slots (nobody booked) with their lengths, ascending. */
export function viewFreeSlots(view: SlotBoardView): { time: string; minutes: number }[] {
  return [...view.byTime]
    .filter(([, load]) => load.booked === 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, load]) => ({ time, minutes: load.minutes }));
}

/** A weekday's shifts as the warning says them (D7, design-system format): "10:00 am to 1:00 pm and 5:00 pm to 9:00 pm". */
export function formatShifts(shifts: readonly { start: string; end: string }[]): string {
  const s = en.scheduling;
  return shifts
    .map((shift) => fill(s.hours_range, { start: formatClinicTime(shift.start.slice(0, 5)), end: formatClinicTime(shift.end.slice(0, 5)) }))
    .join(s.hours_joiner);
}

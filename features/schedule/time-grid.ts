/**
 * The Schedule's calendar time grid (CLQ-34): the columns the Day, Week and 3-day views draw (a doctor per column "side by side", per-doctor lanes
 * inside each day of a week, or one "combined" column per day), the shaded time outside the doctors' hours, and the rule a drag or a keyboard move is
 * checked against before it is sent. Client-safe and pure: the screen and the unit specs share it.
 *
 * The check is a display aid that refuses a drop on a closed day, outside the doctor's shifts (breaks included), on blocked time or in the past, with a
 * reason, and warns about an overlap (PO D3: warn, then allow). The command (`reschedule_visit`) decides: it checks the day off, the hours, the blocks
 * and the slot again with the visit's own version (R-19), whatever the screen showed.
 */
import type { VisitStatus } from "@/lib/db/types";
import { zonedDateTimeToUtcIso } from "@/lib/datetime";
import { formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";
import { layOut, minuteOf } from "./calendar";
import type { ShiftText } from "./range";
import type { FreeSlot, ScheduleAppointment, ScheduleBlockView } from "./schema";

/**
 * The statuses an appointment can be dragged in (PO D2: booked, confirmed, waiting). `reschedule_visit` refuses a waiting (arrived) visit
 * (`VISIT_NOT_RESCHEDULABLE`, R-7), so a waiting one stays locked until the command allows it: allowing it is a schema change, raised with the PO.
 */
export const DRAGGABLE_STATUSES: readonly VisitStatus[] = ["booked", "confirmed"];

/** Pointer moves snap to 5 minutes; the keyboard moves 15. */
export const SNAP_MINUTES = 5;
export const KEY_STEP_MINUTES = 15;
/** The visit lengths the command accepts (`p_duration_minutes BETWEEN 5 AND 480`). */
export const MIN_VISIT_MINUTES = 5;
export const MAX_VISIT_MINUTES = 480;
const DAY_END = 24 * 60;

/** Whether `a` may be dragged: a status that can be moved, an appointment the state machine offers a move for, and a role that edits appointments. */
export function canDrag(a: Pick<ScheduleAppointment, "status" | "actions">, canEdit: boolean): boolean {
  return canEdit && DRAGGABLE_STATUSES.includes(a.status) && a.actions.includes("reschedule");
}

export function snapMinute(minute: number, step: number = SNAP_MINUTES): number {
  return Math.round(minute / step) * step;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** `HH:mm` of a minute from local midnight. */
export function hhmmOf(minute: number): string {
  const m = Math.max(0, Math.min(DAY_END - 1, minute));
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** "9:00 am–1:30 pm, 5:00 pm–9:00 pm". */
export function shiftsText(shifts: readonly ShiftText[]): string {
  return shifts.map((s) => `${formatClinicTime(s.start)}–${formatClinicTime(s.end)}`).join(", ");
}

/** "9:45 am–10:15 am": an appointment's span. */
export function spanText(start: number, minutes: number): string {
  return `${formatClinicTime(hhmmOf(start))}–${formatClinicTime(hhmmOf(Math.min(start + minutes, DAY_END - 1)))}`;
}

export interface GridEvent {
  appointment: ScheduleAppointment;
  start: number;
  end: number;
  lane: number;
  lanes: number;
}

export interface GridBand {
  start: number;
  end: number;
  /** `off`: outside the doctor's hours (before, a break, after); `block`: a schedule block; `closed`: the whole day. */
  kind: "off" | "block" | "closed";
  label: string;
  blockId?: string;
}

export interface GridColumn {
  /** `date|doctorId`, or `date|*` for a combined column. */
  key: string;
  date: string;
  /** null: a combined column (every selected doctor). */
  doctorId: string | null;
  events: GridEvent[];
  bands: GridBand[];
  /** Free slots that have not started (side by side only: a combined column books from the background). */
  free: { slot: FreeSlot; start: number }[];
  /** The day is closed for this column (a day off or an all-day block; for a combined column, every doctor). */
  closed: boolean;
}

export interface GridDay {
  date: string;
  columns: GridColumn[];
  /** Every column of the day is closed (the week draws it narrow). */
  closed: boolean;
}

export interface GridAxis {
  /** Whole hours, minutes from local midnight. */
  start: number;
  end: number;
}

/** One clinic date as the grid needs it: what `buildScheduleData` built for it (every doctor) and each doctor's shifts that weekday. */
export interface DayInput {
  date: string;
  appointments: ScheduleAppointment[];
  blocks: ScheduleBlockView[];
  free: FreeSlot[];
  /** Shifts of each doctor on this date (the effective weekly schedule; [] = not working that weekday). */
  shifts: Map<string, ShiftText[]>;
}

/** A block's span in minutes on its day (an all-day block covers the day; an end at midnight is the day's end). */
export function blockSpan(block: Pick<ScheduleBlockView, "allDay" | "time" | "endTime">): { start: number; end: number } {
  if (block.allDay) return { start: 0, end: DAY_END };
  const start = minuteOf(block.time);
  const endRaw = minuteOf(block.endTime);
  return { start, end: endRaw <= start ? (start === 0 ? 0 : DAY_END) : endRaw };
}

/** Whether `doctorId` does not work on the day: no shift that weekday, or an all-day block (theirs or the clinic's). The command's `doctor_day_off`. */
export function isDayOff(day: Pick<DayInput, "blocks" | "shifts">, doctorId: string): boolean {
  if ((day.shifts.get(doctorId) ?? []).length === 0) return true;
  return day.blocks.some((b) => b.allDay && (b.doctorId === null || b.doctorId === doctorId));
}

/** The time outside `shifts` on the axis, as bands: before the first shift, the breaks between shifts, after the last. */
export function offBands(shifts: readonly ShiftText[], axis: GridAxis): GridBand[] {
  const sorted = [...shifts].map((s) => ({ start: minuteOf(s.start), end: minuteOf(s.end) <= minuteOf(s.start) ? DAY_END : minuteOf(s.end) })).sort((a, b) => a.start - b.start);
  const bands: GridBand[] = [];
  let cursor = axis.start;
  let first = true;
  for (const s of sorted) {
    if (s.start > cursor) {
      bands.push({
        start: cursor,
        end: s.start,
        kind: "off",
        label: first ? `Opens ${formatClinicTime(hhmmOf(s.start))}` : `Break ${formatClinicTime(hhmmOf(cursor))}–${formatClinicTime(hhmmOf(s.start))}`,
      });
    }
    cursor = Math.max(cursor, s.end);
    first = false;
  }
  if (cursor < axis.end) bands.push({ start: cursor, end: axis.end, kind: "off", label: `Closed from ${formatClinicTime(hhmmOf(cursor))}` });
  return bands.filter((b) => b.end > b.start);
}

/** The bands of `blocks` clipped to the axis. */
function blockBands(blocks: readonly ScheduleBlockView[], axis: GridAxis, nameOf?: (doctorId: string) => string): GridBand[] {
  return blocks
    .map((b) => {
      const span = blockSpan(b);
      const who = b.doctorId === null ? "Clinic closed" : nameOf ? `${nameOf(b.doctorId)} blocked` : "Blocked";
      return { start: Math.max(span.start, axis.start), end: Math.min(span.end, axis.end), kind: "block" as const, label: b.reason ? `${who}: ${b.reason}` : who, blockId: b.id };
    })
    .filter((b) => b.end > b.start);
}

/** The intersection-free union of the shifts of several doctors (a combined column is open while any of them works). */
function unionShifts(lists: readonly (readonly ShiftText[])[]): ShiftText[] {
  const spans = lists
    .flat()
    .map((s) => ({ start: minuteOf(s.start), end: minuteOf(s.end) <= minuteOf(s.start) ? DAY_END : minuteOf(s.end) }))
    .sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out.map((s) => ({ start: hhmmOf(s.start), end: s.end >= DAY_END ? "24:00" : hhmmOf(s.end) }));
}

/** The axis that shows every shift and appointment of the shown doctors on the shown days, whole hours; 9 am to 6 pm when there is nothing. */
export function axisFor(days: readonly DayInput[], doctorIds: readonly string[]): GridAxis {
  let lo = Infinity;
  let hi = -Infinity;
  const shown = new Set(doctorIds);
  for (const day of days) {
    for (const id of doctorIds) {
      for (const s of day.shifts.get(id) ?? []) {
        lo = Math.min(lo, minuteOf(s.start));
        hi = Math.max(hi, minuteOf(s.end) <= minuteOf(s.start) ? DAY_END : minuteOf(s.end));
      }
    }
    for (const a of day.appointments) {
      if (!shown.has(a.doctorId)) continue;
      const start = minuteOf(a.time);
      lo = Math.min(lo, start);
      hi = Math.max(hi, Math.min(DAY_END, start + a.minutes));
    }
  }
  if (!Number.isFinite(lo)) return { start: 9 * 60, end: 18 * 60 };
  const start = Math.max(0, Math.floor(lo / 60) * 60);
  const end = Math.min(DAY_END, Math.max(start + 60, Math.ceil(hi / 60) * 60));
  return { start, end };
}

export type GridLayout = "side" | "combined";

/**
 * The grid's days and columns. `side`: one column per selected doctor on each day (the week shows them as lanes inside the day); `combined`: one column
 * per day holding every selected doctor's appointments, open while any of them works. `minDrawMinutes`: the shortest drawn event (a short visit is drawn
 * taller than its length), so two back-to-back short visits sit side by side instead of covering each other.
 */
export function buildGrid(
  days: readonly DayInput[],
  doctorIds: readonly string[],
  layout: GridLayout,
  axis: GridAxis,
  minDrawMinutes: number,
  nameOf: (doctorId: string) => string,
): GridDay[] {
  return days.map((day) => {
    const events = (list: ScheduleAppointment[]) =>
      layOut(list, minDrawMinutes).map((g) => ({ appointment: g.appointment, start: g.start, end: g.end, lane: g.lane, lanes: g.lanes }));
    if (layout === "combined") {
      const shown = new Set(doctorIds);
      const closed = doctorIds.every((id) => isDayOff(day, id));
      const open = unionShifts(doctorIds.filter((id) => !isDayOff(day, id)).map((id) => day.shifts.get(id) ?? []));
      const column: GridColumn = {
        key: `${day.date}|*`,
        date: day.date,
        doctorId: null,
        events: events(day.appointments.filter((a) => shown.has(a.doctorId))),
        bands: closed
          ? [{ start: axis.start, end: axis.end, kind: "closed", label: "Closed" }]
          : [...offBands(open, axis), ...blockBands(day.blocks.filter((b) => !b.allDay && (b.doctorId === null || shown.has(b.doctorId))), axis, nameOf)],
        free: [],
        closed,
      };
      return { date: day.date, columns: [column], closed };
    }
    const columns: GridColumn[] = doctorIds.map((doctorId) => {
      const blocks = day.blocks.filter((b) => b.doctorId === null || b.doctorId === doctorId);
      const allDay = blocks.find((b) => b.allDay);
      const closed = isDayOff(day, doctorId);
      return {
        key: `${day.date}|${doctorId}`,
        date: day.date,
        doctorId,
        events: events(day.appointments.filter((a) => a.doctorId === doctorId)),
        bands: closed
          ? [{ start: axis.start, end: axis.end, kind: "closed", label: allDay ? (allDay.reason ? `Closed: ${allDay.reason}` : "Closed") : "Not working" }]
          : [...offBands(day.shifts.get(doctorId) ?? [], axis), ...blockBands(blocks.filter((b) => !b.allDay), axis)],
        free: day.free.filter((f) => f.doctorId === doctorId).map((slot) => ({ slot, start: minuteOf(slot.time) })),
        closed,
      };
    });
    return { date: day.date, columns, closed: columns.length > 0 && columns.every((c) => c.closed) };
  });
}

/** Where a move would put an appointment. */
export interface DropTarget {
  doctorId: string;
  date: string;
  /** Start, minutes from local midnight. */
  start: number;
  minutes: number;
}

/** What a drop is checked against: the target doctor's day (from the same range the grid shows). */
export interface DropContext {
  now: Date;
  timeZone: string;
  doctorName: string;
  day: Pick<DayInput, "blocks" | "shifts" | "appointments">;
  /** The appointment being moved (it never overlaps itself). */
  visitId: string;
}

export type DropCheck = { ok: false; reason: string } | { ok: true; overlaps: ScheduleAppointment[] };

const overlapping = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && bStart < aEnd;

/**
 * Whether `target` is a time the appointment may be dropped on, and why not. In order: the length, the past, a closed day, a block, outside the
 * doctor's shifts (a break included). An allowed drop lists the appointments it overlaps (cancelled and missed ones do not count): the screen warns, and
 * the move is sent as overbooked only after the user confirmed it (D3).
 */
export function checkDrop(target: DropTarget, ctx: DropContext): DropCheck {
  const { doctorId, date, start, minutes } = target;
  const end = start + minutes;
  if (minutes < MIN_VISIT_MINUTES || minutes > MAX_VISIT_MINUTES) return { ok: false, reason: "An appointment is 5 minutes to 8 hours long." };
  if (start < 0 || end > DAY_END) return { ok: false, reason: "An appointment must start and end on the same day." };
  if (Date.parse(zonedDateTimeToUtcIso(date, hhmmOf(start), ctx.timeZone)) <= ctx.now.getTime()) return { ok: false, reason: "That time has already passed." };
  const shifts = ctx.day.shifts.get(doctorId) ?? [];
  const dayBlocks = ctx.day.blocks.filter((b) => b.doctorId === null || b.doctorId === doctorId);
  const allDay = dayBlocks.find((b) => b.allDay);
  if (allDay) {
    return { ok: false, reason: allDay.doctorId === null ? `The clinic is closed on ${formatClinicDateWithWeekday(date)}${allDay.reason ? ` (${allDay.reason})` : ""}.` : `${ctx.doctorName} is away on ${formatClinicDateWithWeekday(date)}${allDay.reason ? ` (${allDay.reason})` : ""}.` };
  }
  if (shifts.length === 0) return { ok: false, reason: `${ctx.doctorName} does not work on ${formatClinicDateWithWeekday(date)}.` };
  const block = dayBlocks.find((b) => {
    const span = blockSpan(b);
    return overlapping(start, end, span.start, span.end);
  });
  if (block) {
    const span = blockSpan(block);
    const what = block.doctorId === null ? "The clinic is closed" : `${ctx.doctorName} has blocked this time`;
    return { ok: false, reason: `${what}${block.reason ? ` (${block.reason})` : ""}, ${spanText(span.start, span.end - span.start)}.` };
  }
  const inShift = shifts.some((s) => {
    const sStart = minuteOf(s.start);
    const sEnd = minuteOf(s.end) <= sStart ? DAY_END : minuteOf(s.end);
    return start >= sStart && end <= sEnd;
  });
  if (!inShift) return { ok: false, reason: `Outside ${ctx.doctorName}'s working hours (${shiftsText(shifts)}).` };
  const overlaps = ctx.day.appointments.filter((a) => {
    if (a.visitId === ctx.visitId || a.doctorId !== doctorId || a.status === "no_show" || a.status === "cancelled") return false;
    const aStart = minuteOf(a.time);
    return overlapping(start, end, aStart, aStart + a.minutes);
  });
  return { ok: true, overlaps };
}

/** Whether a target is where the appointment already is (nothing to send). */
export function sameSpot(a: DropTarget, b: DropTarget): boolean {
  return a.doctorId === b.doctorId && a.date === b.date && a.start === b.start && a.minutes === b.minutes;
}

/**
 * The doctors the calendar shows (the doctor chips): `?doctors=` (comma-separated ids, or `all`) when the user chose them; else the older single
 * `?doctor=` (a shared link; the booking sheet's prefill); else `fallback` (CLQ-19: a doctor opens on their own schedule); else every doctor. Unknown ids
 * are ignored; the order is the clinic's.
 */
export function selectedDoctors(params: { doctors: string | null; doctor: string | null }, known: readonly string[], fallback?: string): string[] {
  if (params.doctors) {
    if (params.doctors === "all") return [...known];
    const asked = new Set(params.doctors.split(","));
    const ids = known.filter((id) => asked.has(id));
    if (ids.length > 0) return ids;
  }
  if (params.doctor && known.includes(params.doctor)) return [params.doctor];
  if (fallback && known.includes(fallback)) return [fallback];
  return [...known];
}

/** The `?doctors=` value of a selection (null: leave it out, the default shows the same). */
export function doctorsParam(selected: readonly string[], known: readonly string[], fallback?: string): string | null {
  const all = selected.length === known.length;
  const fallbackShown = fallback !== undefined && known.includes(fallback);
  if (all) return fallbackShown ? "all" : null;
  if (fallbackShown && selected.length === 1 && selected[0] === fallback) return null;
  return selected.join(",");
}

/** Two- or three-letter initials of a doctor's display name ("Dr. Ramesh Iyer" → "RI"). */
export function initialsOf(name: string): string {
  const words = name
    .replace(/^(dr\.?|doctor)\s+/i, "")
    .split(/\s+/)
    .filter((w) => /^[\p{L}]/u.test(w));
  if (words.length === 0) return "Dr";
  const letters = words.length === 1 ? words[0]!.slice(0, 2) : `${words[0]![0]}${words[words.length - 1]![0]}`;
  return letters.toUpperCase();
}

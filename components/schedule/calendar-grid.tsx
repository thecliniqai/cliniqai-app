"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import { Check, ChevronDown, ChevronUp, Clock, Lock, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { notify } from "@/components/ui/toast";
import { STATUS_CHIP_TONE } from "@/components/clinical/status-chip";
import type { ScheduleAppointment } from "@/features/schedule/schema";
import {
  canDrag,
  checkDrop,
  hhmmOf,
  initialsOf,
  KEY_STEP_MINUTES,
  MAX_VISIT_MINUTES,
  MIN_VISIT_MINUTES,
  sameSpot,
  snapMinute,
  spanText,
  type DayInput,
  type DropCheck,
  type DropTarget,
  type GridAxis,
  type GridBand,
  type GridColumn,
  type GridDay,
  type GridEvent,
  type GridLayout,
  axisFor as axisOfDays,
  buildGrid,
} from "@/features/schedule/time-grid";
import { clockOf } from "@/lib/datetime";
import { formatClinicDateLong, formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";
import { displayVisitStatus } from "@/lib/visit-status";
import { cn } from "@/lib/utils";
import { AppointmentPeek } from "./appointment-peek";
import { MoveConfirmDialog } from "./move-confirm-dialog";
import { inPlace, useScheduleNavigate } from "./navigate";
import { useCalendarMove, type MoveRequest, type PendingMove } from "./use-calendar-move";

/**
 * The Schedule's calendar (CLQ-34, the PO-approved Teams-style mock): a time axis down the side and a column per doctor ("side by side", the default,
 * D4), per doctor inside each day of the week (D1: lanes), or one column per day holding every selected doctor ("combined": each appointment carries its
 * doctor's initials). The Day view is one date; the multi-day view is the week (768 px and up) or three days (a phone, one doctor).
 *
 * - Appointments are blocks at their time and length in their status colours (`--color-status-*`); overlapping ones sit side by side. Time outside a
 *   doctor's hours (before, the breaks, after), blocked time and closed days are hatched bands that say why. A red line marks now on today, and the grid
 *   opens scrolled to it (or to the first working hour).
 * - A free slot (the database's own list) books with the doctor, day and time chosen (`?book=1&doctor&date&time`, the existing booking sheet); in
 *   combined, a click on the empty grid books that day and time. A click (or Enter) on an appointment opens its peek (`AppointmentPeek`).
 * - Drag to move (time, doctor, another day of the week) and drag the bottom edge to change the length. Only booked and confirmed appointments move (D2;
 *   the others are locked). A drop is checked (`checkDrop`): a past time, a closed day, blocked time and time outside the doctor's hours are refused with
 *   the reason; an overlap is warned about and allowed (D3). A valid drop asks "Reschedule appointment?" then saves through `reschedule_visit`, with Undo.
 *   Touch: a long press (450 ms) picks the appointment up. Keyboard: focus an appointment, M moves it (↑ ↓ 15 min, Shift+↑ ↓ the length, ← → the doctor
 *   or the day), Enter confirms, Esc cancels; a live region says where it is.
 */
export interface CalendarGridProps {
  /** `day`: one date; `multi`: the week or three days. */
  mode: "day" | "multi";
  layout: GridLayout;
  days: DayInput[];
  /** The shown doctors, in the clinic's order. */
  doctors: { id: string; name: string }[];
  /** A doctor's identity colour (a token), for the column header and the chip. */
  hueOf: (doctorId: string) => string;
  now: Date;
  timeZone: string;
  today: string;
  canEdit: boolean;
  /** A phone: narrower rows of time. */
  compact: boolean;
  bookHref: (doctorId: string | null, date: string, time: string) => string;
  dayHref: (date: string) => string;
  /**
   * CLQ-34 phone: a tap on an appointment opens the screen's own peek (a bottom sheet) instead of the popover, and a move is driven from a bar of
   * buttons above the tab bar as well as by the keys.
   */
  onOpenAppointment?: (appointment: ScheduleAppointment, date: string) => void;
  /** CLQ-34 phone: the appointment to pick up for a move once the grid shows it (the peek's Reschedule); `onMoveStarted` is told when it was. */
  moveVisit?: string | null;
  onMoveStarted?: () => void;
}

interface Draft {
  appointment: ScheduleAppointment;
  from: DropTarget;
  to: DropTarget;
  kind: "move" | "resize";
  via: "pointer" | "keyboard";
  check: DropCheck;
}

interface Gesture {
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  active: boolean;
  timer: number | null;
  /** Minutes between the appointment's start and the point it was picked up at (a move keeps the grab point under the finger). */
  grab: number;
  kind: "move" | "resize";
  appointment: ScheduleAppointment;
  from: DropTarget;
  element: HTMLElement;
}

const LONG_PRESS_MS = 450;
const AXIS_WIDTH = "3.5rem";

/** The grid with the moves being saved drawn at their new place (until the range shows them with a new version). */
function withPending(days: DayInput[], pending: ReadonlyMap<string, PendingMove>, nameOf: (id: string) => string): DayInput[] {
  if (pending.size === 0) return days;
  const moved: { a: ScheduleAppointment; to: DropTarget }[] = [];
  const out = days.map((d) => ({
    ...d,
    appointments: d.appointments.filter((a) => {
      const p = pending.get(a.visitId);
      if (p && p.version === a.rowVersion) {
        moved.push({ a, to: p.to });
        return false;
      }
      return true;
    }),
  }));
  for (const { a, to } of moved) {
    const day = out.find((d) => d.date === to.date);
    if (!day) continue;
    day.appointments = [
      ...day.appointments,
      { ...a, doctorId: to.doctorId, doctorName: nameOf(to.doctorId), time: hhmmOf(to.start), endTime: hhmmOf(to.start + to.minutes), minutes: to.minutes },
    ];
  }
  return out;
}

const requestKey = (r: MoveRequest | null) => (r ? `${r.appointment.visitId}|${r.kind}|${r.to.date}|${r.to.doctorId}|${r.to.start}|${r.to.minutes}` : "none");

const columnKeyOf = (layout: GridLayout, date: string, doctorId: string) => `${date}|${layout === "combined" ? "*" : doctorId}`;

export function CalendarGrid(props: CalendarGridProps) {
  const { mode, layout, days, doctors, hueOf, now, timeZone, today, canEdit, compact, bookHref, dayHref, onOpenAppointment, moveVisit, onMoveStarted } = props;
  const navigate = useScheduleNavigate();
  const names = useMemo(() => new Map(doctors.map((d) => [d.id, d.name])), [doctors]);
  const nameOf = useCallback((id: string) => names.get(id) ?? "the doctor", [names]);
  const move = useCalendarMove({ timeZone, nameOf });
  const ppm = mode === "day" ? (compact ? 1.6 : 2) : compact ? 1.6 : 1.4;
  const minDraw = Math.ceil(22 / ppm);
  const doctorIds = useMemo(() => doctors.map((d) => d.id), [doctors]);
  const shownDays = useMemo(() => withPending(days, move.pending, nameOf), [days, move.pending, nameOf]);
  const axis = useMemo(() => axisWithNow(shownDays, doctorIds, now, today, timeZone), [shownDays, doctorIds, now, today, timeZone]);
  const grid = useMemo(() => buildGrid(shownDays, doctorIds, layout, axis, minDraw, nameOf), [shownDays, doctorIds, layout, axis, minDraw, nameOf]);
  const columns = useMemo(() => grid.flatMap((d) => d.columns), [grid]);
  const pendingIds = useMemo(() => new Set([...move.pending.keys()]), [move.pending]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const colRefs = useRef(new Map<string, HTMLElement>());
  const gesture = useRef<Gesture | null>(null);
  const suppressClickUntil = useRef(0);
  const [draft, setDraftState] = useState<Draft | null>(null);
  // The draft as the handlers see it between renders (a pointer up right after a move, a key right after a key).
  const draftRef = useRef<Draft | null>(null);
  const setDraft = useCallback((next: Draft | null | ((old: Draft | null) => Draft | null)) => {
    const value = typeof next === "function" ? next(draftRef.current) : next;
    draftRef.current = value;
    setDraftState(value);
  }, []);
  const [confirm, setConfirm] = useState<MoveRequest | null>(null);
  const [peek, setPeek] = useState<string | null>(null);
  const [live, setLive] = useState("");

  // The check of a target against the day the range holds (the server's truth, not the pending drawing).
  const check = useCallback(
    (appointment: ScheduleAppointment, to: DropTarget): DropCheck => {
      const day = days.find((d) => d.date === to.date);
      if (!day) return { ok: false, reason: "Pick a day on screen." };
      return checkDrop(to, { now, timeZone, doctorName: nameOf(to.doctorId), day, visitId: appointment.visitId });
    },
    [days, now, timeZone, nameOf],
  );

  const describe = useCallback(
    (d: Draft) => {
      const where = `${formatClinicDateWithWeekday(d.to.date)}, ${spanText(d.to.start, d.to.minutes)}, ${nameOf(d.to.doctorId)}`;
      const state = !d.check.ok ? `Not allowed: ${d.check.reason}` : d.check.overlaps.length > 0 ? `Overlaps ${d.check.overlaps.map((o) => o.name).join(", ")}.` : "Free.";
      return `${where}. ${state}`;
    },
    [nameOf],
  );

  // Opens the grid at now on today (a third down), else at the first working hour: once per view, date range and layout.
  const scrolledFor = useRef<string | null>(null);
  const scrollKey = `${mode}|${days[0]?.date}|${days.length}|${layout}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || scrolledFor.current === scrollKey) return;
    scrolledFor.current = scrollKey;
    const nowMinute = minuteNow(now, timeZone);
    const showsToday = days.some((d) => d.date === today) && nowMinute >= axis.start && nowMinute <= axis.end;
    let target = axis.start;
    if (showsToday) target = nowMinute;
    else {
      const starts = days.flatMap((d) => doctorIds.flatMap((id) => (d.shifts.get(id) ?? []).map((s) => toMinute(s.start))));
      if (starts.length > 0) target = Math.min(...starts);
    }
    el.scrollTop = Math.max(0, (target - axis.start) * ppm - (showsToday ? el.clientHeight / 3 : 8));
  }, [scrollKey, now, timeZone, days, today, axis, ppm, doctorIds]);

  /** The column under a point (the nearest by x) and the minute at y. */
  const locate = useCallback(
    (x: number, y: number): { column: GridColumn; minute: number } | null => {
      let best: { key: string; rect: DOMRect; dist: number } | null = null;
      for (const [key, el] of colRefs.current) {
        const rect = el.getBoundingClientRect();
        const dist = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
        if (!best || dist < best.dist) best = { key, rect, dist };
      }
      if (!best) return null;
      const column = columns.find((c) => c.key === best.key);
      if (!column) return null;
      return { column, minute: axis.start + (y - best.rect.top) / ppm };
    },
    [columns, axis.start, ppm],
  );

  const targetFor = useCallback(
    (g: Pick<Gesture, "kind" | "grab" | "from">, x: number, y: number): DropTarget | null => {
      const hit = locate(x, y);
      if (!hit) return null;
      if (g.kind === "resize") {
        const end = snapMinute(hit.minute);
        return { ...g.from, minutes: Math.max(MIN_VISIT_MINUTES, Math.min(MAX_VISIT_MINUTES, end - g.from.start)) };
      }
      return {
        doctorId: hit.column.doctorId ?? g.from.doctorId,
        date: hit.column.date,
        start: Math.max(0, snapMinute(hit.minute - g.grab)),
        minutes: g.from.minutes,
      };
    },
    [locate],
  );

  const autoScroll = (x: number, y: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (y < r.top + 48) el.scrollTop -= 14;
    else if (y > r.bottom - 32) el.scrollTop += 14;
    if (x < r.left + 64) el.scrollLeft -= 14;
    else if (x > r.right - 32) el.scrollLeft += 14;
  };

  const preventTouchScroll = useCallback((event: TouchEvent) => event.preventDefault(), []);

  const endGesture = useCallback(() => {
    const g = gesture.current;
    if (g?.timer != null) window.clearTimeout(g.timer);
    if (g?.active) document.removeEventListener("touchmove", preventTouchScroll);
    gesture.current = null;
  }, [preventTouchScroll]);

  const activate = useCallback(
    (g: Gesture, x: number, y: number) => {
      g.active = true;
      if (g.touch) {
        document.addEventListener("touchmove", preventTouchScroll, { passive: false });
        try {
          g.element.setPointerCapture(g.pointerId);
        } catch {
          // The pointer went away before the long press ended.
        }
        navigator.vibrate?.(10);
      }
      const to = targetFor(g, x, y) ?? g.from;
      setPeek(null);
      setDraft({ appointment: g.appointment, from: g.from, to, kind: g.kind, via: "pointer", check: check(g.appointment, to) });
    },
    [targetFor, check, preventTouchScroll, setDraft],
  );

  /** A drop (pointer up, or Enter in the keyboard move): the same spot does nothing; a refused one says why; a valid one asks to confirm. */
  const finish = useCallback(
    (d: Draft) => {
      setDraft(null);
      if (sameSpot(d.from, d.to)) return;
      if (!d.check.ok) {
        setLive(`${d.appointment.name} was not moved. ${d.check.reason}`);
        notify.info(`Can't move ${d.appointment.name} there. ${d.check.reason}`);
        return;
      }
      setConfirm({ appointment: d.appointment, from: d.from, to: d.to, kind: d.kind, overlaps: d.check.overlaps });
    },
    [setDraft],
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>, a: ScheduleAppointment, from: DropTarget, kind: "move" | "resize") => {
    if (!canDrag(a, canEdit) || draftRef.current?.via === "keyboard") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (kind === "resize") event.stopPropagation();
    const colEl = (event.currentTarget as HTMLElement).closest<HTMLElement>("[data-cal-col]");
    const top = colEl?.getBoundingClientRect().top ?? 0;
    const minute = axis.start + (event.clientY - top) / ppm;
    const touch = event.pointerType !== "mouse";
    const g: Gesture = {
      pointerId: event.pointerId,
      touch,
      x: event.clientX,
      y: event.clientY,
      active: false,
      timer: null,
      grab: Math.max(0, minute - from.start),
      kind,
      appointment: a,
      from,
      element: event.currentTarget as HTMLElement,
    };
    endGesture();
    gesture.current = g;
    if (touch) {
      const { clientX, clientY } = event;
      g.timer = window.setTimeout(() => {
        if (gesture.current === g) activate(g, clientX, clientY);
      }, LONG_PRESS_MS);
    } else {
      try {
        g.element.setPointerCapture(event.pointerId);
      } catch {
        // Capture is best effort.
      }
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    if (!g.active) {
      const dist = Math.hypot(event.clientX - g.x, event.clientY - g.y);
      if (!g.touch && dist > 4) activate(g, event.clientX, event.clientY);
      // A finger that moves before the long press is a scroll: let the browser have it.
      else if (g.touch && dist > 10) endGesture();
      return;
    }
    autoScroll(event.clientX, event.clientY);
    const to = targetFor(g, event.clientX, event.clientY);
    if (!to) return;
    setDraft((old) => (old && sameSpot(old.to, to) ? old : { appointment: g.appointment, from: g.from, to, kind: g.kind, via: "pointer", check: check(g.appointment, to) }));
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const wasActive = g.active;
    endGesture();
    if (!wasActive) return;
    suppressClickUntil.current = Date.now() + 400;
    const d = draftRef.current;
    if (d) finish(d);
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== event.pointerId) return;
    const wasActive = g.active;
    endGesture();
    if (wasActive) setDraft(null);
  };

  // Esc drops a pointer drag; a drag that loses its window (another app) ends.
  useEffect(() => {
    if (!draft || draft.via !== "pointer") return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      endGesture();
      setDraft(null);
    };
    const onBlur = () => {
      endGesture();
      setDraft(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [draft, endGesture, setDraft]);

  useEffect(() => endGesture, [endGesture]);

  /** Starts a keyboard-style move of `a` (the M key, or the phone peek's Reschedule). */
  const startKeyMove = useCallback(
    (a: ScheduleAppointment, from: DropTarget) => {
      if (!canDrag(a, canEdit)) {
        setLive(`${a.name} cannot be moved: only a booked or confirmed appointment moves.`);
        return;
      }
      setPeek(null);
      const next: Draft = { appointment: a, from, to: from, kind: "move", via: "keyboard", check: check(a, from) };
      setDraft(next);
      setLive(
        onOpenAppointment
          ? `Moving ${a.name}. Use Earlier and Later, then Move; or Cancel.`
          : `Moving ${a.name}. Up and down arrows: 15 minutes; Shift: the length; left and right: ${layout === "combined" ? "the day" : "the doctor or the day"}. Enter to confirm, Escape to cancel.`,
      );
    },
    [canEdit, check, onOpenAppointment, layout, setDraft],
  );

  /** Moves the keyboard draft `step` minutes (the phone bar's Earlier and Later). */
  const nudge = useCallback(
    (step: number) => {
      const mine = draftRef.current;
      if (!mine || mine.via !== "keyboard") return;
      const to: DropTarget = { ...mine.to, minutes: mine.from.minutes, start: Math.max(0, mine.to.start + step) };
      const nextDraft: Draft = { ...mine, to, kind: "move", check: check(mine.appointment, to) };
      setDraft(nextDraft);
      setLive(describe(nextDraft));
    },
    [check, describe, setDraft],
  );

  // The phone peek's Reschedule: pick the appointment up once the grid holds it, and bring it into view.
  useEffect(() => {
    if (!moveVisit) return;
    for (const day of grid) {
      for (const column of day.columns) {
        const event = column.events.find((e) => e.appointment.visitId === moveVisit);
        if (!event) continue;
        const a = event.appointment;
        const frame = window.requestAnimationFrame(() => {
          startKeyMove(a, { doctorId: a.doctorId, date: column.date, start: event.start, minutes: a.minutes });
          onMoveStarted?.();
          const el = scrollRef.current?.querySelector<HTMLElement>(`[data-appointment="${moveVisit}"] [data-appointment-block]`);
          el?.scrollIntoView({ block: "center" });
          el?.focus({ preventScroll: true });
        });
        return () => window.cancelAnimationFrame(frame);
      }
    }
  }, [moveVisit, grid, startKeyMove, onMoveStarted]);

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, a: ScheduleAppointment, from: DropTarget) => {
    const d = draftRef.current;
    const mine = d?.via === "keyboard" && d.appointment.visitId === a.visitId ? d : null;
    if (!mine) {
      if ((event.key === "m" || event.key === "M") && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        startKeyMove(a, from);
      }
      return;
    }
    let to: DropTarget | null = null;
    let kind = mine.kind;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
      setLive(`Move of ${a.name} cancelled.`);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      finish(mine);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = event.key === "ArrowUp" ? -KEY_STEP_MINUTES : KEY_STEP_MINUTES;
      if (event.shiftKey) {
        kind = "resize";
        to = { ...mine.from, minutes: Math.max(MIN_VISIT_MINUTES, Math.min(MAX_VISIT_MINUTES, mine.to.minutes + step)) };
      } else {
        kind = "move";
        to = { ...mine.to, minutes: mine.from.minutes, start: Math.max(0, mine.to.start + step) };
      }
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const index = columns.findIndex((c) => c.key === columnKeyOf(layout, mine.to.date, mine.to.doctorId));
      const next = columns[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (next) {
        kind = "move";
        to = { ...mine.to, minutes: mine.from.minutes, date: next.date, doctorId: next.doctorId ?? mine.from.doctorId };
      }
    }
    if (!to) return;
    event.preventDefault();
    const nextDraft: Draft = { ...mine, to, kind, check: check(a, to) };
    setDraft(nextDraft);
    setLive(describe(nextDraft));
  };

  const draftKey = draft ? columnKeyOf(layout, draft.to.date, draft.to.doctorId) : null;
  const multiLanes = mode === "multi" && layout === "side" && doctors.length > 1;
  const laneMin = compact ? 6 : multiLanes ? 3.75 : 7;

  return (
    <section
      aria-label={mode === "day" ? `Calendar, ${formatClinicDateLong(days[0]!.date)}` : "Calendar"}
      data-calendar=""
      data-week-grid={mode === "multi" ? "" : undefined}
      data-calendar-mode={mode}
      data-calendar-layout={layout}
      className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-surface"
    >
      <div
        ref={scrollRef}
        data-calendar-scroll=""
        className={cn(
          "relative overflow-auto overscroll-contain",
          compact ? "max-h-[calc(100dvh-17rem)] min-h-[22rem]" : "max-h-[calc(100dvh-14.5rem)] min-h-[28rem]",
        )}
      >
        <div className="relative min-w-fit">
          <div className="sticky top-0 z-30 flex border-b border-border bg-surface">
            <div
              aria-hidden="true"
              className="sticky left-0 z-10 flex shrink-0 items-end justify-center bg-surface pb-1.5 text-caption text-fg-muted"
              style={{ width: AXIS_WIDTH }}
            >
              {zoneAbbr(timeZone)}
            </div>
            {grid.map((day) => (
              <DayHeader
                key={day.date}
                day={day}
                mode={mode}
                doctors={doctors}
                hueOf={hueOf}
                today={today}
                laneMin={laneMin}
                multiLanes={multiLanes}
                dayHref={dayHref}
                onOpen={(href) => navigate(href)}
              />
            ))}
          </div>
          <div className="flex" style={{ height: (axis.end - axis.start) * ppm }}>
            <TimeAxis axis={axis} ppm={ppm} now={now} timeZone={timeZone} showsToday={days.some((d) => d.date === today)} />
            {grid.map((day) => (
              <div
                key={day.date}
                data-week-grid-column={mode === "multi" ? day.date : undefined}
                className={cn("flex border-l border-border", day.date < today && "bg-surface-soft")}
                style={dayStyle(day, mode, laneMin)}
              >
                {day.columns.map((column) => (
                  <Column
                    key={column.key}
                    column={column}
                    mode={mode}
                    layout={layout}
                    axis={axis}
                    ppm={ppm}
                    now={now}
                    today={today}
                    timeZone={timeZone}
                    canEdit={canEdit}
                    nameOf={nameOf}
                    pendingIds={pendingIds}
                    draft={draft}
                    ghostHere={draftKey === column.key}
                    peek={peek}
                    setPeek={setPeek}
                    registerColumn={(el) => {
                      if (el) colRefs.current.set(column.key, el);
                      else colRefs.current.delete(column.key);
                    }}
                    bookHref={bookHref}
                    onBook={(href) => navigate(href)}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerCancel}
                    onKeyDown={onKeyDown}
                    suppressClick={() => Date.now() < suppressClickUntil.current}
                    lanes={multiLanes}
                    onOpen={onOpenAppointment}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      {canEdit && (
        <p className="hidden items-center gap-1.5 border-t border-border bg-surface-soft px-3 py-1.5 text-caption text-fg-secondary lg:flex pointer-coarse:hidden" data-calendar-keys="">
          Keyboard: focus an appointment, press <Kbd>M</Kbd> to move, <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> 15 min (<Kbd>Shift</Kbd> the length), <Kbd>←</Kbd>
          <Kbd>→</Kbd> {layout === "combined" ? "day" : "doctor or day"}, <Kbd>Enter</Kbd> to confirm, <Kbd>Esc</Kbd> to cancel.
        </p>
      )}
      {onOpenAppointment && draft?.via === "keyboard" && (
        <MoveBar
          draft={draft}
          onEarlier={() => nudge(-KEY_STEP_MINUTES)}
          onLater={() => nudge(KEY_STEP_MINUTES)}
          onCancel={() => {
            const name = draft.appointment.name;
            setDraft(null);
            setLive(`Move of ${name} cancelled.`);
          }}
          onMove={() => {
            const d = draftRef.current;
            if (d) finish(d);
          }}
        />
      )}
      <p className="sr-only" aria-live="assertive" data-calendar-live="">
        {live}
      </p>
      <MoveConfirmDialog
        key={requestKey(confirm ?? move.conflict?.request ?? null)}
        request={confirm ?? move.conflict?.request ?? null}
        taken={confirm === null && move.conflict !== null}
        nameOf={nameOf}
        onCancel={() => {
          setConfirm(null);
          move.clearConflict();
        }}
        onConfirm={(notifyPatient) => {
          const conflict = confirm === null ? move.conflict : null;
          const request = confirm ?? conflict?.request;
          setConfirm(null);
          move.clearConflict();
          if (!request) return;
          // A time the command said is held: the user confirmed it, so it is sent as overbooked.
          void move.send(request, conflict ? conflict.notifyPatient : notifyPatient, conflict !== null);
        }}
      />
    </section>
  );
}

/** The axis widened to hold now when today is shown (the red line is never off the grid during opening hours). */
function axisWithNow(days: DayInput[], doctorIds: string[], now: Date, today: string, timeZone: string): GridAxis {
  const base = axisOfDays(days, doctorIds);
  if (!days.some((d) => d.date === today)) return base;
  const m = minuteNow(now, timeZone);
  return { start: Math.min(base.start, Math.floor(m / 60) * 60), end: Math.max(base.end, Math.min(24 * 60, Math.ceil((m + 1) / 60) * 60)) };
}


function minuteNow(now: Date, timeZone: string): number {
  const c = clockOf(now, timeZone);
  return c.hour * 60 + c.minute;
}

function toMinute(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** "IST" for Asia/Kolkata, else the zone's own short name. */
function zoneAbbr(timeZone: string): string {
  if (timeZone === "Asia/Kolkata" || timeZone === "Asia/Calcutta") return "IST";
  try {
    return new Intl.DateTimeFormat("en-IN", { timeZone, timeZoneName: "short" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

function dayStyle(day: GridDay, mode: "day" | "multi", laneMin: number): CSSProperties {
  const n = day.columns.length;
  if (mode === "multi" && day.closed) return { flex: "0 0 4.5rem" };
  if (mode === "day") return { flex: `${n} 1 0`, minWidth: `${n * (n > 1 ? 12 : 10)}rem` };
  return { flex: `${n} 1 0`, minWidth: `${Math.max(n * laneMin, 6.5)}rem` };
}

function DayHeader({
  day,
  mode,
  doctors,
  hueOf,
  today,
  laneMin,
  multiLanes,
  dayHref,
  onOpen,
}: {
  day: GridDay;
  mode: "day" | "multi";
  doctors: { id: string; name: string }[];
  hueOf: (id: string) => string;
  today: string;
  laneMin: number;
  multiLanes: boolean;
  dayHref: (date: string) => string;
  onOpen: (href: string) => void;
}) {
  const appts = day.columns.flatMap((c) => c.events.map((e) => e.appointment));
  const countText = (list: ScheduleAppointment[]) => {
    const waiting = list.filter((a) => a.status === "waiting").length;
    return (
      <>
        {list.length} {list.length === 1 ? "appt" : "appts"}
        {waiting > 0 && <span className="font-semibold text-status-waiting-fg"> · {waiting} waiting</span>}
      </>
    );
  };
  if (mode === "day") {
    return (
      <div className="flex border-l border-border" style={dayStyle(day, mode, laneMin)}>
        {day.columns.map((c) => {
          const doctor = c.doctorId ? doctors.find((d) => d.id === c.doctorId) : null;
          const list = c.events.map((e) => e.appointment);
          return (
            <div
              key={c.key}
              className="flex min-w-0 flex-1 items-center gap-2 border-l border-border px-2.5 py-2 first:border-l-0"
              style={{ boxShadow: `inset 0 3px 0 ${doctor ? hueOf(doctor.id) : "var(--color-border-strong)"}` }}
            >
              {doctor ? (
                <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-pill bg-sunken text-label font-semibold text-fg">
                  {initialsOf(doctor.name)}
                </span>
              ) : (
                <span aria-hidden="true" className="flex shrink-0 -space-x-1">
                  {doctors.slice(0, 4).map((d) => (
                    <span key={d.id} className="size-2.5 rounded-pill ring-2 ring-surface" style={{ background: hueOf(d.id) }} />
                  ))}
                </span>
              )}
              <div className="min-w-0">
                <h2 className="truncate font-display text-title-3 text-fg">{doctor ? doctor.name : "All doctors"}</h2>
                <p className="truncate text-caption text-fg-muted">{countText(list)}</p>
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  const isToday = day.date === today;
  const href = dayHref(day.date);
  const [weekday, dateNumber] = [shortWeekday(day.date), Number(day.date.slice(8))];
  return (
    <div className="flex min-w-0 flex-col border-l border-border" style={dayStyle(day, mode, laneMin)}>
      <Link
        href={href}
        prefetch={false}
        onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onOpen(href);
        }}
        data-week-grid-day={day.date}
        aria-label={`${formatClinicDateLong(day.date)}: open the day`}
        aria-current={isToday ? "date" : undefined}
        className="flex min-h-11 flex-col items-center justify-center gap-0.5 px-1 py-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-fine:min-h-8"
      >
        <span className={cn("text-caption font-semibold tracking-caps uppercase", isToday ? "text-accent" : "text-fg-muted")}>{weekday}</span>
        <span
          className={cn(
            "inline-flex size-7 items-center justify-center rounded-pill font-display text-title-2 tabular-nums",
            isToday ? "bg-accent text-fg-on-accent" : "text-fg",
          )}
        >
          {dateNumber}
        </span>
        <span className="text-caption text-fg-muted">{day.closed ? "Closed" : countText(appts)}</span>
      </Link>
      {multiLanes && !day.closed && (
        <div aria-hidden="true" className="flex border-t border-border">
          {day.columns.map((c) => (
            <span
              key={c.key}
              className="min-w-0 flex-1 truncate py-0.5 text-center text-caption font-semibold text-fg-secondary"
              style={{ boxShadow: `inset 0 -2px 0 ${c.doctorId ? hueOf(c.doctorId) : "transparent"}` }}
            >
              {c.doctorId ? initialsOf(doctors.find((d) => d.id === c.doctorId)?.name ?? "") : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
function shortWeekday(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  return WEEKDAY_SHORT[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!;
}

function TimeAxis({ axis, ppm, now, timeZone, showsToday }: { axis: GridAxis; ppm: number; now: Date; timeZone: string; showsToday: boolean }) {
  const hours: number[] = [];
  for (let m = axis.start; m < axis.end; m += 60) hours.push(m);
  const nowMinute = minuteNow(now, timeZone);
  return (
    <div aria-hidden="true" className="sticky left-0 z-20 shrink-0 border-r border-border bg-surface" style={{ width: AXIS_WIDTH }}>
      {hours.map((m) => (
        <span key={m} className="absolute right-1.5 text-caption text-fg-muted tabular-nums" style={{ top: (m - axis.start) * ppm + (m === axis.start ? 2 : -7) }}>
          {formatClinicTime(hhmmOf(m)).replace(":00", "")}
        </span>
      ))}
      {showsToday && nowMinute >= axis.start && nowMinute <= axis.end && (
        <span
          className="absolute left-0.5 z-10 -translate-y-1/2 rounded-sm bg-danger-solid px-1 text-caption font-semibold text-fg-on-accent tabular-nums"
          style={{ top: (nowMinute - axis.start) * ppm }}
          data-now-label=""
        >
          {formatClinicTime(hhmmOf(nowMinute)).replace(/ (am|pm)$/, "")}
        </span>
      )}
    </div>
  );
}

interface ColumnProps {
  column: GridColumn;
  mode: "day" | "multi";
  layout: GridLayout;
  axis: GridAxis;
  ppm: number;
  now: Date;
  today: string;
  timeZone: string;
  canEdit: boolean;
  nameOf: (id: string) => string;
  pendingIds: ReadonlySet<string>;
  draft: Draft | null;
  ghostHere: boolean;
  peek: string | null;
  setPeek: (id: string | null) => void;
  registerColumn: (el: HTMLElement | null) => void;
  bookHref: (doctorId: string | null, date: string, time: string) => string;
  onBook: (href: string) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>, a: ScheduleAppointment, from: DropTarget, kind: "move" | "resize") => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, a: ScheduleAppointment, from: DropTarget) => void;
  suppressClick: () => boolean;
  lanes: boolean;
  /** CLQ-34 phone: the screen's own peek instead of the popover. */
  onOpen?: (appointment: ScheduleAppointment, date: string) => void;
}

function Column(props: ColumnProps) {
  const { column, mode, layout, axis, ppm, now, today, timeZone, canEdit, nameOf, draft, ghostHere, registerColumn, bookHref, onBook } = props;
  const doctorName = column.doctorId ? nameOf(column.doctorId) : "All doctors";
  const label = mode === "day" ? doctorName : `${column.doctorId ? `${doctorName}, ` : ""}${formatClinicDateWithWeekday(column.date)}`;
  const nowMinute = minuteNow(now, timeZone);
  const showNow = column.date === today && nowMinute >= axis.start && nowMinute <= axis.end;
  const top = (m: number) => (m - axis.start) * ppm;
  const hourPx = 60 * ppm;
  const freeTabbable = mode === "day";

  // Combined: a click on the empty grid books that day and time (a 15-minute step), any doctor.
  const onBackground = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!canEdit || layout !== "combined" || column.closed) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const minute = snapMinute(axis.start + (event.clientY - rect.top) / ppm - 7, 15);
    if (minute >= axis.start && minute < axis.end) onBook(bookHref(null, column.date, hhmmOf(minute)));
  };

  return (
    <section
      ref={registerColumn}
      aria-label={label}
      data-cal-col={column.key}
      data-doctor-column={mode === "day" && column.doctorId ? column.doctorId : undefined}
      data-doctor-lane={mode === "multi" && column.doctorId ? column.doctorId : undefined}
      data-closed={column.closed || undefined}
      className="relative isolate min-w-0 flex-1 border-l border-border first:border-l-0"
      style={{ backgroundImage: `linear-gradient(to bottom, var(--color-border) 1px, transparent 1px)`, backgroundSize: `100% ${hourPx}px` }}
    >
      <div aria-hidden="true" data-cal-bg="" className={cn("absolute inset-0", layout === "combined" && canEdit && !column.closed && "cursor-copy")} onClick={onBackground} />
      {column.bands.map((band, i) => (
        <Band key={`${band.kind}-${band.start}-${i}`} band={band} top={top(band.start)} height={(band.end - band.start) * ppm} compact={mode === "multi"} />
      ))}
      {column.free.length > 0 && (
        <ul aria-label={`Free times, ${label}`} className="contents">
          {column.free.map((f) => {
            const href = bookHref(column.doctorId, column.date, f.slot.time);
            return (
              <li key={f.slot.time} className="absolute inset-x-0.5 z-[1]" style={{ top: top(f.start) + 1, height: Math.max(12, f.slot.minutes * ppm - 2) }}>
                {canEdit ? (
                  <Link
                    href={href}
                    prefetch={false}
                    tabIndex={freeTabbable ? undefined : -1}
                    onClick={inPlace(onBook, href)}
                    data-free-slot={f.slot.time}
                    data-free-slot-date={column.date}
                    aria-label={`Book ${formatClinicTime(f.slot.time)}, ${column.doctorId ? `${nameOf(column.doctorId)}, ` : ""}${formatClinicDateWithWeekday(column.date)}`}
                    className="group flex h-full items-start gap-1 overflow-hidden rounded-sm px-1.5 text-caption text-accent opacity-0 transition-opacity hover:bg-accent-tint hover:opacity-100 focus-visible:bg-accent-tint focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <Plus aria-hidden="true" className="mt-px size-3 shrink-0" />
                    <span className="truncate tabular-nums">{formatClinicTime(f.slot.time)}</span>
                  </Link>
                ) : (
                  <span data-free-slot={f.slot.time} data-free-slot-date={column.date} className="sr-only">
                    Free {formatClinicTime(f.slot.time)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {column.events.length > 0 && (
        <ul aria-label={`Appointments, ${label}`} className="contents">
          {column.events.map((event) => (
            <EventBlock key={event.appointment.visitId} {...props} event={event} top={top(event.start)} />
          ))}
        </ul>
      )}
      {ghostHere && draft && <Ghost draft={draft} top={top(draft.to.start)} height={draft.to.minutes * ppm} doctorName={nameOf(draft.to.doctorId)} />}
      {showNow && (
        <div aria-hidden="true" data-now-line="" className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-danger-solid" style={{ top: top(nowMinute) }}>
          <span className="absolute -top-[5px] -left-1 size-2 rounded-pill bg-danger-solid" />
        </div>
      )}
    </section>
  );
}

function Band({ band, top, height, compact }: { band: GridBand; top: number; height: number; compact: boolean }) {
  const hatch = "bg-[repeating-linear-gradient(135deg,transparent_0_6px,var(--color-border)_6px_7px)]";
  return (
    <div
      data-band={band.kind}
      data-schedule-block={band.blockId}
      className={cn(
        "pointer-events-none absolute inset-x-0 z-0 overflow-hidden",
        hatch,
        band.kind === "block" ? "border-l-4 border-border-control bg-surface-muted" : "bg-surface-soft",
      )}
      style={{ top, height }}
    >
      {height >= 22 && (
        <span
          className={cn(
            "absolute top-1.5 left-1/2 inline-flex max-w-[calc(100%-0.5rem)] -translate-x-1/2 items-center gap-1 truncate rounded-pill border border-border bg-surface px-2 py-0.5 text-caption text-fg-secondary",
            band.kind === "block" && "font-semibold text-fg",
            compact && "px-1",
          )}
        >
          {band.kind === "block" && <Lock aria-hidden="true" className="size-3 shrink-0" />}
          <span className="truncate">{band.label}</span>
        </span>
      )}
    </div>
  );
}

function Ghost({ draft, top, height, doctorName }: { draft: Draft; top: number; height: number; doctorName: string }) {
  const bad = !draft.check.ok;
  const warn = draft.check.ok && draft.check.overlaps.length > 0;
  return (
    <div
      aria-hidden="true"
      data-move-ghost=""
      data-valid={bad ? "false" : "true"}
      className={cn(
        "pointer-events-none absolute inset-x-1 z-30 overflow-hidden rounded-sm border-2 px-1.5 py-0.5 text-caption font-semibold shadow-popover",
        bad ? "border-danger-border bg-danger-bg text-danger-fg" : warn ? "border-warning-border bg-warning-bg text-warning-fg" : "border-accent bg-accent-tint text-accent",
      )}
      style={{ top, height: Math.max(20, height) }}
    >
      <span className="block truncate">
        {spanText(draft.to.start, draft.to.minutes)} · {doctorName}
      </span>
      {!draft.check.ok && <span className="block truncate font-normal">{draft.check.reason}</span>}
      {warn && <span className="block truncate font-normal">Overlaps {draft.check.ok ? draft.check.overlaps.map((o) => o.name).join(", ") : ""}</span>}
    </div>
  );
}

function EventBlock(props: ColumnProps & { event: GridEvent; top: number }) {
  const { event, top, column, layout, ppm, canEdit, pendingIds, draft, peek, setPeek, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onKeyDown, suppressClick, lanes, onOpen } = props;
  const a = event.appointment;
  const status = displayVisitStatus(a.status);
  const Icon = a.status === "confirmed" ? Check : status.icon;
  const height = Math.max(20, (event.end - event.start) * ppm - 2);
  const width = 100 / event.lanes;
  const draggable = canDrag(a, canEdit);
  const from: DropTarget = { doctorId: a.doctorId, date: column.date, start: event.start, minutes: a.minutes };
  const moving = draft?.appointment.visitId === a.visitId;
  const saving = pendingIds.has(a.visitId);
  const tall = height >= 36;
  const narrow = lanes || event.lanes > 2;
  const span = spanText(event.start, a.minutes);
  const name = `${a.name}, ${span}, ${status.label}${layout === "combined" ? `, ${a.doctorName}` : ""}${a.overbooked ? ", overbooked" : ""}${a.outsideHours ? ", outside hours" : ""}`;
  return (
    <li
      data-appointment={a.visitId}
      data-status={a.status}
      data-draggable={draggable ? "true" : "false"}
      className={cn(
        "absolute z-10 px-0.5 transition-opacity",
        // The appointment being moved keeps its contrast (axe, WCAG 1.4.3): a dashed outline marks it instead of fading it.
        moving && "[&>button]:outline-2 [&>button]:outline-offset-1 [&>button]:outline-accent [&>button]:outline-dashed",
        saving && "opacity-70",
      )}
      style={{ top: top + 1, height, left: `${event.lane * width}%`, width: `${width}%` }}
      aria-busy={saving || undefined}
    >
      <Popover
        open={!onOpen && peek === a.visitId}
        onOpenChange={(open) => {
          if (!onOpen) setPeek(open ? a.visitId : null);
          // The phone opens its own peek; not while an appointment is being moved.
          else if (open && draft === null) onOpen(a, column.date);
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={name}
            aria-keyshortcuts={draggable ? "M" : undefined}
            aria-roledescription={draggable ? "movable appointment" : undefined}
            data-appointment-block=""
            onClick={(e) => {
              if (suppressClick()) e.preventDefault();
            }}
            onPointerDown={(e) => onPointerDown(e, a, from, "move")}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onContextMenu={(e) => {
              // A long press picks the appointment up on a touch screen: no context menu or text callout there.
              if (draggable && window.matchMedia("(pointer: coarse)").matches) e.preventDefault();
            }}
            onKeyDown={(e) => onKeyDown(e, a, from)}
            className={cn(
              "flex h-full w-full touch-manipulation flex-col items-start overflow-hidden rounded-sm border-l-4 px-1.5 py-0.5 text-left text-caption shadow-theme-xs select-none [-webkit-touch-callout:none] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
              STATUS_CHIP_TONE[status.tone],
              a.overbooked && "ring-1 ring-warning-fg ring-inset",
              draggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
            )}
            style={{ borderLeftColor: `var(--color-status-${status.tone}-border, currentColor)` }}
          >
            <span className={cn("flex w-full min-w-0 items-center gap-1", !tall && "flex-nowrap")}>
              {layout === "combined" && (
                <span className="inline-flex shrink-0 rounded-sm bg-sunken px-1 text-caption font-semibold text-fg">{initialsOf(a.doctorName)}</span>
              )}
              {Icon && <Icon aria-hidden="true" className="size-3 shrink-0" strokeWidth={2.25} />}
              <span className="truncate font-semibold">{a.name}</span>
              {!tall && !narrow && <span className="shrink-0 tabular-nums opacity-90">{formatClinicTime(a.time)}</span>}
              {a.outsideHours && <Clock aria-hidden="true" data-outside-hours-icon="" className="size-3 shrink-0" strokeWidth={2} />}
              {!draggable && canEdit && tall && !narrow && <Lock aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />}
            </span>
            {tall && <span className="w-full truncate tabular-nums opacity-90">{narrow ? formatClinicTime(a.time) : span}</span>}
            {tall && height >= 52 && !narrow && <span className="w-full truncate font-semibold opacity-90">{status.label}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-auto max-h-[min(30rem,var(--radix-popover-content-available-height))]">
          <AppointmentPeek appointment={a} date={column.date} onDone={() => setPeek(null)} />
        </PopoverContent>
      </Popover>
      {draggable && height >= 24 && (
        <div
          aria-hidden="true"
          data-resize-handle=""
          className="absolute inset-x-2 bottom-0 h-2 cursor-ns-resize touch-none rounded-b-sm hover:bg-[color-mix(in_srgb,currentColor_20%,transparent)]"
          onPointerDown={(e) => onPointerDown(e, a, from, "resize")}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
        />
      )}
    </li>
  );
}

/**
 * The phone's move bar (CLQ-34, the PO-approved phone mock): while an appointment is picked up for a move (the peek's Reschedule), the bar above the
 * tab bar says where it is going and offers Earlier and Later (15 minutes), Cancel and Move (the same confirm, rules and Undo as a drag).
 */
function MoveBar({ draft, onEarlier, onLater, onCancel, onMove }: { draft: Draft; onEarlier: () => void; onLater: () => void; onCancel: () => void; onMove: () => void }) {
  const detail = !draft.check.ok
    ? ` · ${draft.check.reason}`
    : draft.check.overlaps.length > 0
      ? ` · overlaps ${draft.check.overlaps.map((o) => o.name).join(", ")}`
      : "";
  return (
    <div
      role="region"
      aria-label="Move appointment"
      data-move-bar=""
      className="fixed inset-x-3 bottom-[calc(var(--spacing-bottom-bar)+env(safe-area-inset-bottom,0px)+0.75rem)] z-40 flex flex-col gap-2 rounded-lg border border-border bg-surface p-3 shadow-popover"
    >
      <div className="min-w-0">
        <p className="truncate text-body-md font-semibold text-fg">Moving {draft.appointment.name}</p>
        <p className="truncate text-body-sm text-fg-secondary tabular-nums" data-move-bar-where="">
          {spanText(draft.to.start, draft.to.minutes)}
          {detail}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" className="min-h-11 min-w-11 px-0" aria-label="15 minutes earlier" onClick={onEarlier}>
          <ChevronUp aria-hidden="true" className="size-5" />
        </Button>
        <Button type="button" variant="secondary" className="min-h-11 min-w-11 px-0" aria-label="15 minutes later" onClick={onLater}>
          <ChevronDown aria-hidden="true" className="size-5" />
        </Button>
        <Button type="button" variant="secondary" className="ml-auto min-h-11" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" className="min-h-11" onClick={onMove} disabled={sameSpot(draft.from, draft.to)}>
          Move
        </Button>
      </div>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient, type Query, type QueryClient } from "@tanstack/react-query";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DayStrip } from "@/components/ui/day-strip";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { ChipGroup } from "@/components/ui/chip-group";
import { SlotPicker, type Slot } from "@/components/ui/slot-picker";
import { SmartAssistLabel } from "@/components/clinical/smart-assist-label";
import { getSlotBoard } from "@/features/visits/scheduling";
import { fill } from "@/features/visits/slot-conflicts";
import { serverNowOf, slotLoadOf, type ScheduleRange, type SlotBoardView } from "@/features/schedule/range";
import { suggestSlots, type FreeSlot, type TimeBand } from "@/features/visits/suggest-slots";
import { useClinicTimeZone, useClinicToday } from "@/lib/datetime/client";
import { formatClinicTime } from "@/lib/datetime/format";
import { weekdayOfYmd } from "@/lib/datetime";
import { en } from "@/messages/en";
import type { DoctorChoice } from "./use-doctors";
import { toBoardView, viewFreeSlots, viewPickerSlots } from "./slot-adapter";

export type { SlotBoardView } from "@/features/schedule/range";

/**
 * SlotSection (V2-08 08-04b, R-15, R-16): the doctor, the day and the time of a booking, a move or a waitlist promotion,
 * one component for all three. The free slots come from the database (`getAvailableSlots` -> `available_slots`, the list
 * the commands check again) and are shown in the clinic's wall-clock time through the slot adapter. In booking the earliest
 * free slot is preselected (`preselect`); in a move nothing is preselected. "Pick another time" takes any quarter hour: the
 * command refuses it when the doctor is off duty, blocked or booked, and the caller then asks for the overbooking or the
 * override (`SlotWarningDialog`, CLQ-9: warned before sending).
 *
 * Smart Assist (V2-08 08-05, AI-13, R-18): with `assist` (the clinic holds `assist.slots`) the top three free starts that cover the
 * doctor's average consult, ranked by the patient's usual time of day and then the earliest, show above the picker as chips
 * labelled "Smart Assist", and `preselect` chooses the first of them instead of the earliest free slot. Without `assist` the
 * section behaves as before. `assistPending` holds the preselection back until the assist inputs have arrived.
 * V2-09e 09E-12 (R-10): when the Schedule's range query holds the date and the doctor (a booking opened from the Schedule), the slots come from it (the
 * same SQL list, read with the range; kept current by the live layer) with no call; otherwise, and always for a move (the visit's own slot must be listed
 * again), `getAvailableSlots` as before.
 * PR 2 review I-3: only a range a screen is showing counts (an ACTIVE query: the Schedule is mounted, so the live layer and its heartbeat keep it current).
 * A range held in the cache that no screen shows (the user left the Schedule; it may be minutes behind when a signal was lost) is never used: the sheet
 * asks the server. The section subscribes to that range, so a booking or a block made elsewhere while the sheet is open updates the picker.
 * CLQ-9: the section reads the slot BOARD (`getSlotBoard` -> `slot_board`, or the range's `slot_load` with no call): the whole grid with the visits
 * booked in each slot, the weekday's shifts and whether the date is the doctor's day off. A booked slot shows inline as "11:00 am · 1 booked" (D5) and
 * stays selectable; preselection and Smart Assist offer only slots nobody is booked in. On a day off the picker is replaced by an alert (D1: appointments
 * cannot be booked; a walk-in can). `onBoard` hands the loaded board to the sheet, which warns before it sends (`useSlotWarning`) with no second read.
 */
export interface SlotPlan {
  doctorId: string;
  /** Clinic date `YYYY-MM-DD`. */
  date: string;
  /** Clinic wall-clock `HH:mm`; null until a slot is chosen. */
  time: string | null;
  /** The chosen free slot's length in minutes; null for a time typed by hand. */
  minutes: number | null;
}

export interface SlotSectionProps {
  doctors: readonly DoctorChoice[];
  plan: SlotPlan;
  onPlanChange: (plan: SlotPlan) => void;
  /** A visit being moved: its own slot is listed again. */
  excludeVisitId?: string;
  /** Choose the earliest free slot as soon as the list arrives and nothing is chosen. */
  preselect?: boolean;
  /** Days offered in the strip (default 21). */
  days?: number;
  /** Smart Assist inputs when the clinic is entitled (`assist.slots`); null or absent: the basic earliest-slot rule. */
  assist?: { avgConsultMinutes: number | null; preferredBand: TimeBand | null } | null;
  /** The assist inputs are still being read: do not preselect yet. */
  assistPending?: boolean;
  /** Called with the loaded slot board of the chosen doctor and date whenever it changes (null while loading or after a failed read). */
  onBoard?: (board: SlotBoardView | null) => void;
}

interface Loaded {
  key: string;
  board: SlotBoardView | null;
  error: string | null;
}

/** The Schedule range query a screen is showing that holds (doctor, date) with its slots, or undefined. Inactive (unobserved) ranges never count. */
function shownRange(queryClient: QueryClient, doctorId: string, date: string): { query: Query; range: ScheduleRange } | undefined {
  for (const query of queryClient.getQueryCache().findAll({ predicate: (q) => q.queryKey[1] === "schedule" && q.queryKey[4] === "slots" })) {
    const range = query.state.data as ScheduleRange | undefined;
    if (query.isActive() && range?.slots && range.from <= date && range.to >= date && range.clinicians.some((c) => c.id === doctorId)) return { query, range };
  }
  return undefined;
}

/**
 * The slot board of (doctor, date) from the range a screen is showing, or null when none shows it (or the range carries no `slot_load`). Subscribed to the
 * query cache: a re-read of that range (a live signal or the heartbeat) or the Schedule leaving the screen gives a new answer while the sheet is open.
 */
function useShownRangeBoard(doctorId: string, date: string, enabled: boolean, timeZone: string): SlotBoardView | null {
  const queryClient = useQueryClient();
  const subscribe = useCallback((onChange: () => void) => queryClient.getQueryCache().subscribe(onChange), [queryClient]);
  // A primitive snapshot (stable between renders): which range, and when its data last changed.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      if (!enabled || !doctorId) return "";
      const shown = shownRange(queryClient, doctorId, date);
      return shown ? `${shown.query.queryHash}@${shown.query.state.dataUpdatedAt}` : "";
    },
    () => "",
  );
  return useMemo(() => {
    if (!snapshot) return null;
    const range = shownRange(queryClient, doctorId, date)?.range;
    if (!range) return null;
    return slotLoadOf(range, doctorId, date, timeZone, serverNowOf(range));
  }, [snapshot, queryClient, doctorId, date, timeZone]);
}

/** The weekday of a clinic date as the day-off alert says it ("Sunday"). */
function weekdayText(date: string): string {
  const day = weekdayOfYmd(date);
  return day.charAt(0).toUpperCase() + day.slice(1);
}

export function SlotSection({
  doctors,
  plan,
  onPlanChange,
  excludeVisitId,
  preselect = false,
  days = 21,
  assist = null,
  assistPending = false,
  onBoard,
}: SlotSectionProps) {
  const timeZone = useClinicTimeZone();
  const today = useClinicToday();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [otherTime, setOtherTime] = useState(false);
  const key = `${plan.doctorId}|${plan.date}|${excludeVisitId ?? ""}|${attempt}`;
  const preselected = useRef<string | null>(null);
  const assistLabelId = useId();

  // The Schedule on screen holds this day (a booking, not a move): no call, and the picker follows its live updates. The first try only: "Try again"
  // always asks the server.
  const held = useShownRangeBoard(plan.doctorId, plan.date, !excludeVisitId && attempt === 0, timeZone);
  useEffect(() => {
    if (!plan.doctorId || held) return;
    let live = true;
    void getSlotBoard(plan.doctorId, plan.date, excludeVisitId)
      .then((result) => {
        if (!live) return;
        if (!result.ok) {
          setLoaded({ key, board: null, error: result.error.message });
          return;
        }
        setLoaded({ key, board: toBoardView(result.value, timeZone, Date.now()), error: null });
      })
      .catch(() => live && setLoaded({ key, board: null, error: "Couldn't load the slots." }));
    return () => {
      live = false;
    };
    // `key` carries doctor, date, excluded visit and the retry counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, timeZone, held]);

  const current = useMemo<Loaded | null>(
    () => (held ? { key, board: held, error: null } : loaded?.key === key ? loaded : null),
    [held, key, loaded],
  );
  const board = current?.board ?? null;
  const slots: Slot[] = useMemo(() => (board ? viewPickerSlots(board) : []), [board]);
  const free: FreeSlot[] = useMemo(() => (board ? viewFreeSlots(board) : []), [board]);
  const minutesOf = (time: string) => board?.byTime.get(time)?.minutes ?? null;

  // The sheet warns from the same board (no second read).
  useEffect(() => {
    onBoard?.(board);
  }, [board, onBoard]);

  const suggestions = useMemo(
    () => (assist && board && !board.dayOff ? suggestSlots({ slots: free, avgConsultMinutes: assist.avgConsultMinutes, preferredBand: assist.preferredBand }) : null),
    [assist, board, free],
  );

  // Preselect once per list: the first suggestion (Smart Assist), else the earliest slot nobody is booked in; never over a chosen time, never on a day off.
  useEffect(() => {
    if (!preselect || assistPending || !board || board.dayOff || plan.time !== null || preselected.current === key) return;
    const pick = suggestions?.top[0]?.time ?? free[0]?.time ?? null;
    preselected.current = key;
    if (pick) onPlanChange({ ...plan, time: pick, minutes: board.byTime.get(pick)?.minutes ?? null });
  }, [preselect, assistPending, board, free, plan, key, suggestions, onPlanChange]);

  const handPicked = plan.time !== null && board !== null && !board.byTime.has(plan.time);
  const doctorName = doctors.find((d) => d.id === plan.doctorId)?.label ?? "The doctor";

  return (
    <div className="flex flex-col gap-3" data-slot-section="">
      {doctors.length > 1 && (
        <Field label="Doctor">
          <NativeSelect
            value={plan.doctorId}
            onChange={(event) => {
              setOtherTime(false);
              onPlanChange({ ...plan, doctorId: event.target.value, time: null, minutes: null });
            }}
          >
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </NativeSelect>
        </Field>
      )}
      <div className="grid gap-1.5">
        <span className="text-label font-medium text-fg-secondary">Day</span>
        <DayStrip
          today={today}
          days={Math.max(days, 1)}
          value={plan.date}
          onValueChange={(date) => {
            setOtherTime(false);
            onPlanChange({ ...plan, date, time: null, minutes: null });
          }}
        />
      </div>
      {!current && <p className="text-body-sm text-fg-muted">Loading slots…</p>}
      {current?.error && (
        <Alert
          tone="danger"
          action={
            <Button type="button" size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          }
        >
          {current.error}
        </Alert>
      )}
      {board?.dayOff && (
        <div data-day-off="">
          <Alert tone="warning">{fill(en.scheduling.day_off, { doctor: doctorName, weekday: weekdayText(plan.date) })}</Alert>
        </div>
      )}
      {board && !board.dayOff && (
        <>
          {free.length === 0 && (
            <p className="text-body-sm text-fg-muted" data-no-free-slots="">
              {fill(en.scheduling.no_free_slot, { doctor: doctorName })}
            </p>
          )}
          {suggestions && suggestions.top.length > 0 && (
            <div className="grid gap-1.5" data-smart-assist-slots="">
              <div className="flex items-center gap-2">
                <span id={assistLabelId} className="text-label font-medium text-fg-secondary">
                  Suggested times
                </span>
                <SmartAssistLabel />
              </div>
              <ChipGroup
                type="single"
                aria-labelledby={assistLabelId}
                value={suggestions.top.some((s) => s.time === plan.time) ? (plan.time ?? "") : ""}
                onValueChange={(time) => {
                  setOtherTime(false);
                  onPlanChange({ ...plan, time, minutes: minutesOf(time) });
                }}
                items={suggestions.top.map((s) => ({
                  value: s.time,
                  label: <span className="inline-block min-w-[4.75rem] text-center tabular-nums">{formatClinicTime(s.time)}</span>,
                  "aria-label": `Suggested ${formatClinicTime(s.time)}`,
                }))}
              />
              {suggestions.nextFree && !suggestions.top.some((s) => s.time === suggestions.nextFree?.time) && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="self-start"
                  onClick={() => onPlanChange({ ...plan, time: suggestions.nextFree!.time, minutes: minutesOf(suggestions.nextFree!.time) })}
                >
                  Next free: {formatClinicTime(suggestions.nextFree.time)}
                </Button>
              )}
            </div>
          )}
          <SlotPicker
            slots={slots}
            value={handPicked ? null : plan.time}
            onValueChange={(time) => {
              setOtherTime(false);
              onPlanChange({ ...plan, time, minutes: minutesOf(time) });
            }}
          />
          {otherTime || handPicked ? (
            <Field label="Other time" hint={en.scheduling.other_time_hint}>
              <Input
                type="time"
                step={900}
                value={plan.time ?? ""}
                onChange={(event) => onPlanChange({ ...plan, time: event.target.value || null, minutes: null })}
              />
            </Field>
          ) : (
            <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => setOtherTime(true)}>
              Pick another time
            </Button>
          )}
        </>
      )}
    </div>
  );
}

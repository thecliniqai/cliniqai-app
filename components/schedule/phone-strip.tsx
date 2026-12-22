"use client";

import { useRef, type PointerEvent as ReactPointerEvent } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { MONTH_GRID_DAYS, rangeOfMonth } from "@/features/schedule/calendar";
import { weekStart } from "@/features/schedule/schema";
import { addDaysYmd } from "@/lib/datetime";
import { formatClinicDateLong } from "@/lib/datetime/format";
import { cn } from "@/lib/utils";

const LETTERS = [
  { short: "M", long: "Monday" },
  { short: "T", long: "Tuesday" },
  { short: "W", long: "Wednesday" },
  { short: "T", long: "Thursday" },
  { short: "F", long: "Friday" },
  { short: "S", long: "Saturday" },
  { short: "S", long: "Sunday" },
] as const;
const MONTHS_SHORT = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;
/** A horizontal swipe of at least this many px moves a week (or a month). */
const SWIPE_PX = 50;

export interface PhoneStripProps {
  date: string;
  today: string;
  /** Appointments per clinic date for the doctors shown (the dots); a date not in the map has none. */
  counts: ReadonlyMap<string, number>;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onPick: (date: string) => void;
  /** Previous or next week (collapsed) or month (expanded). */
  onShift: (delta: -1 | 1) => void;
}

/**
 * The phone Schedule's week strip (CLQ-34, the PO-approved phone mock): the Monday-to-Sunday week of the date, today ringed, the shown date filled, a dot
 * on each day with appointments. A sideways swipe moves a week; the handle under it (a tap, or a drag down or up) opens the whole month and closes it,
 * where a swipe moves a month. Every gesture has a button too: Previous and Next, and the handle itself.
 */
export function PhoneStrip({ date, today, counts, expanded, onExpandedChange, onPick, onShift }: PhoneStripProps) {
  const swipe = useRef<{ x: number; y: number; id: number } | null>(null);
  // The click a swipe's own pointerup produces is not a tap on a day; the next gesture (a new pointerdown) is.
  const swallowClick = useRef(false);
  const handleDrag = useRef<{ y: number; id: number; moved: boolean } | null>(null);

  const month = date.slice(0, 7);
  let days: string[];
  if (expanded) {
    const from = rangeOfMonth(date).from;
    const all = Array.from({ length: MONTH_GRID_DAYS }, (_, i) => addDaysYmd(from, i));
    // Only the weeks that hold a day of the month.
    days = [];
    for (let row = 0; row < all.length; row += 7) {
      const week = all.slice(row, row + 7);
      if (week.some((d) => d.slice(0, 7) === month)) days.push(...week);
    }
  } else {
    const monday = weekStart(date);
    days = Array.from({ length: 7 }, (_, i) => addDaysYmd(monday, i));
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    swallowClick.current = false;
    swipe.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const s = swipe.current;
    swipe.current = null;
    if (!s || s.id !== event.pointerId) return;
    const dx = event.clientX - s.x;
    const dy = event.clientY - s.y;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(dy)) return;
    swallowClick.current = true;
    onShift(dx < 0 ? 1 : -1);
  };

  const unit = expanded ? "month" : "week";
  return (
    <div className="flex flex-col" data-phone-strip={expanded ? "month" : "week"}>
      <div aria-hidden="true" className="grid grid-cols-7 text-center text-caption font-semibold text-fg-muted">
        {LETTERS.map((l) => (
          <abbr key={l.long} title={l.long} className="no-underline">
            {l.short}
          </abbr>
        ))}
      </div>
      <div
        role="group"
        aria-label={expanded ? "Month" : "Week"}
        className="grid touch-pan-y grid-cols-7 select-none"
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (swipe.current = null)}
      >
        {days.map((day) => {
          const n = counts.get(day) ?? 0;
          const isToday = day === today;
          const picked = day === date;
          const outside = expanded && day.slice(0, 7) !== month;
          const label = `${formatClinicDateLong(day)}${isToday ? ", today" : ""}, ${n === 0 ? "no appointments" : n === 1 ? "1 appointment" : `${n} appointments`}`;
          return (
            <button
              key={day}
              type="button"
              aria-label={label}
              aria-pressed={picked}
              aria-current={isToday ? "date" : undefined}
              data-strip-day={day}
              data-booked={n}
              onClick={(event) => {
                if (swallowClick.current) {
                  swallowClick.current = false;
                  event.preventDefault();
                  return;
                }
                onPick(day);
              }}
              className="relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-md focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
            >
              {expanded && day.endsWith("-01") && (
                <span aria-hidden="true" className="absolute top-0 text-[0.625rem] leading-3 font-semibold text-accent-fg">
                  {MONTHS_SHORT[Number(day.slice(5, 7)) - 1]}
                </span>
              )}
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-9 items-center justify-center rounded-pill text-body-md tabular-nums",
                  picked ? "bg-accent font-semibold text-fg-on-accent" : isToday ? "font-semibold text-accent-fg ring-2 ring-accent" : "text-fg",
                  outside && !picked && "text-fg-muted",
                )}
              >
                {Number(day.slice(8))}
              </span>
              <span aria-hidden="true" className={cn("size-1.5 rounded-pill", n > 0 ? "bg-fg-secondary" : "bg-transparent")} />
            </button>
          );
        })}
      </div>
      <div className="relative z-10 flex h-7 items-center justify-between">
        <button
          type="button"
          aria-label={`Previous ${unit}`}
          onClick={() => onShift(-1)}
          className="-my-2 flex size-11 items-center justify-center rounded-md text-fg-icon focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronLeft aria-hidden="true" className="size-5" />
        </button>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? "Show the week only" : "Show the whole month"}
          data-strip-handle=""
          className="-my-2 flex h-11 w-24 touch-none items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring"
          onPointerDown={(event) => {
            handleDrag.current = { y: event.clientY, id: event.pointerId, moved: false };
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // Capture is best effort.
            }
          }}
          onPointerUp={(event) => {
            const h = handleDrag.current;
            if (!h || h.id !== event.pointerId) return;
            const dy = event.clientY - h.y;
            // A drag down opens the month, up closes it; a tap is the click below.
            if (Math.abs(dy) >= 24) {
              h.moved = true;
              onExpandedChange(dy > 0);
            }
          }}
          onClick={() => {
            const h = handleDrag.current;
            handleDrag.current = null;
            if (h?.moved) return;
            onExpandedChange(!expanded);
          }}
        >
          <span aria-hidden="true" className="h-1 w-10 rounded-pill bg-border-strong" />
        </button>
        <button
          type="button"
          aria-label={`Next ${unit}`}
          onClick={() => onShift(1)}
          className="-my-2 flex size-11 items-center justify-center rounded-md text-fg-icon focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronRight aria-hidden="true" className="size-5" />
        </button>
      </div>
    </div>
  );
}

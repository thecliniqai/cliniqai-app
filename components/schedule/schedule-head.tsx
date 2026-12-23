"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Ban, BellOff, Check, ChevronLeft, ChevronRight, ListOrdered, Plus } from "lucide-react";
import { Button, buttonClassName } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip-group";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LiveBadge } from "@/components/shell/live-badge";
import type { ScheduleData, ScheduleView } from "@/features/schedule/schema";
import { shiftMonth } from "@/features/schedule/calendar";
import { doctorsParam, type GridLayout } from "@/features/schedule/time-grid";
import { addDaysYmd } from "@/lib/datetime";
import { formatClinicDateWithWeekday, formatMonthYear } from "@/lib/datetime/format";
import { visitStatus } from "@/lib/visit-status";
import { cn } from "@/lib/utils";
import { Kbd } from "@/components/ui/kbd";
import { LegendInfo } from "./legend-info";
import { calendarHref, inPlace, useScheduleNavigate } from "./navigate";

/**
 * The head of the Schedule (CLQ-34, the PO-approved mock; was V2-08 08-04b): Today, previous and next (a day, a week, three days on a phone, or a
 * month) and the date or range, "Today" when it is today; the view (Day, Week or "3 days" on a phone, Month) and, with more than one doctor, the layout
 * (Side by side, Combined: D4); the doctor chips (several at once from 768 px, one on a phone); Go to date, Waitlist, Block time, Missed reminders and
 * Book; and the status colours, ending in an "i" that says which appointments can be dragged. Every change moves the address in place (`history.pushState`, no page render) and stays a real link. The view and
 * layout the user picks are remembered (`onViewChange`, `onLayoutChange`).
 */
export interface ScheduleHeadProps {
  data: ScheduleData;
  view: ScheduleView;
  wide: boolean;
  /** The dates the grid shows (one day, a week, three days). */
  dates: string[];
  layout: GridLayout;
  onLayoutChange: (layout: GridLayout) => void;
  onViewChange: (view: "day" | "week" | "month") => void;
  /** The doctors shown, and the doctor a doctor opens on (CLQ-19). */
  selected: string[];
  defaultDoctor?: string;
  hueOf: (doctorId: string) => string;
  onOpenWaitlist: () => void;
  onOpenBlock: () => void;
}

const LEGEND: { status: string; label: string }[] = [
  { status: "booked", label: "Booked" },
  { status: "confirmed", label: "Confirmed" },
  { status: "waiting", label: "Arrived · waiting" },
  { status: "in_consultation", label: "With doctor" },
  { status: "completed", label: "Completed" },
  { status: "no_show", label: "No-show" },
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const dayMonth = (ymd: string) => `${Number(ymd.slice(8))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;

/** "21 – 27 Dec 2026", "29 Dec – 4 Jan 2027", "30 Dec 2026 – 1 Jan 2027". */
export function rangeTitle(dates: readonly string[]): string {
  const first = dates[0]!;
  const last = dates[dates.length - 1]!;
  const lastText = `${dayMonth(last)} ${last.slice(0, 4)}`;
  if (first.slice(0, 7) === last.slice(0, 7)) return `${Number(first.slice(8))} – ${lastText}`;
  if (first.slice(0, 4) === last.slice(0, 4)) return `${dayMonth(first)} – ${lastText}`;
  return `${dayMonth(first)} ${first.slice(0, 4)} – ${lastText}`;
}

export function ScheduleHead(props: ScheduleHeadProps) {
  const { data, view, wide, dates, layout, onLayoutChange, onViewChange, selected, defaultDoctor, hueOf, onOpenWaitlist, onOpenBlock } = props;
  const navigate = useScheduleNavigate();
  const pathname = usePathname();
  const params = useSearchParams();
  const month = view === "month";
  const multi = view === "week";
  const step = multi ? (wide ? 7 : 3) : 1;
  const prevDate = month ? shiftMonth(data.date, -1) : addDaysYmd(data.date, -step);
  const nextDate = month ? shiftMonth(data.date, 1) : addDaysYmd(data.date, step);
  const unit = month ? "month" : multi ? (wide ? "week" : "3 days") : "day";
  const href = (over: Parameters<typeof calendarHref>[1]) => calendarHref(params, over, data.today);
  const go = (over: Parameters<typeof calendarHref>[1]) => inPlace(navigate, href(over));
  const known = data.doctors.map((d) => d.id);
  const bookParams = new URLSearchParams(params.toString());
  bookParams.set("book", "1");
  // One doctor shown is the booking's doctor; otherwise the sheet asks.
  if (selected.length === 1) bookParams.set("doctor", selected[0]!);
  const title = month ? formatMonthYear(data.date) : multi ? rangeTitle(dates) : formatClinicDateWithWeekday(data.date);
  const isToday = !month && !multi && data.date === data.today;
  const viewOptions = [
    { value: "day", label: "Day" },
    { value: "week", label: wide ? "Week" : "3 days" },
    { value: "month", label: "Month" },
  ] as const;
  const viewValue = view === "agenda" ? "day" : view;
  const chipItems = data.doctors.map((d) => ({
    value: d.id,
    label: d.name,
    icon: <span aria-hidden="true" className="inline-block size-2.5 rounded-pill" style={{ background: hueOf(d.id) }} />,
  }));

  return (
    <header className="flex flex-col gap-2.5" data-schedule-head="">
      <h1 className="sr-only">Schedule</h1>
      <div className="flex flex-wrap items-center gap-2">
        <Link href={href({ date: data.today })} prefetch={false} onClick={go({ date: data.today })} className={buttonClassName({ variant: "secondary" })}>
          Today
        </Link>
        <Link href={href({ date: prevDate })} prefetch={false} onClick={go({ date: prevDate })} className={buttonClassName({ variant: "secondary" })} aria-label={`Previous ${unit}`}>
          <ChevronLeft aria-hidden="true" className="size-4" />
        </Link>
        <Link href={href({ date: nextDate })} prefetch={false} onClick={go({ date: nextDate })} className={buttonClassName({ variant: "secondary" })} aria-label={`Next ${unit}`}>
          <ChevronRight aria-hidden="true" className="size-4" />
        </Link>
        <p className="font-display text-title-1 text-fg" data-schedule-date="">
          {title}
        </p>
        {isToday && <span className="inline-flex h-pill items-center rounded-pill bg-accent-subtle px-2 text-caption font-semibold text-accent-fg">Today</span>}
        <LiveBadge />
        <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto">
          <SegmentedControl
            aria-label="View"
            value={viewValue}
            onValueChange={(next) => onViewChange(next as "day" | "week" | "month")}
            options={viewOptions}
            block={!wide}
            className={cn(!wide && "flex-1")}
          />
          {wide && data.doctors.length > 1 && !month && (
            <SegmentedControl
              aria-label="Doctors layout"
              value={layout}
              onValueChange={(next) => onLayoutChange(next as GridLayout)}
              options={[
                { value: "side", label: "Side by side" },
                { value: "combined", label: "Combined" },
              ]}
            />
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {data.doctors.length > 1 && (
          <div className="flex min-w-0 items-center gap-2 max-md:w-full">
            <span className="text-label font-semibold text-fg-secondary max-md:sr-only" id="schedule-doctors-label">
              Doctors
            </span>
            {wide ? (
              <ChipGroup
                type="multiple"
                aria-labelledby="schedule-doctors-label"
                value={selected}
                onValueChange={(next) => {
                  // At least one doctor stays shown.
                  if (next.length === 0) return;
                  const ordered = known.filter((id) => next.includes(id));
                  navigate(href({ doctors: doctorsParam(ordered, known, defaultDoctor) }));
                }}
                items={chipItems}
              />
            ) : (
              <ChipGroup
                type="single"
                aria-labelledby="schedule-doctors-label"
                className="no-scrollbar min-w-0 flex-nowrap overflow-x-auto"
                value={selected[0] ?? ""}
                onValueChange={(next) => {
                  if (next) navigate(href({ doctors: doctorsParam([next], known, defaultDoctor) }));
                }}
                items={chipItems}
              />
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto">
          <div className="w-36">
            <Input type="date" aria-label="Go to date" value={data.date} onChange={(event) => event.target.value && navigate(href({ date: event.target.value }))} />
          </div>
          <Button type="button" variant="secondary" startIcon={<ListOrdered aria-hidden="true" />} onClick={onOpenWaitlist}>
            Waitlist ({data.waitlist.length})
          </Button>
          {data.block.allowed && (
            <Button type="button" variant="secondary" startIcon={<Ban aria-hidden="true" />} onClick={onOpenBlock}>
              Block time
            </Button>
          )}
          {/* CLQ-16: coming appointments whose automated reminder was not sent, so the desk can call. */}
          <Link href="/schedule/missed-reminders" className={buttonClassName({ variant: "secondary" })} data-schedule-action="missed-reminders">
            <BellOff aria-hidden="true" className="size-4" />
            Missed reminders
          </Link>
          {data.canEdit && (
            <Link href={`${pathname}?${bookParams.toString()}`} className={buttonClassName({ variant: "primary" })} data-schedule-action="book" aria-label="Book appointment">
              <Plus aria-hidden="true" className="size-4" />
              Book
            </Link>
          )}
        </div>
      </div>
      {!month && (
        <details className="group" open={wide || undefined} data-schedule-legend="">
          <summary className="cursor-pointer text-label font-semibold text-fg-secondary md:sr-only">Status colours</summary>
          <ul aria-label="Status colours" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 md:mt-0">
            {LEGEND.map((item) => {
              const entry = visitStatus(item.status);
              return (
                <li key={item.status} className="inline-flex items-center gap-1.5 text-caption text-fg-secondary">
                  <span
                    aria-hidden="true"
                    className="inline-flex size-3 items-center justify-center rounded-[3px] border-l-[3px]"
                    style={{ background: `var(--color-status-${entry.tone}-bg)`, borderLeftColor: `var(--color-status-${entry.tone}-border)` }}
                  >
                    {item.status === "confirmed" && <Check className="size-2.5 text-status-booked-fg" strokeWidth={3} />}
                  </span>
                  {item.label}
                </li>
              );
            })}
            {data.canEdit && (
              <li className="inline-flex items-center">
                <LegendInfo
                  label="About moving appointments"
                  text="Booked and confirmed appointments can be dragged; the others are locked."
                  extra={
                    wide && (view === "day" || view === "week") ? (
                      <>
                        Keyboard: focus an appointment, press <Kbd decorative={false}>M</Kbd> to move, <Kbd decorative={false}>↑</Kbd> <Kbd decorative={false}>↓</Kbd> 15 min (<Kbd decorative={false}>Shift</Kbd> the length), <Kbd decorative={false}>←</Kbd> <Kbd decorative={false}>→</Kbd>{" "}
                        {layout === "combined" ? "day" : "doctor or day"}, <Kbd decorative={false}>Enter</Kbd> to confirm, <Kbd decorative={false}>Esc</Kbd> to cancel.
                      </>
                    ) : undefined
                  }
                />
              </li>
            )}
          </ul>
        </details>
      )}
    </header>
  );
}

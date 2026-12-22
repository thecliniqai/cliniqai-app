"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import type { RoleSet } from "@/lib/permissions";
import { addDaysYmd, isYmd } from "@/lib/datetime";
import type { Versions } from "@/lib/live/domains";
import type { ScheduleView as View } from "@/features/schedule/schema";
import { isScheduleView, weekStart } from "@/features/schedule/schema";
import { buildScheduleData, clinicianNames, rangeOfDate, rangesFor, serverNowOf, shiftsOfDay, type ScheduleRange } from "@/features/schedule/range";
import { selectedDoctors, type DayInput, type GridLayout } from "@/features/schedule/time-grid";
import { ScheduleSkeleton } from "@/components/shell/skeletons/schedule-skeleton";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Agenda } from "./agenda";
import { BlockTimeDialog } from "./block-time-dialog";
import { CalendarGrid } from "./calendar-grid";
import { ScheduleHead } from "./schedule-head";
import { MonthView } from "./month-view";
import { PhoneSchedule } from "./phone-schedule";
import { calendarHref, useScheduleNavigate } from "./navigate";
import { scheduleRangeOptions, useScheduleRange } from "./use-schedule-range";
import { useSchedulePref } from "./use-schedule-pref";
import { WaitlistSheet } from "./waitlist-sheet";

/**
 * The Schedule screen (CLQ-34, a Teams-style calendar; `/schedule?date&view=day|week|month&doctors`): the head, then the calendar (`CalendarGrid`):
 * the Day view (a column per doctor side by side, or one combined column), the Week (per-doctor lanes inside each day, or combined) and the Month.
 * Below 768 px the phone Schedule (`PhoneSchedule`, the PO-approved phone mock) replaces the head and the calendar: a List of the chosen doctors'
 * appointments or the Timeline of one doctor. With no `view` in the address the user's remembered view decides
 * (D4, `useSchedulePref`), else the Day; the layout is remembered the same way (Side by side by default). `?view=agenda` (older links) still shows the
 * agenda.
 * V2-09e 09E-12 (R-10): the screen reads the week that holds the date from the range query (hydrated by the page) and builds every view on the device
 * (`buildScheduleData`); a change of day, week, view or doctors moves the address with `history.pushState` (no page render). Three days that run into the
 * next week read that week too (it is usually prefetched already). A week the device does not hold and could not read shows why and a way forward
 * (I-2). The booking, reschedule, cancel and no-show UIs are the shared front-desk parts; this screen owns the waitlist sheet and the block-time dialog.
 */
const WIDE = "(min-width: 768px)";

function useWide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(WIDE);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WIDE).matches,
    () => false,
  );
}

/** Doctor identity colours (tokens; never a status colour's meaning): the column header's top edge and the chip's dot. */
const DOCTOR_HUES = [
  "var(--color-accent)",
  "var(--color-accent-2)",
  "var(--color-teal-550)",
  "var(--color-primary-800)",
  "var(--color-brass-700)",
  "var(--color-mineral-450)",
] as const;

export interface ScheduleViewProps {
  tenantId: string;
  /** CLQ-19: every role the viewer holds (display gates only; the server and the database decide). */
  roles: RoleSet;
  userId: string;
  /** The date the page read (the address's, or the clinic's today): the date shown while the address names none. */
  initialDate: string;
  /** The doctor shown when the address names none (a doctor sees their own day). */
  defaultDoctor?: string;
  /** The clinic versions of the page's read (exact: same statement). */
  versions?: Versions;
  /** CLQ-34: the coming appointments whose reminder was not sent (the phone menu's count); absent when it could not be read. */
  missedReminders?: number;
}

export function ScheduleView({ tenantId, roles, userId, initialDate, defaultDoctor, versions, missedReminders }: ScheduleViewProps) {
  const params = useSearchParams();
  const wide = useWide();
  const navigate = useScheduleNavigate();
  const [pref, savePref] = useSchedulePref(userId);
  const asked = params.get("view");
  const view: View = isScheduleView(asked) ? asked : (pref?.view ?? "day");
  const layout: GridLayout = wide ? (pref?.layout ?? "side") : "side";
  const askedDate = params.get("date");
  const date = isYmd(askedDate) ? askedDate : initialDate;
  // The phone shows the week of the date (its List and Timeline); the month only opens in its strip.
  const phone = !wide;
  const month = !phone && view === "month";
  const { range, ahead } = useMemo(() => rangesFor(date, month), [date, month]);
  const { data: raw, isError, fetchStatus, refetch } = useScheduleRange(tenantId, range, ahead, versions);
  const [waitlistOpen, setWaitlistOpen] = useState(false);
  const [blockOpen, setBlockOpen] = useState(false);

  // The dates the calendar shows: the day, the Monday-to-Sunday week, or (a phone) three days from the date.
  const dates = useMemo(() => {
    if (phone || view !== "week") return [date];
    if (!wide) return [date, addDaysYmd(date, 1), addDaysYmd(date, 2)];
    const monday = weekStart(date);
    return Array.from({ length: 7 }, (_, i) => addDaysYmd(monday, i));
  }, [phone, view, wide, date]);
  // Three days that run past Sunday read the next week as well (prefetched with the week, so usually no call).
  const nextWeek = !month && dates[dates.length - 1]! > range.to ? { ...rangeOfDate(dates[dates.length - 1]!), withSlots: true } : null;
  const next = useQuery({ ...scheduleRangeOptions(tenantId, nextWeek ?? range, false, true), enabled: nextWeek !== null });

  // The red line and which slots have passed move with the clock (the device clock corrected to the server's, display only).
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `tick` re-reads the clock.
  const now = useMemo(() => (raw ? serverNowOf(raw) : new Date()), [raw, tick]);

  const doctors = useMemo(() => (raw ? clinicianNames(raw) : []), [raw]);
  const known = useMemo(() => doctors.map((d) => d.id), [doctors]);
  const doctorsAsked = params.get("doctors");
  const doctorAsked = params.get("doctor");
  const selectedAll = useMemo(
    () => selectedDoctors({ doctors: doctorsAsked, doctor: doctorAsked }, known, defaultDoctor),
    [doctorsAsked, doctorAsked, known, defaultDoctor],
  );
  // A phone shows one doctor at a time.
  const selected = useMemo(() => (wide ? selectedAll : selectedAll.slice(0, 1)), [wide, selectedAll]);
  const headDoctor = selected.length === 1 ? selected[0]! : "all";

  const data = useMemo(
    () => (raw ? buildScheduleData(raw, { date, doctor: headDoctor, week: false, month, roles, userId, now }) : null),
    [raw, date, headDoctor, month, roles, userId, now],
  );

  const days = useMemo<DayInput[]>(() => {
    if (!raw || month || (!phone && view === "agenda")) return [];
    const out: DayInput[] = [];
    for (const day of dates) {
      const source: ScheduleRange | undefined = day >= range.from && day <= range.to ? raw : next.data;
      if (!source) continue;
      const built = buildScheduleData(source, { date: day, doctor: "all", week: false, roles, userId, now });
      out.push({
        date: day,
        appointments: built.appointments,
        blocks: built.blocks,
        free: built.free,
        shifts: new Map(source.clinicians.map((c) => [c.id, shiftsOfDay(c.schedule, day)])),
      });
    }
    return out;
  }, [raw, next.data, month, phone, view, dates, range.from, range.to, roles, userId, now]);

  const hueOf = useCallback((doctorId: string) => DOCTOR_HUES[Math.max(0, known.indexOf(doctorId)) % DOCTOR_HUES.length]!, [known]);
  const today = data?.today ?? initialDate;
  // A booking from the grid keeps the doctors on screen (the sheet's `doctor` is only its prefill).
  const doctorsKept = selectedAll.length === known.length ? "all" : selectedAll.join(",");
  const bookHref = useCallback(
    (doctorId: string | null, day: string, time: string) => {
      const q = new URLSearchParams(params.toString());
      q.set("book", "1");
      q.set("date", day);
      q.set("time", time);
      if (doctorId) q.set("doctor", doctorId);
      else q.delete("doctor");
      if (doctorsKept) q.set("doctors", doctorsKept);
      q.delete("reschedule");
      return `/schedule?${q.toString()}`;
    },
    [params, doctorsKept],
  );
  const dayHref = useCallback((day: string) => calendarHref(params, { date: day, view: "day" }, today), [params, today]);

  if (!data) {
    if (fetchStatus === "paused") return <ScheduleUnavailable offline onRetry={() => void refetch()} />;
    if (isError && fetchStatus === "idle") return <ScheduleUnavailable onRetry={() => void refetch()} />;
    return <ScheduleSkeleton />;
  }
  const sheets = (
    <>
      <WaitlistSheet open={waitlistOpen} onOpenChange={setWaitlistOpen} data={data} />
      <BlockTimeDialog
        open={blockOpen}
        onOpenChange={setBlockOpen}
        doctors={data.doctors.map((d) => ({ id: d.id, name: d.name }))}
        doctorId={data.block.doctorId ?? undefined}
        initialDate={data.date}
      />
    </>
  );
  if (phone && raw) {
    return (
      <div data-schedule="" data-schedule-view="phone" data-schedule-range={`${range.from}..${range.to}`}>
        <PhoneSchedule
          tenantId={tenantId}
          userId={userId}
          roles={roles}
          defaultDoctor={defaultDoctor}
          data={data}
          raw={raw}
          date={date}
          now={now}
          doctors={doctors}
          hueOf={hueOf}
          timelineDays={days}
          bookHref={bookHref}
          dayHref={dayHref}
          missedReminders={missedReminders}
          onOpenWaitlist={() => setWaitlistOpen(true)}
          onOpenBlock={() => setBlockOpen(true)}
        />
        {sheets}
      </div>
    );
  }
  const shown = doctors.filter((d) => selected.includes(d.id));
  const gridView = view === "day" || view === "week";
  return (
    <div data-schedule="" data-schedule-view={view} data-schedule-layout={layout} data-schedule-range={`${range.from}..${range.to}`} className="flex flex-col gap-3">
      <ScheduleHead
        data={data}
        view={view}
        wide={wide}
        dates={dates}
        layout={layout}
        onLayoutChange={(next) => savePref({ view: view === "agenda" ? "day" : view, layout: next })}
        onViewChange={(next) => {
          savePref({ view: next, layout: pref?.layout ?? "side" });
          navigate(calendarHref(params, { view: next }, data.today));
        }}
        selected={selected}
        defaultDoctor={defaultDoctor}
        hueOf={hueOf}
        onOpenWaitlist={() => setWaitlistOpen(true)}
        onOpenBlock={() => setBlockOpen(true)}
      />
      {gridView &&
        (shown.length === 0 ? (
          <p className="text-body-sm text-fg-muted">No doctor to show. Add a doctor in Staff &amp; Team.</p>
        ) : (
          <div data-week-view={view === "week" ? "" : undefined} data-day-grid={view === "day" ? "" : undefined}>
            <CalendarGrid
              mode={view === "day" ? "day" : "multi"}
              layout={layout}
              days={days}
              doctors={shown}
              hueOf={hueOf}
              now={now}
              timeZone={data.timeZone}
              today={data.today}
              canEdit={data.canEdit}
              compact={!wide}
              bookHref={bookHref}
              dayHref={dayHref}
            />
          </div>
        ))}
      {view === "agenda" && <Agenda data={data} />}
      {month && <MonthView data={data} />}
      {sheets}
    </div>
  );
}

/** The Schedule's state when its week could not be read (I-2): a failed read offers a re-read; offline says the week loads once the device reconnects. */
function ScheduleUnavailable({ offline = false, onRetry }: { offline?: boolean; onRetry: () => void }) {
  return (
    <div data-schedule-unavailable={offline ? "offline" : "failed"} role="status">
      <EmptyState
        headingLevel={2}
        title={offline ? "You're offline" : "The schedule could not be loaded"}
        description={offline ? "This week will load when you reconnect." : "Try again, or come back to it in a moment."}
        action={
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    </div>
  );
}

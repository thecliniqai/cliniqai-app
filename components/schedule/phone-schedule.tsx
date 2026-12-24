"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQueries } from "@tanstack/react-query";
import { Ban, BellOff, CalendarDays, ChevronDown, Clock, ListOrdered, List, MoreHorizontal, Move, Plus, Rows3, Search, ShieldCheck } from "lucide-react";
import { BrandMark } from "@/components/brand/brand-mark";
import { StatusChip } from "@/components/clinical/status-chip";
import { OPEN_PALETTE_EVENT } from "@/components/shell/app-shell";
import { LiveBadge } from "@/components/shell/live-badge";
import { useMissedCount } from "./use-missed-count";
import { clearTotpPromptFlag, useTotpPromptFlagged } from "@/components/shell/totp-prompt";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Drawer, DrawerBody, DrawerContent, DrawerFooter, DrawerHeader } from "@/components/ui/drawer";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { RadioGroup } from "@/components/ui/radio-group";
import { notify } from "@/components/ui/toast";
import type { RoleSet } from "@/lib/permissions";
import { addDaysYmd, isYmd, weekdayOfYmd, ymdOf } from "@/lib/datetime";
import { formatClinicDate, formatClinicDateLong, formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";
import { useSessionBootstrap } from "@/lib/session/use-bootstrap";
import { clinicLabel } from "@/features/session/view";
import { rangeOfMonth, shiftMonth } from "@/features/schedule/calendar";
import { doctorsOfPref, marksOf, timelineOfPref, userMark, type PhoneMode } from "@/features/schedule/prefs";
import { buildScheduleData, shiftsOfDay, type ScheduleRange } from "@/features/schedule/range";
import type { ScheduleAppointment, ScheduleData } from "@/features/schedule/schema";
import { weekStart } from "@/features/schedule/schema";
import { canDrag, initialsOf, type DayInput } from "@/features/schedule/time-grid";
import { cn } from "@/lib/utils";
import { AppointmentPeek } from "./appointment-peek";
import { CalendarGrid } from "./calendar-grid";
import { calendarHref, useScheduleNavigate } from "./navigate";
import { PhoneStrip } from "./phone-strip";
import { usePhonePref } from "./use-phone-pref";
import { scheduleRangeOptions } from "./use-schedule-range";

/** The List shows this many days from the shown date; "Next two weeks" pages on. */
const LIST_DAYS = 14;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const weekdayText = (ymd: string) => {
  const name = weekdayOfYmd(ymd);
  return name.charAt(0).toUpperCase() + name.slice(1);
};
/** The data of the List's later weeks (a stable function: the combined array is kept while the data is). */
const dataOf = <T,>(results: { data?: T }[]) => results.map((r) => r.data);
/** The statuses "Next in N min" points at: the ones still to be seen. */
const UPCOMING = new Set(["booked", "confirmed", "waiting"]);

export interface PhoneScheduleProps {
  tenantId: string;
  userId: string;
  roles: RoleSet;
  /** The doctor a doctor's Timeline opens on (CLQ-19). */
  defaultDoctor?: string;
  /** The shown date's screen data (waitlist, block rights, today, zone, who may edit). */
  data: ScheduleData;
  /** The Monday-to-Sunday week that holds the date (the page's hydrated range). */
  raw: ScheduleRange;
  date: string;
  now: Date;
  doctors: { id: string; name: string; specialty: string | null }[];
  hueOf: (doctorId: string) => string;
  /** The date as the time grid's input (every doctor). */
  timelineDays: DayInput[];
  bookHref: (doctorId: string | null, date: string, time: string) => string;
  dayHref: (date: string) => string;
  onOpenWaitlist: () => void;
  onOpenBlock: () => void;
}

/** Minutes from the clinic's midnight of an instant. */
function clinicMinute(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}
const minuteOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const lengthText = (minutes: number) => (minutes < 60 ? `${minutes} min` : minutes % 60 === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`);
const doctorShort = (name: string) => {
  const words = name.replace(/^(dr\.?|doctor)\s+/i, "").split(/\s+/).filter(Boolean);
  return words.length > 1 ? `Dr ${words[words.length - 1]}` : name;
};

/**
 * True once the device is known to be a phone. The server (and the hydrating render) cannot know the width, so the Schedule's first render is the phone
 * screen everywhere; on a wider screen it gives way to the calendar right after. Until this is true the phone screen reads nothing extra and moves no
 * scroll, so a desktop's first render costs no read.
 */
function usePhoneConfirmed(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia("(min-width: 768px)");
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => !window.matchMedia("(min-width: 768px)").matches,
    () => false,
  );
}

interface ListDay {
  date: string;
  appointments: ScheduleAppointment[];
  /** null while the day's week is being read. */
  state: "open" | "closed" | "loading";
}

/**
 * The Schedule on a phone (CLQ-34, the PO-approved phone mock; below 768 px only, tablet and desktop keep `ScheduleHead` and the calendar). The head:
 * the month and the clinic, List or Timeline, Search (the shell's command palette) and ⋯ (Go to date, Waitlist, Block time, Missed reminders, and
 * the two-step sign-in set-up when it is due). Under it the doctor pill (a sheet: several doctors in the List, one in the Timeline; remembered per
 * user, `usePhonePref`) and the week strip (swipe a week; the handle opens the month). The List (the default) shows two weeks of the chosen doctors'
 * appointments by day, with now and "Next in N min" on today; a tap opens the peek sheet (the existing actions), whose Reschedule opens the Timeline
 * with the appointment picked up. The Timeline is the calendar grid for one doctor with the long-press drag, the confirm, the rules and Undo. Book
 * floats above the tab bar; Today shows when another day is shown. Every rule, command and permission is the calendar's own.
 */
export function PhoneSchedule(props: PhoneScheduleProps) {
  const { tenantId, userId, roles, defaultDoctor, data, raw, date, now, doctors, hueOf, timelineDays, bookHref, dayHref, onOpenWaitlist, onOpenBlock } = props;
  const params = useSearchParams();
  const navigate = useScheduleNavigate();
  const [pref, savePref] = usePhonePref(userId);
  const bootstrap = useSessionBootstrap();
  const totpDue = useTotpPromptFlagged();
  const confirmed = usePhoneConfirmed();
  const today = data.today;
  const timeZone = data.timeZone;
  const known = useMemo(() => doctors.map((d) => d.id), [doctors]);
  const href = useCallback((over: Parameters<typeof calendarHref>[1]) => calendarHref(params, over, today), [params, today]);

  // The view: an address naming the Day or the Week is the Timeline (older links and the desktop's), the Month opens the List with the month; else
  // the user's remembered choice, else the List.
  const askedView = params.get("view");
  const mode: PhoneMode = askedView === "day" || askedView === "week" ? "timeline" : askedView === "month" ? "list" : (pref?.mode ?? "list");
  const askedDoctors = params.get("doctors") ?? params.get("doctor");
  const addressDoctors = useMemo(() => {
    if (!askedDoctors) return null;
    if (askedDoctors === "all") return known;
    const asked = new Set(askedDoctors.split(","));
    const ids = known.filter((id) => asked.has(id));
    return ids.length > 0 ? ids : null;
  }, [askedDoctors, known]);
  const listDoctors = useMemo(() => addressDoctors ?? doctorsOfPref(pref, known) ?? known, [addressDoctors, pref, known]);
  const timelineDoctor =
    addressDoctors?.[0] ?? timelineOfPref(pref, known) ?? (defaultDoctor && known.includes(defaultDoctor) ? defaultDoctor : (listDoctors[0] ?? known[0] ?? null));
  const shownDoctors = useMemo(() => (mode === "list" ? listDoctors : timelineDoctor ? [timelineDoctor] : []), [mode, listDoctors, timelineDoctor]);

  const [expanded, setExpanded] = useState(askedView === "month");
  // The peek remembers the address it opened on: a sheet opened from it (Move appointment, Book) moves the address, and the peek gives way.
  const [peek, setPeekState] = useState<{ visitId: string; date: string; query: string } | null>(null);
  const query = params.toString();
  const setPeek = (next: { visitId: string; date: string } | null) => setPeekState(next ? { ...next, query } : null);
  // Once the address moves the peek is done, not paused: closing the sheet it opened (the address back as it was) does not bring it back.
  if (peek && peek.query !== query) setPeekState(null);
  const [moveVisit, setMoveVisit] = useState<string | null>(null);
  const [doctorSheet, setDoctorSheet] = useState(false);
  const [goToOpen, setGoToOpen] = useState(false);

  const save = (over: Partial<{ mode: PhoneMode; list: string[]; timeline: string | null }>) =>
    savePref({
      mode: over.mode ?? mode,
      doctors: marksOf(over.list ?? listDoctors, known),
      timeline: over.timeline !== undefined ? (over.timeline ? userMark(over.timeline) : null) : timelineDoctor ? userMark(timelineDoctor) : null,
    });

  // The List's days: the weeks after the shown one are read as well (the next week is prefetched with the range already).
  const listEnd = addDaysYmd(date, LIST_DAYS - 1);
  const laterWeeks = useMemo(() => {
    const out: { from: string; to: string }[] = [];
    for (let from = addDaysYmd(weekStart(date), 7); from <= listEnd; from = addDaysYmd(from, 7)) out.push({ from, to: addDaysYmd(from, 6) });
    return out;
  }, [date, listEnd]);
  // No observer at all until the device is known to be a phone, not a disabled one: a desktop's hydrating render mounts this screen for a moment, and
  // when the last observer of a range leaves while the screen's read-ahead is fetching it (the same keys), TanStack Query aborts that read.
  const laterData = useQueries({
    queries: confirmed && mode === "list" ? laterWeeks.map((week) => scheduleRangeOptions(tenantId, week, false, true)) : [],
    combine: dataOf<ScheduleRange>,
  });
  const monthData = useQueries({
    queries: (confirmed && expanded ? [rangeOfMonth(date)] : []).map((range) => scheduleRangeOptions(tenantId, range, false, false)),
    combine: dataOf<ScheduleRange>,
  })[0];

  const listDays = useMemo<ListDay[]>(() => {
    if (mode !== "list") return [];
    const chosen = new Set(listDoctors);
    return Array.from({ length: LIST_DAYS }, (_, i) => {
      const day = addDaysYmd(date, i);
      const source = day >= raw.from && day <= raw.to ? raw : laterData[laterWeeks.findIndex((w) => day >= w.from && day <= w.to)];
      if (!source) return { date: day, appointments: [], state: "loading" as const };
      const built = buildScheduleData(source, { date: day, doctor: "all", week: false, roles, userId, now });
      const appointments = built.appointments
        .filter((a) => chosen.has(a.doctorId))
        .sort((x, y) => x.time.localeCompare(y.time) || known.indexOf(x.doctorId) - known.indexOf(y.doctorId));
      const hours = source.clinicians.some((c) => chosen.has(c.id) && shiftsOfDay(c.schedule, day).length > 0);
      return { date: day, appointments, state: !hours && appointments.length === 0 ? ("closed" as const) : ("open" as const) };
    });
  }, [mode, listDoctors, date, raw, laterData, laterWeeks, roles, userId, now, known]);

  // The dots of the strip (and of the month): appointments per day for the doctors shown (no-shows left out, as the month view counts).
  const counts = useMemo(() => {
    const chosen = new Set(shownDoctors);
    const out = new Map<string, number>();
    const sources = [raw, ...(expanded && monthData ? [monthData] : [])];
    const seen = new Set<string>();
    for (const source of sources) {
      for (const v of source.visits) {
        if (seen.has(v.id) || v.status === "no_show" || !chosen.has(v.doctor_id)) continue;
        seen.add(v.id);
        const day = ymdOf(v.scheduled_at, timeZone);
        out.set(day, (out.get(day) ?? 0) + 1);
      }
    }
    return out;
  }, [raw, monthData, expanded, shownDoctors, timeZone]);

  // The shown date's numbers beside the doctor pill.
  const dayAppointments = useMemo(() => {
    const chosen = new Set(shownDoctors);
    return buildScheduleData(raw, { date, doctor: "all", week: false, roles, userId, now }).appointments.filter((a) => chosen.has(a.doctorId));
  }, [raw, date, roles, userId, now, shownDoctors]);
  const waiting = dayAppointments.filter((a) => a.status === "waiting").length;

  // Every appointment on screen, for the peek (it follows the live data; a cancelled one leaves the range, and the peek closes).
  const peekAppointment = useMemo(() => {
    if (!peek || peek.query !== query) return null;
    const pool = [...listDays.flatMap((d) => d.appointments), ...timelineDays.flatMap((d) => d.appointments)];
    return pool.find((a) => a.visitId === peek.visitId) ?? null;
  }, [peek, query, listDays, timelineDays]);

  const setMode = (next: PhoneMode) => {
    save({ mode: next });
    navigate(href({ view: next === "timeline" ? "day" : null }));
  };
  const pick = (day: string) => {
    setExpanded(false);
    navigate(href({ date: day }));
  };
  const shift = (delta: -1 | 1) => navigate(href({ date: expanded ? shiftMonth(date, delta) : addDaysYmd(date, 7 * delta) }));
  const reschedule = (a: ScheduleAppointment, day: string) => {
    save({ mode: "timeline", timeline: a.doctorId });
    setPeek(null);
    setMoveVisit(a.visitId);
    navigate(href({ date: day, view: "day", doctors: null }));
  };

  // The head is sticky; the List's day headings stick under it (its height changes as the month opens).
  const headRef = useRef<HTMLDivElement>(null);
  const [headHeight, setHeadHeight] = useState(0);
  useLayoutEffect(() => {
    const el = headRef.current;
    if (!el) return;
    const measure = () => setHeadHeight(el.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const monthTitle = `${MONTHS[Number(date.slice(5, 7)) - 1]}${date.slice(0, 4) !== today.slice(0, 4) ? ` ${date.slice(0, 4)}` : ""}`;
  const clinic = clinicLabel(bootstrap?.clinic.name ?? null);
  const pillDoctors = doctors.filter((d) => shownDoctors.includes(d.id));
  const pillLabel =
    mode === "timeline"
      ? (pillDoctors[0]?.name ?? "No doctor")
      : pillDoctors.length === doctors.length
        ? "All doctors"
        : pillDoctors.length === 1
          ? pillDoctors[0]!.name
          : pillDoctors.map((d) => doctorShort(d.name).replace(/^Dr /, "")).join(", ");
  const bookParams = new URLSearchParams(params.toString());
  bookParams.set("book", "1");
  bookParams.set("date", date);
  if (shownDoctors.length === 1) bookParams.set("doctor", shownDoctors[0]!);
  // The Missed reminders count is read the first time the menu opens (never with the page), then kept: the dot then reflects it as well.
  const [menuOpened, setMenuOpened] = useState(false);
  const missedReminders = useMissedCount(tenantId, menuOpened);
  const attention = (missedReminders ?? 0) > 0 || totpDue;

  return (
    <div data-schedule-phone={mode} className="-mx-4 -mt-4 flex flex-col">
      {/* CLQ-40: 12 px below the status bar (the safe area), not 8: the clinic line sat tight against the top edge. */}
      <div ref={headRef} className="sticky top-0 z-20 flex flex-col gap-1 border-b border-border bg-surface px-4 pt-[calc(env(safe-area-inset-top,0px)+0.75rem)] pb-1" data-schedule-head="">
        <div className="flex items-center gap-2">
          <BrandMark size={36} decorative className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-baseline gap-1 text-label font-semibold text-fg-secondary">
              <h1>Schedule</h1>
              <span aria-hidden="true">·</span>
              <span className="truncate">{clinic}</span>
            </div>
            <p className="font-display text-display font-bold text-fg" aria-live="polite" data-schedule-date="">
              {monthTitle}
            </p>
          </div>
          <button
            type="button"
            aria-label={mode === "list" ? "Show timeline" : "Show list"}
            onClick={() => setMode(mode === "list" ? "timeline" : "list")}
            data-phone-mode-toggle=""
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-fg-icon hover:bg-surface-soft focus-visible:outline-2 focus-visible:outline-ring"
          >
            {mode === "list" ? <Rows3 aria-hidden="true" className="size-5.5" /> : <List aria-hidden="true" className="size-5.5" />}
          </button>
          <button
            type="button"
            aria-label="Search"
            onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-fg-icon hover:bg-surface-soft focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Search aria-hidden="true" className="size-5.5" />
          </button>
          <DropdownMenu onOpenChange={(open) => open && setMenuOpened(true)}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={attention ? "More options, needs attention" : "More options"}
                data-phone-menu=""
                className="relative flex size-11 shrink-0 items-center justify-center rounded-md text-fg-icon hover:bg-surface-soft focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-accent-subtle"
              >
                <MoreHorizontal aria-hidden="true" className="size-6" />
                {attention && <span aria-hidden="true" className="absolute top-2 right-2 size-2 rounded-pill bg-danger-solid" />}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-64">
              <DropdownMenuItem icon={<CalendarDays className="size-4" />} onSelect={() => setGoToOpen(true)}>
                Go to date
              </DropdownMenuItem>
              <DropdownMenuItem icon={<ListOrdered className="size-4" />} onSelect={onOpenWaitlist}>
                Waitlist ({data.waitlist.length})
              </DropdownMenuItem>
              {data.block.allowed && (
                <DropdownMenuItem icon={<Ban className="size-4" />} onSelect={onOpenBlock}>
                  Block time
                </DropdownMenuItem>
              )}
              <DropdownMenuItem asChild>
                <Link href="/schedule/missed-reminders" data-schedule-action="missed-reminders">
                  <BellOff aria-hidden="true" className="size-4" />
                  <span className="min-w-0 flex-1 truncate">Missed reminders{missedReminders !== undefined ? ` (${missedReminders})` : ""}</span>
                </Link>
              </DropdownMenuItem>
              {totpDue && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <Link href="/profile/security" onClick={clearTotpPromptFlag} data-phone-totp="">
                      <ShieldCheck aria-hidden="true" className="size-4" />
                      <span className="min-w-0 flex-1 truncate">Set up two-step sign-in</span>
                    </Link>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={`Doctors: ${pillLabel}. Change`}
            onClick={() => setDoctorSheet(true)}
            data-phone-doctors=""
            className="inline-flex min-h-11 min-w-0 items-center gap-2 rounded-pill border border-border-strong px-3 text-body-md font-semibold text-fg focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span aria-hidden="true" className="flex shrink-0 -space-x-1">
              {pillDoctors.slice(0, 4).map((d) => (
                <span key={d.id} className="size-3 rounded-pill ring-2 ring-surface" style={{ background: hueOf(d.id) }} />
              ))}
            </span>
            <span className="truncate">{pillLabel}</span>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
          </button>
          <LiveBadge className="ml-auto min-w-0 overflow-hidden whitespace-nowrap" />
          <p className="shrink-0 text-body-sm text-fg-secondary" data-phone-summary="">
            <b className="font-semibold text-fg">{dayAppointments.length}</b> {dayAppointments.length === 1 ? "appt" : "appts"}
            {waiting > 0 && (
              <>
                {" · "}
                <b className="font-semibold text-fg">{waiting}</b> waiting
              </>
            )}
          </p>
        </div>
        <PhoneStrip date={date} today={today} counts={counts} expanded={expanded} onExpandedChange={setExpanded} onPick={pick} onShift={shift} />
      </div>

      {mode === "list" ? (
        <PhoneList
          days={listDays}
          today={today}
          now={now}
          timeZone={timeZone}
          stickyTop={headHeight}
          confirmed={confirmed}
          hueOf={hueOf}
          onOpen={(a, day) => setPeek({ visitId: a.visitId, date: day })}
          onMore={() => navigate(href({ date: addDaysYmd(date, LIST_DAYS) }))}
        />
      ) : (
        <div className="flex flex-col gap-2 px-4 pt-3" data-day-grid="">
          <p className="flex items-baseline justify-between gap-2">
            <span className="font-display text-title-2 text-fg">{formatClinicDateWithWeekday(date)}</span>
            <span className="text-body-sm text-fg-secondary">
              {dayAppointments.length} {dayAppointments.length === 1 ? "appt" : "appts"}
            </span>
          </p>
          {timelineDoctor ? (
            <CalendarGrid
              mode="day"
              layout="side"
              days={timelineDays}
              doctors={doctors.filter((d) => d.id === timelineDoctor)}
              hueOf={hueOf}
              now={now}
              timeZone={timeZone}
              today={today}
              canEdit={data.canEdit}
              compact
              bookHref={bookHref}
              dayHref={dayHref}
              onOpenAppointment={(a, day) => setPeek({ visitId: a.visitId, date: day })}
              moveVisit={moveVisit}
              onMoveStarted={() => setMoveVisit(null)}
            />
          ) : (
            <p className="text-body-sm text-fg-muted">No doctor to show. Add a doctor in Staff &amp; Team.</p>
          )}
        </div>
      )}

      {date !== today && (
        <button
          type="button"
          onClick={() => pick(today)}
          data-phone-today=""
          className="fixed bottom-[calc(var(--spacing-bottom-bar)+env(safe-area-inset-bottom,0px)+1.25rem)] left-4 z-30 inline-flex min-h-11 items-center gap-2 rounded-pill border border-border bg-surface px-4 text-body-md font-semibold text-fg shadow-popover focus-visible:outline-2 focus-visible:outline-ring"
        >
          <CalendarDays aria-hidden="true" className="size-4.5" />
          Today
        </button>
      )}
      {data.canEdit && (
        <Link
          href={`/schedule?${bookParams.toString()}`}
          aria-label="Book appointment"
          data-schedule-action="book"
          className="fixed right-4 bottom-[calc(var(--spacing-bottom-bar)+env(safe-area-inset-bottom,0px)+1rem)] z-30 flex size-14 items-center justify-center rounded-pill bg-accent text-fg-on-accent shadow-popover hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Plus aria-hidden="true" className="size-7" strokeWidth={2.4} />
        </Link>
      )}

      <DoctorSheet
        open={doctorSheet}
        onOpenChange={setDoctorSheet}
        mode={mode}
        doctors={doctors}
        hueOf={hueOf}
        listDoctors={listDoctors}
        timelineDoctor={timelineDoctor}
        countOn={(id) => buildCount(raw, id, date, timeZone)}
        date={date}
        onChange={(next) => {
          if (mode === "list") save({ list: next });
          else save({ timeline: next[0] ?? null });
          // The remembered choice decides from now on: an address that named doctors gives way to it.
          if (askedDoctors) navigate(href({ doctors: null }));
        }}
      />

      <Drawer open={peekAppointment !== null} onOpenChange={(open) => !open && setPeek(null)}>
        {peek && peekAppointment && (
          <DrawerContent data-phone-peek="">
            <DrawerHeader
              title={peekAppointment.name}
              description={`${lengthText(peekAppointment.minutes)} · ${peekAppointment.doctorName}`}
            />
            <DrawerBody>
              <AppointmentPeek appointment={peekAppointment} date={peek.date} onDone={() => setPeek(null)} className="w-full" />
            </DrawerBody>
            {canDrag(peekAppointment, data.canEdit) && (
              <DrawerFooter>
                <Button type="button" variant="secondary" startIcon={<Move aria-hidden="true" />} onClick={() => reschedule(peekAppointment, peek.date)} data-phone-reschedule="">
                  Reschedule
                </Button>
              </DrawerFooter>
            )}
          </DrawerContent>
        )}
      </Drawer>

      <GoToDateSheet key={goToOpen ? `open|${date}` : "closed"} open={goToOpen} onOpenChange={setGoToOpen} date={date} onGo={pick} />
    </div>
  );
}

function buildCount(raw: ScheduleRange, doctorId: string, date: string, timeZone: string): number {
  return raw.visits.filter((v) => v.doctor_id === doctorId && v.status !== "no_show" && ymdOf(v.scheduled_at, timeZone) === date).length;
}

/** The List (CLQ-34): two weeks of the chosen doctors' appointments by day; today has a now line and "Next in N min". */
function PhoneList({
  days,
  today,
  now,
  timeZone,
  stickyTop,
  confirmed,
  hueOf,
  onOpen,
  onMore,
}: {
  days: ListDay[];
  today: string;
  now: Date;
  timeZone: string;
  stickyTop: number;
  /** The device is known to be a phone (the List may move the page's scroll). */
  confirmed: boolean;
  hueOf: (doctorId: string) => string;
  onOpen: (a: ScheduleAppointment, date: string) => void;
  onMore: () => void;
}) {
  const nowMinute = clinicMinute(now, timeZone);
  // Today opens at now (the line a third down), once per date shown.
  const nowRef = useRef<HTMLDivElement>(null);
  const first = days[0]?.date;
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (!confirmed || !first || scrolledFor.current === first) return;
    scrolledFor.current = first;
    if (first === today && nowRef.current) {
      const top = nowRef.current.getBoundingClientRect().top + window.scrollY - window.innerHeight / 3;
      window.scrollTo({ top: Math.max(0, top) });
    } else window.scrollTo({ top: 0 });
  }, [confirmed, first, today]);

  return (
    <div className="flex flex-col pb-24" data-phone-list="">
      {days.map((day) => {
        const isToday = day.date === today;
        const rel = isToday ? "Today" : day.date === addDaysYmd(today, 1) ? "Tomorrow" : day.date === addDaysYmd(today, -1) ? "Yesterday" : weekdayText(day.date);
        const headingId = `phone-day-${day.date}`;
        let nowDone = !isToday;
        let nextDone = !isToday;
        const rows: React.ReactNode[] = [];
        for (const a of day.appointments) {
          const start = minuteOf(a.time);
          if (!nowDone && start > nowMinute) {
            rows.push(
              <li key="now">
                <NowLine ref={nowRef} minute={nowMinute} />
              </li>,
            );
            nowDone = true;
          }
          if (!nextDone && start >= nowMinute && UPCOMING.has(a.status)) {
            const m = start - nowMinute;
            rows.push(
              <li key="next" className="flex items-center gap-1.5 py-1 pl-[5.5rem] text-body-sm font-semibold text-accent-fg" data-phone-next="">
                <Clock aria-hidden="true" className="size-4" strokeWidth={2.4} />
                {m <= 0 ? "Next: now" : m < 60 ? `Next in ${m} min` : `Next at ${formatClinicTime(a.time)}`}
              </li>,
            );
            nextDone = true;
          }
          rows.push(
            <li key={a.visitId} data-appointment={a.visitId} data-status={a.status}>
              <ListRow a={a} hue={hueOf(a.doctorId)} onOpen={() => onOpen(a, day.date)} />
            </li>,
          );
        }
        if (!nowDone && day.appointments.length > 0)
          rows.push(
            <li key="now">
              <NowLine ref={nowRef} minute={nowMinute} />
            </li>,
          );
        return (
          <section key={day.date} aria-labelledby={headingId} data-phone-day={day.date}>
            <h2
              id={headingId}
              className="sticky z-10 flex items-baseline gap-2 border-b border-border bg-surface-soft px-4 py-2"
              style={{ top: stickyTop }}
            >
              <span className={cn("font-display text-title-2", isToday ? "text-accent-fg" : "text-fg")}>{formatClinicDate(day.date).replace(/ \d{4}$/, "")}</span>
              <span className={cn("text-body-sm", isToday ? "font-semibold text-accent-fg" : "text-fg-secondary")}>{rel}</span>
              {day.state === "open" && (
                <span className="ml-auto text-body-sm text-fg-secondary">
                  {day.appointments.length} {day.appointments.length === 1 ? "appt" : "appts"}
                </span>
              )}
            </h2>
            {day.state === "loading" ? (
              <p className="px-4 py-3 text-body-sm text-fg-muted">Loading…</p>
            ) : day.state === "closed" ? (
              <p className="flex items-center gap-2 px-4 py-3 text-body-sm text-fg-muted">
                <Ban aria-hidden="true" className="size-4" />
                No working hours for the doctors shown
              </p>
            ) : day.appointments.length === 0 ? (
              <p className="px-4 py-3 text-body-sm text-fg-muted">No appointments</p>
            ) : (
              <ul className="flex flex-col">{rows}</ul>
            )}
          </section>
        );
      })}
      <div className="flex flex-col items-center gap-2 px-4 py-4 text-center">
        <p className="text-body-sm text-fg-muted">
          Showing two weeks from {formatClinicDateLong(days[0]?.date ?? today)}.
        </p>
        <Button type="button" variant="secondary" onClick={onMore}>
          Next two weeks
        </Button>
      </div>
    </div>
  );
}

function NowLine({ minute, ref }: { minute: number; ref: React.Ref<HTMLDivElement> }) {
  const text = formatClinicTime(hhmm(minute));
  return (
    <div ref={ref} role="separator" aria-label={`Now, ${text}`} data-phone-now="" className="flex items-center gap-2 py-1 pr-4 pl-20">
      <span aria-hidden="true" className="size-2.5 shrink-0 rounded-pill bg-danger-solid" />
      <span aria-hidden="true" className="h-0.5 flex-1 bg-danger-solid" />
      <span className="text-body-sm font-semibold text-danger-fg tabular-nums">{text}</span>
    </div>
  );
}

function ListRow({ a, hue, onOpen }: { a: ScheduleAppointment; hue: string; onOpen: () => void }) {
  const past = a.status === "completed" || a.status === "no_show";
  return (
    <button
      type="button"
      onClick={onOpen}
      data-list-row={a.visitId}
      data-status={a.status}
      aria-label={`${formatClinicTime(a.time)}, ${lengthText(a.minutes)}. ${a.name}. ${a.doctorName}.`}
      aria-haspopup="dialog"
      className="flex min-h-16 w-full items-stretch gap-3 px-4 py-2 text-left hover:bg-surface-soft focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
    >
      <span className="flex w-[4.25rem] shrink-0 flex-col tabular-nums">
        <span className={cn("text-body-sm font-semibold", past ? "text-fg-secondary" : "text-fg")}>{formatClinicTime(a.time)}</span>
        <span className="text-caption text-fg-muted">{lengthText(a.minutes)}</span>
      </span>
      <span aria-hidden="true" className="w-1 shrink-0 rounded-pill" style={{ background: hue }} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className={cn("truncate text-body-md", past ? "font-medium text-fg-secondary" : "font-semibold text-fg")}>{a.name}</span>
          <StatusChip status={a.status} />
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-body-sm text-fg-secondary">
          <span
            aria-hidden="true"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-pill border-2 bg-surface text-caption leading-none font-bold text-fg"
            style={{ borderColor: hue }}
          >
            {initialsOf(a.doctorName)}
          </span>
          <span className="truncate">{doctorShort(a.doctorName)}</span>
        </span>
      </span>
    </button>
  );
}

/** "Show doctors" (CLQ-34): several doctors for the List (checkboxes, at least one), one for the Timeline (radio); applied as they change. */
function DoctorSheet({
  open,
  onOpenChange,
  mode,
  doctors,
  hueOf,
  listDoctors,
  timelineDoctor,
  countOn,
  date,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: PhoneMode;
  doctors: { id: string; name: string; specialty: string | null }[];
  hueOf: (doctorId: string) => string;
  listDoctors: string[];
  timelineDoctor: string | null;
  countOn: (doctorId: string) => number;
  date: string;
  onChange: (doctors: string[]) => void;
}) {
  const known = doctors.map((d) => d.id);
  const all = known.every((id) => listDoctors.includes(id));
  const describe = (d: { id: string; name: string; specialty: string | null }) => (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span aria-hidden="true" className="size-2.5 shrink-0 rounded-pill" style={{ background: hueOf(d.id) }} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold text-fg">{d.name}</span>
        {d.specialty && <span className="truncate text-body-sm text-fg-secondary">{d.specialty}</span>}
      </span>
      <span className="shrink-0 text-body-sm text-fg-secondary">
        {countOn(d.id)} on {formatClinicDate(date).replace(/ \d{4}$/, "")}
      </span>
    </span>
  );
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-phone-doctor-sheet={mode}>
        <DrawerHeader
          title={mode === "list" ? "Show doctors" : "Show timeline for"}
          description={mode === "list" ? "The list can show several doctors together." : "The timeline shows one doctor at a time."}
        />
        <DrawerBody>
          {mode === "list" ? (
            <div role="group" aria-label="Doctors" className="flex flex-col divide-y divide-border">
              <Checkbox
                label={<span className="font-semibold">All doctors</span>}
                checked={all}
                onCheckedChange={(checked) => onChange(checked === true ? known : known.slice(0, 1))}
                className="min-h-12 w-full"
              />
              {doctors.map((d) => (
                <Checkbox
                  key={d.id}
                  label={describe(d)}
                  checked={listDoctors.includes(d.id)}
                  onCheckedChange={(checked) => {
                    const next = checked === true ? known.filter((id) => id === d.id || listDoctors.includes(id)) : listDoctors.filter((id) => id !== d.id);
                    if (next.length === 0) {
                      notify.info("Keep at least one doctor selected.");
                      return;
                    }
                    onChange(next);
                  }}
                  className="min-h-12 w-full [&>span]:flex [&>span]:min-w-0 [&>span]:flex-1"
                />
              ))}
            </div>
          ) : (
            <RadioGroup
              aria-label="Doctor"
              orientation="vertical"
              value={timelineDoctor ?? ""}
              onValueChange={(value) => onChange([value])}
              options={doctors.map((d) => ({ value: d.id, label: describe(d) }))}
            />
          )}
        </DrawerBody>
        <DrawerFooter>
          <Button type="button" onClick={() => onOpenChange(false)} className="w-full">
            Done
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

/** Go to date (the phone menu): a date field and Go. */
function GoToDateSheet({ open, onOpenChange, date, onGo }: { open: boolean; onOpenChange: (open: boolean) => void; date: string; onGo: (date: string) => void }) {
  const [value, setValue] = useState(date);
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-phone-go-to-date="">
        <DrawerHeader title="Go to date" description="The schedule opens on the day you pick." />
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isYmd(value)) return;
            onOpenChange(false);
            onGo(value);
          }}
        >
          <DrawerBody>
            <Input type="date" aria-label="Date" value={value} onChange={(event) => setValue(event.target.value)} />
          </DrawerBody>
          <DrawerFooter>
            {/* Moving to a date is not a change: offline the screen says the date is not held, so the button works offline too. */}
            <Button type="submit" className="w-full" requiresNetwork={false}>
              Go
            </Button>
          </DrawerFooter>
        </form>
      </DrawerContent>
    </Drawer>
  );
}

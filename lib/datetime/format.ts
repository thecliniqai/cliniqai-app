/**
 * Display and entry formats for clinic dates and times (V2-06 06-02c; DESIGN_SYSTEM §5 "Content conventions (India)",
 * §7.8). Isomorphic and zone-safe: a clinic date is a calendar string `YYYY-MM-DD` (`lib/datetime`), which has one
 * weekday and one name everywhere. Nothing here reads the browser's or the process's zone, and nothing cuts a UTC
 * `toISOString()`. Counts use `Intl.NumberFormat("en-IN")` (Indian digit grouping).
 *
 * - `formatClinicDate("2026-11-12")` → `12 Nov 2026`
 * - `formatClinicDateWithWeekday("2026-11-12")` → `Thu, 12 Nov 2026`
 * - `formatDayChip("2026-11-16")` → `Mon 16`
 * - `formatMonthYear("2026-11-12")` → `November 2026`
 * - `formatClinicTime("11:30")` → `11:30 am` (12-hour, lowercase, no leading zero)
 * - `formatDmy` / `parseDmy`: the `dd/mm/yyyy` entry form (never `mm/dd`)
 * - `formatCount(1240)` → `1,240`; Indian grouping `1,24,000`
 */
import { clinicDateText, clockOf, isYmd } from "./index";

/*
 * The names are the CLDR en-IN ones (what `Intl.DateTimeFormat("en-IN")` gives, "Sept" included), held as tables
 * rather than read from `Intl` at run time: ICU builds differ in the punctuation and spacing they put between parts
 * (Chrome's en-IN gave "Thu, 12 Nov, 2026" where Node gave "Thu, 12 Nov 2026"), and the server's and the browser's
 * output must be the same string or hydration breaks. A weekday comes from the calendar date itself (`getUTCDay` of
 * that UTC day), so no zone is involved.
 */
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"] as const;
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

function partsOf(ymd: string): { y: number; m: number; d: number; weekday: number } {
  if (!isYmd(ymd)) throw new RangeError("Expected a calendar date in YYYY-MM-DD form");
  const [y, m, d] = ymd.split("-").map(Number);
  return { y, m, d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}

const COUNT = new Intl.NumberFormat("en-IN");

/** `12 Nov 2026`. */
export function formatClinicDate(ymd: string): string {
  const p = partsOf(ymd);
  return `${p.d} ${MONTHS_SHORT[p.m - 1]} ${p.y}`;
}

/** `Thu, 12 Nov 2026`. */
export function formatClinicDateWithWeekday(ymd: string): string {
  const p = partsOf(ymd);
  return `${WEEKDAYS_SHORT[p.weekday]}, ${p.d} ${MONTHS_SHORT[p.m - 1]} ${p.y}`;
}

/** `Thursday, 12 November 2026` (accessible names, where the short form would be read letter by letter). */
export function formatClinicDateLong(ymd: string): string {
  const p = partsOf(ymd);
  return `${WEEKDAYS_LONG[p.weekday]}, ${p.d} ${MONTHS_LONG[p.m - 1]} ${p.y}`;
}

/** `Mon 16` (DayStrip chips). */
export function formatDayChip(ymd: string): string {
  const p = partsOf(ymd);
  return `${WEEKDAYS_SHORT[p.weekday]} ${p.d}`;
}

/** `November 2026` (calendar header). */
export function formatMonthYear(ymd: string): string {
  const p = partsOf(ymd);
  return `${MONTHS_LONG[p.m - 1]} ${p.y}`;
}

/** `Nov 2026` (an approximate birth month). */
export function formatMonthShortYear(ymd: string): string {
  const p = partsOf(ymd);
  return `${MONTHS_SHORT[p.m - 1]} ${p.y}`;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Wall-clock `HH:mm` → `11:30 am` / `2:05 pm` (lowercase, no leading zero). */
export function formatClinicTime(hhmm: string): string {
  const match = HHMM_RE.exec(hhmm);
  if (!match) throw new RangeError("Expected a wall-clock time in HH:mm form");
  const hour = Number(match[1]);
  return `${hour % 12 === 0 ? 12 : hour % 12}:${match[2]} ${hour < 12 ? "am" : "pm"}`;
}

/** What the instant helpers below print for a missing or unreadable instant (they never throw: a list or a PDF still renders). */
export const NO_INSTANT = "—";

function isInstant(instant: unknown): instant is Date | string | number {
  if (instant instanceof Date) return !Number.isNaN(instant.getTime());
  if (typeof instant === "number") return Number.isFinite(instant);
  return typeof instant === "string" && !Number.isNaN(Date.parse(instant));
}

/** An instant's clinic date, `12 Nov 2026`; {@link NO_INSTANT} when there is none (CLQ-40: documents built from loosely typed rows). */
export function clinicDateTextOrDash(instant: unknown, tz: string): string {
  return isInstant(instant) ? clinicDateText(instant, tz) : NO_INSTANT;
}

/** An instant's wall-clock time with seconds in the clinic's zone, `3:40:05 pm` (logs, where the second matters). */
export function clinicTimeWithSecondsText(instant: Date | string | number, tz: string): string {
  if (!isInstant(instant)) return NO_INSTANT;
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(instant));
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  const hour = get("hour");
  const two = (n: number) => String(n).padStart(2, "0");
  return `${hour % 12 === 0 ? 12 : hour % 12}:${two(get("minute"))}:${two(get("second"))} ${hour < 12 ? "am" : "pm"}`;
}

/**
 * An instant's wall-clock time in the clinic's zone `tz`: `3:40 pm` (CLQ-40). Never `toLocaleTimeString`, which reads the zone of the process (UTC on the
 * server) or of the browser, so a server-rendered list showed "10:10 AM" for a 3:40 pm IST payment.
 */
export function clinicTimeText(instant: Date | string | number, tz: string): string {
  if (!isInstant(instant)) return NO_INSTANT;
  const { hour, minute } = clockOf(instant, tz);
  return formatClinicTime(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
}

/** An instant as date and time in the clinic's zone: `12 Nov 2026, 3:40 pm`. */
export function clinicDateTimeText(instant: Date | string | number, tz: string): string {
  if (!isInstant(instant)) return NO_INSTANT;
  return `${clinicDateText(instant, tz)}, ${clinicTimeText(instant, tz)}`;
}

/** An instant's clinic date without the year: `12 Nov` (a list within one period). */
export function clinicDayMonthText(instant: Date | string | number, tz: string): string {
  if (!isInstant(instant)) return NO_INSTANT;
  return clinicDateText(instant, tz).replace(/ \d{4}$/, "");
}

/** `2026-11-12` → `12/11/2026`. */
export function formatDmy(ymd: string): string {
  if (!isYmd(ymd)) throw new RangeError("Expected a calendar date in YYYY-MM-DD form");
  const [y, m, d] = ymd.split("-");
  return `${d}/${m}/${y}`;
}

/** `12/11/2026` (or `12-11-2026`, `12.11.2026`, `1/2/2026`) → `2026-11-12`; `null` when it is not a real date. */
export function parseDmy(text: string): string | null {
  const match = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s*$/.exec(text);
  if (!match) return null;
  const ymd = `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  return isYmd(ymd) ? ymd : null;
}

/** A count with Indian digit grouping: `1,240`, `1,24,000`. */
export function formatCount(n: number): string {
  return COUNT.format(n);
}

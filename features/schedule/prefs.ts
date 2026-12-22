/**
 * Each user's chosen Schedule view and multi-doctor layout (CLQ-34, PO D4), kept on the device in the `clinicos.pref.scheduleView` preference
 * (`lib/pwa/device-prefs.ts`). No user-preference store exists on the server, and this is a display choice, so it is a device preference: one entry per
 * user who signed in on this device, keyed by an 8-hex hash of the user id (never the id itself), at most 20 entries, the latest first.
 * Value: `<mark>:<view>:<layout>` entries joined by commas. Pure: the hook in `components/schedule/use-schedule-pref.ts` and the specs share it.
 */
export const SCHEDULE_PREF_KEY = "clinicos.pref.scheduleView" as const;

export const PREF_VIEWS = ["day", "week", "month"] as const;
export type PrefView = (typeof PREF_VIEWS)[number];
export const PREF_LAYOUTS = ["side", "combined"] as const;
export type PrefLayout = (typeof PREF_LAYOUTS)[number];

export interface SchedulePref {
  view: PrefView;
  layout: PrefLayout;
}

/** The default: the day, doctors side by side (D4). */
export const DEFAULT_SCHEDULE_PREF: SchedulePref = { view: "day", layout: "side" };

const MAX_ENTRIES = 20;

/** A non-identifying 8-hex mark of a user id (FNV-1a, as `clinicMark`). */
export function userMark(userId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < userId.length; i++) {
    h ^= userId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const isView = (v: unknown): v is PrefView => typeof v === "string" && (PREF_VIEWS as readonly string[]).includes(v);
const isLayout = (v: unknown): v is PrefLayout => typeof v === "string" && (PREF_LAYOUTS as readonly string[]).includes(v);

/** The user's stored choice, or null when none (or the value is not one this build wrote). */
export function readSchedulePref(value: string | null, userId: string): SchedulePref | null {
  if (!value) return null;
  const mark = userMark(userId);
  for (const entry of value.split(",")) {
    const [m, view, layout] = entry.split(":");
    if (m === mark && isView(view) && isLayout(layout)) return { view, layout };
  }
  return null;
}

/** The stored value with the user's choice first (any older entry of the user replaced; malformed entries dropped; at most 20). */
export function withSchedulePref(value: string | null, userId: string, pref: SchedulePref): string {
  const mark = userMark(userId);
  const others = (value ?? "")
    .split(",")
    .filter((entry) => {
      const [m, view, layout] = entry.split(":");
      return m !== undefined && /^[0-9a-f]{8}$/.test(m) && m !== mark && isView(view) && isLayout(layout);
    });
  return [`${mark}:${pref.view}:${pref.layout}`, ...others].slice(0, MAX_ENTRIES).join(",");
}

/**
 * The phone Schedule's choice (CLQ-34, the PO-approved phone mock): List or Timeline, the doctors the List shows and the one doctor the Timeline
 * shows, kept per user on this device in `clinicos.pref.schedulePhone`. Value: `<user mark>:<list|timeline>:<all | doctor marks joined by
 * "+">:<doctor mark | ->` entries joined by commas, at most 20, the latest first. A doctor is kept as the same 8-hex mark (`userMark`), never the id:
 * the screen matches the marks against the clinic's doctors.
 */
export const SCHEDULE_PHONE_PREF_KEY = "clinicos.pref.schedulePhone" as const;

export const PHONE_MODES = ["list", "timeline"] as const;
export type PhoneMode = (typeof PHONE_MODES)[number];

export interface PhonePref {
  mode: PhoneMode;
  /** The List's doctors: `all`, or their marks. */
  doctors: "all" | string[];
  /** The Timeline's doctor (a mark), or null when not chosen. */
  timeline: string | null;
}

const MARK_RE = /^[0-9a-f]{8}$/;
const isMode = (v: unknown): v is PhoneMode => typeof v === "string" && (PHONE_MODES as readonly string[]).includes(v);
const isMarks = (v: string | undefined): v is string => v !== undefined && (v === "all" || v.split("+").every((m) => MARK_RE.test(m)));
const isOneMark = (v: string | undefined): v is string => v !== undefined && (v === "-" || MARK_RE.test(v));

function parsePhone(entry: string): { mark: string; pref: PhonePref } | null {
  const [mark, mode, doctors, timeline] = entry.split(":");
  if (mark === undefined || !MARK_RE.test(mark) || !isMode(mode) || !isMarks(doctors) || !isOneMark(timeline)) return null;
  return { mark, pref: { mode, doctors: doctors === "all" ? "all" : doctors.split("+"), timeline: timeline === "-" ? null : timeline } };
}

/** The user's stored phone choice, or null when none (or not one this build wrote). */
export function readPhonePref(value: string | null, userId: string): PhonePref | null {
  if (!value) return null;
  const mark = userMark(userId);
  for (const entry of value.split(",")) {
    const parsed = parsePhone(entry);
    if (parsed?.mark === mark) return parsed.pref;
  }
  return null;
}

/** The stored value with the user's phone choice first (an older entry of the user replaced; malformed entries dropped; at most 20). */
export function withPhonePref(value: string | null, userId: string, pref: PhonePref): string {
  const mark = userMark(userId);
  const others = (value ?? "").split(",").filter((entry) => {
    const parsed = parsePhone(entry);
    return parsed !== null && parsed.mark !== mark;
  });
  const doctors = pref.doctors === "all" ? "all" : pref.doctors.join("+");
  return [`${mark}:${pref.mode}:${doctors}:${pref.timeline ?? "-"}`, ...others].slice(0, MAX_ENTRIES).join(",");
}

/** The List's doctors a stored choice names among `known` (in the clinic's order): every one for `all`; null when it names none of them. */
export function doctorsOfPref(pref: PhonePref | null, known: readonly string[]): string[] | null {
  if (!pref) return null;
  if (pref.doctors === "all") return [...known];
  const marks = new Set(pref.doctors);
  const chosen = known.filter((id) => marks.has(userMark(id)));
  return chosen.length > 0 ? chosen : null;
}

/** The Timeline's doctor a stored choice names among `known`, or null. */
export function timelineOfPref(pref: PhonePref | null, known: readonly string[]): string | null {
  if (!pref?.timeline) return null;
  return known.find((id) => userMark(id) === pref.timeline) ?? null;
}

/** The marks to store for a choice of doctors (`all` when every known doctor is chosen). */
export function marksOf(doctors: readonly string[], known: readonly string[]): "all" | string[] {
  return known.length > 0 && known.every((id) => doctors.includes(id)) ? "all" : doctors.map(userMark);
}


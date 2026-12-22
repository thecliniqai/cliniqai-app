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

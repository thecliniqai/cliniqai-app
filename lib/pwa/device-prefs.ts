/**
 * The only `localStorage` keys the app may write (PWA_STRATEGY §4 D-3; V2-06 06-05). Per-device preferences, never
 * an identifier and never patient data. `purgeDeviceState()` (`lib/pwa/purge.ts`) removes every other key on each
 * sign-out, and the cache-audit e2e spec fails on any other key after browsing.
 *
 * Adding a key: add it here with its reason and its value shape, and keep the value non-identifying.
 */
export const DEVICE_PREF_KEYS = [
  /** Install card dismissed until this epoch-ms instant (PWA §6.1, 06-06). */
  "clinicos.pref.installDismissedUntil",
  /** How many browser sessions have signed in on this device: a number, for the install card's "second session" rule (R-36). */
  "clinicos.pref.signedInSessions",
  /** List density (compact/comfortable), DESIGN_SYSTEM. */
  "clinicos.pref.density",
  /** Last selected Today lane (a lane id such as "waiting"; never a patient or visit id). */
  "clinicos.pref.lastLane",
  /** Single-key shortcuts of the front desk (W walk-in, N new patient, ?): "on" or "off"; absent means the default (V2-08 R-13). */
  "clinicos.pref.shortcuts",
  /**
   * The Today "Finish setup" list hidden on this device, per clinic (CLQ-13 B1): comma-separated 8-hex hashes of the clinic ids
   * (`clinicMark`, components/today/finish-setup-card.tsx), at most 20; never an id itself.
   */
  "clinicos.pref.finishSetupHidden",
  /**
   * Each user's chosen Schedule view and layout (CLQ-34, D4): comma-separated `<8-hex hash of the user id>:<day|week|month>:<side|combined>`, at most 20
   * (`features/schedule/prefs.ts`); never an id itself.
   */
  "clinicos.pref.scheduleView",
  /**
   * The phone Schedule's List or Timeline and the doctors shown (CLQ-34): comma-separated `<user mark>:<list|timeline>:<all | doctor marks joined by
   * "+">`, at most 20 (`features/schedule/prefs.ts`); 8-hex marks of the ids, never an id itself.
   */
  "clinicos.pref.schedulePhone",
] as const;

export type DevicePrefKey = (typeof DEVICE_PREF_KEYS)[number];

const KEYS: ReadonlySet<string> = new Set(DEVICE_PREF_KEYS);

export function isDevicePrefKey(key: string): key is DevicePrefKey {
  return KEYS.has(key);
}

/** The value of a preference, or null (no value, storage unavailable, or blocked by the browser). */
export function readDevicePref(key: DevicePrefKey, storage: Storage | undefined = browserLocalStorage()): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/** Stores a preference; a full or blocked storage is ignored (preferences are best effort). */
export function writeDevicePref(key: DevicePrefKey, value: string, storage: Storage | undefined = browserLocalStorage()): void {
  if (!isDevicePrefKey(key)) throw new Error("not a device preference key");
  try {
    storage?.setItem(key, value);
  } catch {
    // Quota exceeded or storage disabled: the preference is simply not kept.
  }
}

function browserLocalStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

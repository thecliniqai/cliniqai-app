"use client";

import { useCallback, useSyncExternalStore } from "react";
import { readDevicePref, writeDevicePref } from "@/lib/pwa/device-prefs";
import { readSchedulePref, SCHEDULE_PREF_KEY, withSchedulePref, type SchedulePref } from "@/features/schedule/prefs";

/** Same-tab writes do not fire `storage`: this event tells the other readers of the preference. */
const CHANGED = "clinicos:schedule-pref";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/**
 * The signed-in user's chosen Schedule view and layout on this device (CLQ-34, D4), or null before they chose one (and during the server render: the
 * address and the default decide until the device is read). `save` keeps a new choice.
 */
export function useSchedulePref(userId: string): [SchedulePref | null, (pref: SchedulePref) => void] {
  const raw = useSyncExternalStore(subscribe, () => readDevicePref(SCHEDULE_PREF_KEY), () => null);
  const pref = readSchedulePref(raw, userId);
  const save = useCallback(
    (next: SchedulePref) => {
      writeDevicePref(SCHEDULE_PREF_KEY, withSchedulePref(readDevicePref(SCHEDULE_PREF_KEY), userId, next));
      window.dispatchEvent(new Event(CHANGED));
    },
    [userId],
  );
  return [pref, save];
}

"use client";

import { useCallback, useSyncExternalStore } from "react";
import { readDevicePref, writeDevicePref } from "@/lib/pwa/device-prefs";
import { readPhonePref, SCHEDULE_PHONE_PREF_KEY, withPhonePref, type PhonePref } from "@/features/schedule/prefs";

/** Same-tab writes do not fire `storage`: this event tells the other readers of the preference. */
const CHANGED = "clinicos:schedule-phone-pref";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/**
 * The signed-in user's phone Schedule choice on this device (CLQ-34): List or Timeline and the doctors each shows, or null before they chose (and during
 * the server render). `save` keeps a new choice.
 */
export function usePhonePref(userId: string): [PhonePref | null, (pref: PhonePref) => void] {
  const raw = useSyncExternalStore(subscribe, () => readDevicePref(SCHEDULE_PHONE_PREF_KEY), () => null);
  const pref = readPhonePref(raw, userId);
  const save = useCallback(
    (next: PhonePref) => {
      writeDevicePref(SCHEDULE_PHONE_PREF_KEY, withPhonePref(readDevicePref(SCHEDULE_PHONE_PREF_KEY), userId, next));
      window.dispatchEvent(new Event(CHANGED));
    },
    [userId],
  );
  return [pref, save];
}

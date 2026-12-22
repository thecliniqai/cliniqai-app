"use client";

import { useCallback, type MouseEvent } from "react";

/**
 * In-place navigation of the Schedule (V2-09e 09E-12, R-10): a change of date, view or doctor moves the address with `history.pushState` (the App Router
 * keeps `useSearchParams` in step), so the screen reads its range query instead of rendering the page again. Links stay real links.
 */
export function useScheduleNavigate(): (href: string) => void {
  return useCallback((href: string) => window.history.pushState(null, "", href), []);
}

/** The Schedule's own address parameters; the sheets' (`book`, `reschedule`, `time`, `patient`, …) are dropped by a change of view. */
const OWN_PARAMS = ["date", "view", "doctor", "doctors"] as const;

/**
 * A Schedule address from the current one (CLQ-34): `date`, `view` and the doctor selection kept unless changed; the clinic's today is left out of
 * the address. Changing `doctors` drops the older single `doctor` (the selection now says it).
 */
export function calendarHref(
  params: { toString(): string },
  over: { date?: string; view?: string | null; doctors?: string | null },
  today: string,
): string {
  const current = new URLSearchParams(params.toString());
  const next = new URLSearchParams();
  for (const key of OWN_PARAMS) {
    const value = current.get(key);
    if (value) next.set(key, value);
  }
  if (over.date !== undefined) next.set("date", over.date);
  if (over.view !== undefined) {
    if (over.view) next.set("view", over.view);
    else next.delete("view");
  }
  if (over.doctors !== undefined) {
    next.delete("doctor");
    if (over.doctors) next.set("doctors", over.doctors);
    else next.delete("doctors");
  }
  if (next.get("date") === today) next.delete("date");
  const q = next.toString();
  return q ? `/schedule?${q}` : "/schedule";
}

/** A plain click moves in place; a modified click (new tab, new window) keeps the browser's own behaviour. */
export function inPlace(navigate: (href: string) => void, href: string) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  };
}

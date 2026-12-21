"use client";

import { SegmentedControl } from "@/components/ui/segmented-control";
import { useRouter } from "next/navigation";
import { todayModeCookieString, type TodayMode } from "@/features/today/schema";
import type { UserRole } from "@/lib/db/types";

/**
 * The mode switch of Today (V2-08 08-03b, R-14; CLQ-19 PO D2): anyone with more than one Today mode switches between them: an owner who practises
 * (front desk or "My queue"), and a member with several roles (doctor + admin: "My queue" or front desk; receptionist + nurse: front desk or
 * triage). One mode, no switch. A mode is a link target (`/today?mode=`), so it survives a refresh and a shared URL; the choice is also remembered on
 * this device (the `today_mode` cookie, one of three fixed words, no PHI), so the next visit to Today opens in it.
 */
export const TODAY_MODE_LABEL: Record<TodayMode, string> = { front: "Front desk", triage: "Triage", doctor: "My queue" };

/** Remembers the mode on this device for a year (read by the Today page and the board route on the server): the one cookie format, `todayModeCookieString`. */
export function rememberTodayMode(roles: readonly UserRole[], mode: TodayMode): void {
  try {
    const cookie = todayModeCookieString(roles, mode, location.protocol === "https:");
    if (cookie) document.cookie = cookie;
  } catch {
    // Cookies off: the URL still carries the mode.
  }
}

export function ModeSwitch({ mode, modes, roles }: { mode: TodayMode; modes: readonly TodayMode[]; roles: readonly UserRole[] }) {
  const router = useRouter();
  if (modes.length < 2) return null;
  return (
    <SegmentedControl
      aria-label="Today mode"
      value={mode}
      onValueChange={(value) => {
        rememberTodayMode(roles, value as TodayMode);
        router.push(`/today?mode=${value}`);
      }}
      options={modes.map((m) => ({ value: m, label: TODAY_MODE_LABEL[m] }))}
      className="max-md:w-full"
    />
  );
}

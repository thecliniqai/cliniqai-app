import "server-only";

import { cookies } from "next/headers";
import type { UserRole } from "@/lib/db/types";
import { hasModeToggle, modesOf, resolveMode, TODAY_MODE_COOKIE, type TodayMode } from "./schema";

/** What Today opens in for this member on this request (CLQ-19 D2): the mode, every mode they may switch to, and whether the switch shows. */
export interface TodayModeResolution {
  mode: TodayMode;
  modes: readonly TodayMode[];
  toggle: boolean;
}

/** The mode remembered on this device ({@link TODAY_MODE_COOKIE}), or null (absent, unreadable, or no request scope). */
export async function readRememberedTodayMode(): Promise<string | null> {
  try {
    return (await cookies()).get(TODAY_MODE_COOKIE)?.value ?? null;
  } catch {
    return null;
  }
}

/**
 * CLQ-19 D2: every member lands on `/today`; a member with several roles gets every mode of every role (doctor > front >
 * triage), opens on `?mode=` when given and allowed, else on the mode last chosen on this device, else the default.
 * Display only: `today_board` decides what each mode shows in the database.
 */
export async function resolveTodayMode(roles: readonly UserRole[], requested: string | null | undefined): Promise<TodayModeResolution> {
  const modes = modesOf(roles);
  const mode = resolveMode(roles, requested, await readRememberedTodayMode());
  return { mode, modes, toggle: hasModeToggle(roles) };
}

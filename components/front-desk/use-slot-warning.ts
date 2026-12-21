"use client";

import { useCallback } from "react";
import type { SlotBoardView } from "@/features/schedule/range";
import { checkSlot, type SlotCheck, type SlotCheckInput } from "@/features/visits/scheduling";
import type { SlotWarning } from "@/features/visits/slot-conflicts";
import { appError, type AppError } from "@/lib/errors/app-error";
import { en } from "@/messages/en";
import { formatShifts, slotInstant } from "./slot-adapter";
import type { SlotPlan } from "./slot-section";

export type { SlotWarning } from "@/features/visits/slot-conflicts";

/**
 * The warning before a booking, a move or a waitlist promotion is sent (CLQ-9). Nothing is written until the user confirms, so a booking outside the
 * doctor's hours, into a booked slot or into a blocked time is warned BEFORE it is saved, in one combined dialog (`SlotWarningDialog`).
 *
 * 1. The slot board says the date is the doctor's day off: `day_off` (D1: no booking, whatever the user confirms).
 * 2. A grid slot nobody is booked in: `free`, with no read (the fast path: the same latency as before).
 * 3. A grid slot with bookings: `warn` with its count, with no read.
 * 4. Anything else (a time typed by hand, the board not loaded yet, or `force` after the command refused a time the board showed as free): one
 *    `checkSlot` read (`slot_check`, the commands' own rule); a time that has passed is an error.
 *
 * The board is a display aid; the commands decide (TARGET_ARCHITECTURE: "Application pre-checks exist only for user-friendly messages").
 */
export type SlotAssessment =
  | { kind: "free" }
  | { kind: "warn"; warning: SlotWarning }
  | { kind: "day_off" }
  | { kind: "error"; error: AppError };

export interface SlotWarningDeps {
  board: SlotBoardView | null;
  doctorName: string;
  excludeVisitId?: string;
  timeZone: string;
  check: (input: SlotCheckInput) => Promise<{ ok: true; value: SlotCheck } | { ok: false; error: AppError }>;
}

/** The pure decision (the hook binds it to the sheet's board and the `checkSlot` action); `tests/front-desk/use-slot-warning.spec.ts` covers it. */
export async function assessSlot(
  deps: SlotWarningDeps,
  plan: SlotPlan,
  durationMinutes: number,
  options: { force?: boolean } = {},
): Promise<SlotAssessment> {
  const { board } = deps;
  if (!plan.time || !plan.doctorId) return { kind: "error", error: appError("VALIDATION_FAILED", { message: "Choose a time for the appointment." }) };
  if (board?.dayOff) return { kind: "day_off" };
  const base = { doctor: deps.doctorName, time: plan.time, date: plan.date };
  // The grid fast path answers only for a visit that fits in the grid slot: a longer one can reach the next slot (or past the shift), so it is checked.
  const gridSlot = options.force ? undefined : board?.byTime.get(plan.time);
  const grid = gridSlot && durationMinutes <= gridSlot.minutes ? gridSlot : undefined;
  if (board && grid) {
    if (grid.booked === 0) return { kind: "free" };
    return { kind: "warn", warning: { ...base, outside: false, blocked: false, booked: grid.booked, hours: formatShifts(board.shifts) } };
  }
  let result: Awaited<ReturnType<SlotWarningDeps["check"]>>;
  try {
    result = await deps.check({
      doctor_id: plan.doctorId,
      scheduled_at: slotInstant(plan.date, plan.time, deps.timeZone),
      duration_minutes: durationMinutes,
      ...(deps.excludeVisitId ? { exclude_visit_id: deps.excludeVisitId } : {}),
    });
  } catch {
    return { kind: "error", error: appError("INTERNAL", { message: "Couldn't check the time. Try again." }) };
  }
  if (!result.ok) return { kind: "error", error: result.error };
  const c = result.value;
  if (c.dayOff) return { kind: "day_off" };
  if (c.inPast) return { kind: "error", error: appError("VALIDATION_FAILED", { message: en.scheduling.in_past }) };
  if (c.outsideHours || c.blocked || c.booked > 0 || c.held) {
    return {
      kind: "warn",
      warning: { ...base, outside: c.outsideHours, blocked: c.blocked, booked: Math.max(c.booked, c.held ? 1 : 0), hours: formatShifts(c.shifts) },
    };
  }
  return { kind: "free" };
}

/** `assessSlot` bound to the sheet's loaded board and the `checkSlot` server action. */
export function useSlotWarning(opts: { board: SlotBoardView | null; doctorName: string; excludeVisitId?: string; timeZone: string }) {
  const { board, doctorName, excludeVisitId, timeZone } = opts;
  return useCallback(
    (plan: SlotPlan, durationMinutes: number, options?: { force?: boolean }) =>
      assessSlot({ board, doctorName, excludeVisitId, timeZone, check: checkSlot }, plan, durationMinutes, options),
    [board, doctorName, excludeVisitId, timeZone],
  );
}

/** A warning built from the reason a command still refused with (a race after the check, and the re-check could not say why). */
export function warningFromReason(reason: string | undefined, base: { doctor: string; time: string; date: string; hours: string }): SlotWarning {
  return {
    ...base,
    // With no board loaded the doctor's hours are unknown here: the text then says "outside the hours" without claiming the day has none.
    ...(reason === "SLOT_OFF_DUTY" && !base.hours ? { hoursUnknown: true } : {}),
    outside: reason === "SLOT_OFF_DUTY",
    blocked: reason === "SLOT_BLOCKED",
    booked: reason === "SLOT_OFF_DUTY" || reason === "SLOT_BLOCKED" ? 0 : 1,
  };
}

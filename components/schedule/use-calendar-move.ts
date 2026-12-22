"use client";

import { useCallback, useState } from "react";
import { notify } from "@/components/ui/toast";
import { confirmAppointment, getRescheduleTarget, rescheduleVisit } from "@/features/visits/scheduling";
import type { ScheduleAppointment } from "@/features/schedule/schema";
import { hhmmOf, type DropTarget } from "@/features/schedule/time-grid";
import { zonedDateTimeToUtcIso } from "@/lib/datetime";
import { formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";
import { useRowChanged } from "@/lib/live/use-row-changed";
import { useAfterSave } from "@/lib/query/after-save";
import { useConfirmedCall } from "@/lib/query/mutations";

/** A move the user confirmed on the calendar: where the appointment was, where it goes, and what the screen warned about. */
export interface MoveRequest {
  appointment: ScheduleAppointment;
  from: DropTarget;
  to: DropTarget;
  /** `resize` changes only the length (the bottom edge was dragged). */
  kind: "move" | "resize";
  /** The appointments the new time overlaps, as the screen saw them: the user was warned and confirmed (D3). */
  overlaps: ScheduleAppointment[];
}

/** Where an appointment is drawn while its move is being saved: until the range is read again with its new version. */
export interface PendingMove {
  to: DropTarget;
  /** The `row_version` the screen had: once the range shows another, the read is newer than the move and this is ignored. */
  version: number;
}

/**
 * The calendar's moves (CLQ-34): drag, resize and the keyboard move send the existing command `reschedule_visit` (the `rescheduleVisit` server action:
 * it authenticates, checks `appointments:edit` and takes the clinic from the session) with the version the screen shows (R-19). Nothing new on the server.
 *
 * - The move is sent without overbooking first, so the command checks the day off, the hours and the blocks itself. Only when it answers `SLOT_TAKEN`
 *   and the user already confirmed the overlap is it sent again as overbooked (D3: warn, then allow). A `SLOT_TAKEN` the screen did not foresee asks
 *   the user first (`conflict`).
 * - Success: a toast with Undo (8 s). Undo sends the appointment back to its time, doctor and length with the new version (and the overbooked and
 *   outside-hours flags it had); a confirmed appointment is confirmed again (`confirm_appointment`), since a move returns it to booked.
 * - The appointment is drawn at its new place while the move is saved (`pending`), and goes back on a refusal.
 */
export function useCalendarMove({ timeZone, nameOf }: { timeZone: string; nameOf: (doctorId: string) => string }) {
  const { run, pending: saving } = useConfirmedCall();
  const afterSave = useAfterSave();
  const rowChanged = useRowChanged();
  const [pending, setPending] = useState<ReadonlyMap<string, PendingMove>>(new Map());
  const [conflict, setConflict] = useState<{ request: MoveRequest; notifyPatient: boolean } | null>(null);

  const setPendingOf = useCallback((visitId: string, move: PendingMove | null) => {
    setPending((old) => {
      const next = new Map(old);
      if (move) next.set(visitId, move);
      else next.delete(visitId);
      return next;
    });
  }, []);

  const instantOf = useCallback((t: DropTarget) => zonedDateTimeToUtcIso(t.date, hhmmOf(t.start), timeZone), [timeZone]);

  const undo = useCallback(
    async (request: MoveRequest, version: number | undefined, notifyPatient: boolean) => {
      const a = request.appointment;
      let current = version;
      if (current === undefined) {
        const latest = await getRescheduleTarget(a.visitId).catch(() => null);
        if (!latest?.ok) {
          notify.error(`Couldn't undo the change to ${a.name}'s appointment. Move it back from its menu.`);
          return;
        }
        current = latest.value.rowVersion;
      }
      const expected = current;
      const back = await run((clientRequestId) =>
        rescheduleVisit(
          {
            visit_id: a.visitId,
            new_scheduled_at: instantOf(request.from),
            doctor_id: request.from.doctorId,
            estimated_duration_minutes: request.kind === "resize" ? request.from.minutes : null,
            // Back to the place it had: shared or outside the hours as it was (each flag clears only its own conflict on the server).
            is_overbooked: a.overbooked,
            override_off_duty: a.outsideHours,
            override_block: false,
            notify: notifyPatient,
            expected_version: expected,
          },
          clientRequestId,
        ),
      );
      if (!back.ok) {
        rowChanged(back.error);
        afterSave.refreshScreens();
        notify.error(`Couldn't undo the change to ${a.name}'s appointment. ${back.error.message}`);
        return;
      }
      const restoredVersion = back.value.rowVersion;
      if (a.status === "confirmed" && restoredVersion !== undefined) {
        await run((clientRequestId) => confirmAppointment(a.visitId, clientRequestId, restoredVersion));
      }
      afterSave.refreshScreens();
      notify.info("Change undone");
    },
    [run, instantOf, rowChanged, afterSave],
  );

  const send = useCallback(
    async (request: MoveRequest, notifyPatient: boolean, overbookFirst = false): Promise<void> => {
      const { appointment: a, to, kind } = request;
      const attempt = async (overbook: boolean): Promise<void> => {
        setPendingOf(a.visitId, { to, version: a.rowVersion });
        const result = await run((clientRequestId) =>
          rescheduleVisit(
            {
              visit_id: a.visitId,
              new_scheduled_at: instantOf(to),
              doctor_id: to.doctorId,
              // A move keeps the visit's own length (A-7); a resize sends the new one.
              estimated_duration_minutes: kind === "resize" ? to.minutes : null,
              is_overbooked: overbook,
              override_off_duty: false,
              override_block: false,
              notify: notifyPatient,
              expected_version: a.rowVersion,
            },
            clientRequestId,
          ),
        );
        if (!result.ok) {
          setPendingOf(a.visitId, null);
          if (result.error.reason === "SLOT_TAKEN" && !overbook) {
            // The user confirmed the overlap they saw: the same move, now as overbooked. One the screen did not show asks first.
            if (request.overlaps.length > 0) return attempt(true);
            setConflict({ request, notifyPatient });
            return;
          }
          rowChanged(result.error);
          notify.error(`Couldn't move ${a.name}. ${result.error.message}`);
          return;
        }
        afterSave.refreshScreens();
        const what =
          kind === "resize"
            ? `${a.name}'s appointment is now ${to.minutes} min`
            : `Moved ${a.name} to ${formatClinicDateWithWeekday(to.date)}, ${formatClinicTime(hhmmOf(to.start))} · ${nameOf(to.doctorId)}`;
        const version = result.value.rowVersion;
        notify.success(what, { undo: () => void undo(request, version, notifyPatient) });
      };
      return attempt(overbookFirst);
    },
    [run, instantOf, setPendingOf, rowChanged, afterSave, nameOf, undo],
  );

  return { send, saving, pending, conflict, clearConflict: () => setConflict(null) };
}

"use client";

import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { hhmmOf, spanText } from "@/features/schedule/time-grid";
import { formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";
import type { MoveRequest } from "./use-calendar-move";

/**
 * The confirmation of a calendar move (CLQ-34): "Reschedule appointment?" (a drag or the keyboard move) or "Change the length?" (the bottom edge),
 * naming the patient, the new day, time and doctor. An overlap the screen saw is said here (D3: warn, then allow; the move is then saved as
 * overbooked); `taken` is the command's own answer that the time is already held. "Send the new time to the patient on WhatsApp" is the reschedule
 * sheet's "Tell the patient" (on by default for a move; a length change keeps the time and sends nothing).
 */
export function MoveConfirmDialog({
  request,
  taken = false,
  nameOf,
  onConfirm,
  onCancel,
}: {
  request: MoveRequest | null;
  taken?: boolean;
  nameOf: (doctorId: string) => string;
  onConfirm: (notifyPatient: boolean) => void;
  onCancel: () => void;
}) {
  // The parent keys the dialog by its request, so each move starts from its own default (on for a move, off for a length change).
  const [notifyPatient, setNotifyPatient] = useState(request?.kind !== "resize");
  const resize = request?.kind === "resize";
  const warn = request !== null && (taken || request.overlaps.length > 0);
  const doctorChanged = request !== null && request.to.doctorId !== request.from.doctorId;
  return (
    <AlertDialog open={request !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-move-confirm={request ? request.kind : ""}>
        <AlertDialogTitle>{resize ? "Change the appointment length?" : "Reschedule appointment?"}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="flex flex-col gap-2">
            {request && (
              <p className="text-body text-fg-secondary">
                {resize ? (
                  <>
                    Make <span className="font-semibold text-fg">{request.appointment.name}</span>&apos;s appointment{" "}
                    <span className="font-semibold text-fg">{spanText(request.to.start, request.to.minutes)}</span> ({request.to.minutes} min)?
                  </>
                ) : (
                  <>
                    Move <span className="font-semibold text-fg">{request.appointment.name}</span> to{" "}
                    <span className="font-semibold text-fg">
                      {formatClinicDateWithWeekday(request.to.date)}, {formatClinicTime(hhmmOf(request.to.start))}
                    </span>{" "}
                    with <span className="font-semibold text-fg">{nameOf(request.to.doctorId)}</span>
                    {doctorChanged ? ` (from ${nameOf(request.from.doctorId)})` : ""}?
                  </>
                )}
              </p>
            )}
            {warn && request && (
              <p className="flex items-start gap-2 rounded-md bg-warning-bg px-2.5 py-2 text-body-sm text-warning-fg" data-move-overlap="">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span>
                  {request.overlaps.length > 0
                    ? `This overlaps ${request.overlaps.map((o) => `${o.name} (${formatClinicTime(o.time)})`).join(", ")}.`
                    : "Another appointment already holds this time."}{" "}
                  Both stay booked; this one is marked overbooked.
                </span>
              </p>
            )}
          </div>
        </AlertDialogDescription>
        {request && !resize && (
          <Checkbox
            checked={notifyPatient}
            onCheckedChange={(next) => setNotifyPatient(next === true)}
            label="Send the new time to the patient on WhatsApp"
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onConfirm(notifyPatient)} data-move-confirm-action="">
            {resize ? "Save" : warn ? "Move anyway" : "Move"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

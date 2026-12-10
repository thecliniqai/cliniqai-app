"use client";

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
import { warningText, type SlotWarning } from "@/features/visits/slot-conflicts";
import { formatClinicDateWithWeekday, formatClinicTime } from "@/lib/datetime/format";

/**
 * SlotWarningDialog (CLQ-9; was SlotConflictDialog, V2-08 08-04b, G-4, R-15): the time the staff member chose is outside the doctor's hours, already
 * booked, or blocked. It opens BEFORE anything is sent (the sheet assessed the time from the slot board or `slot_check`), names every cause in one dialog
 * (08-NOTES: "Overbook confirmation is one dialog"), and confirming sends the command with the matching flags (`warningFlags`). Nothing is written while
 * it is open. `data-slot-conflict` names the main cause (SLOT_TAKEN, SLOT_OFF_DUTY or SLOT_BLOCKED) for the browser tests.
 */
export interface SlotWarningDialogProps {
  /** What to warn about; null closes the dialog. */
  warning: SlotWarning | null;
  /** "Move" or "Book": the verb of the question and of the confirm button. */
  verb: "Book" | "Move";
  onConfirm: () => void;
  onCancel: () => void;
}

function mainCause(w: SlotWarning): string {
  return w.booked > 0 ? "SLOT_TAKEN" : w.outside ? "SLOT_OFF_DUTY" : "SLOT_BLOCKED";
}

export function SlotWarningDialog({ warning, verb, onConfirm, onCancel }: SlotWarningDialogProps) {
  const text = warning ? warningText(warning, verb) : null;
  return (
    <AlertDialog open={warning !== null} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent data-slot-conflict={warning ? mainCause(warning) : ""}>
        <AlertDialogTitle>{text?.title ?? ""}</AlertDialogTitle>
        <AlertDialogDescription asChild>
          <div className="flex flex-col gap-2">
            {warning && (
              <p className="flex items-start gap-2 font-semibold text-fg">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning-fg" />
                {formatClinicTime(warning.time)}, {formatClinicDateWithWeekday(warning.date)}
              </p>
            )}
            {text?.lines.map((line) => (
              <p key={line} data-slot-warning-line="">
                {line}
              </p>
            ))}
            {text && <p>{text.question}</p>}
          </div>
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Choose another time</AlertDialogCancel>
          <AlertDialogAction variant="danger" onClick={onConfirm}>
            {text?.confirmLabel ?? ""}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

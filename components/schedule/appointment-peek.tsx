"use client";

import { useRouter } from "next/navigation";
import { LogIn, Stethoscope } from "lucide-react";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toast";
import { checkInVisit, startConsultation } from "@/features/queue/actions";
import type { ScheduleAppointment } from "@/features/schedule/schema";
import { formatClinicDateWithWeekday } from "@/lib/datetime/format";
import { useRowChanged } from "@/lib/live/use-row-changed";
import { useAfterSave } from "@/lib/query/after-save";
import { useConfirmedCall } from "@/lib/query/mutations";
import { cn } from "@/lib/utils";
import { AppointmentCard } from "./appointment-card";

/**
 * The peek of an appointment on the calendar (CLQ-34): opened by a click (or Enter) on it. The Schedule's own card (`AppointmentCard`: the patient,
 * status, Confirm and the ⋯ menu with Move, Mark as no-show and Cancel) plus the Today actions the state machine offers: Mark arrived
 * (`check_in_visit`) and Start consult (`start_consultation`, which opens the consultation). Every action is an existing server action with the version
 * the screen shows (R-19); nothing new on the server.
 */
export function AppointmentPeek({ appointment: a, date, onDone, className }: { appointment: ScheduleAppointment; date: string; onDone: () => void; className?: string }) {
  const router = useRouter();
  const checkIn = useConfirmedCall();
  const start = useConfirmedCall();
  const afterSave = useAfterSave();
  const rowChanged = useRowChanged();
  const canCheckIn = a.actions.includes("check_in");
  const canStart = a.actions.includes("start");

  const onCheckIn = async () => {
    const result = await checkIn.run((id) => checkInVisit(a.visitId, "normal", id, a.rowVersion));
    if (result.ok) {
      afterSave.refreshScreens();
      notify.success(`${a.name} marked arrived · token ${result.value.tokenNumber}`);
      onDone();
      return;
    }
    rowChanged(result.error);
    notify.error(`Couldn't mark ${a.name} arrived. ${result.error.message}`);
  };

  const onStart = async () => {
    const result = await start.run((id) => startConsultation(a.visitId, id, a.rowVersion));
    if (result.ok) {
      afterSave.refreshScreens();
      onDone();
      router.push(`/consultation/${a.visitId}`);
      return;
    }
    rowChanged(result.error);
    notify.error(`Couldn't start ${a.name}'s consultation. ${result.error.message}`);
  };

  return (
    <div className={cn("flex w-80 max-w-full flex-col gap-2", className)} data-appointment-peek-panel="">
      <p className="text-caption font-semibold tracking-caps text-fg-muted uppercase">{formatClinicDateWithWeekday(date)}</p>
      <ul>
        <AppointmentCard appointment={a} showDoctor peek />
      </ul>
      {(canCheckIn || canStart) && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-2">
          {canCheckIn && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              requiresNetwork
              loading={checkIn.pending}
              startIcon={<LogIn aria-hidden="true" />}
              onClick={() => void onCheckIn()}
              data-row-action="check_in"
            >
              Mark arrived
            </Button>
          )}
          {canStart && (
            <Button
              type="button"
              size="sm"
              requiresNetwork
              loading={start.pending}
              startIcon={<Stethoscope aria-hidden="true" />}
              onClick={() => void onStart()}
              data-row-action="start"
            >
              {a.status === "waiting" ? "Call in" : "Start consult"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

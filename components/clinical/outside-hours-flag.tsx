import { Clock } from "lucide-react";
import { en } from "@/messages/en";

/**
 * OutsideHoursFlag (CLQ-9): the marker of a scheduled visit booked, or last moved, outside the doctor's weekly hours (`visits.booked_outside_hours`,
 * migration 000196; stored when the visit is booked or moved, so a later change of the doctor's hours does not move it). A pill in the info tone with a
 * clock icon and the words "Outside hours", so the signal is never colour alone. Shown on Today (front, triage and the doctor's queue), the Next card and
 * the Schedule's appointment cards.
 */
export function OutsideHoursFlag() {
  return (
    <span
      data-outside-hours-flag=""
      className="inline-flex h-pill shrink-0 items-center gap-1 rounded-pill bg-info-bg px-1.75 text-caption font-semibold whitespace-nowrap text-info-fg"
    >
      <Clock aria-hidden="true" strokeWidth={2} className="size-3" />
      {en.scheduling.outside_hours_chip}
    </span>
  );
}

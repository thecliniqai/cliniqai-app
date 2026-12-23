"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Ban } from "lucide-react";
import { buttonClassName } from "@/components/ui/button";
import { sortAgenda, type ScheduleBlockView, type ScheduleData } from "@/features/schedule/schema";
import { formatClinicTime } from "@/lib/datetime/format";
import { AppointmentCard } from "./appointment-card";

/**
 * The agenda (V2-08 08-04b; since CLQ-34 only by address, `?view=agenda`, for older links): the day's appointments of the shown doctors in time order,
 * one card each with the doctor's name, the clinic's blocks above them. Empty days say so and offer "Book appointment".
 */
export function blockText(block: Pick<ScheduleBlockView, "allDay" | "time" | "endTime" | "reason">): string {
  const when = block.allDay ? "All day" : `${formatClinicTime(block.time)} – ${formatClinicTime(block.endTime)}`;
  return block.reason ? `${when} · ${block.reason}` : when;
}

function BlockLine({ block }: { block: ScheduleBlockView }) {
  return (
    <li data-schedule-block={block.id} className="flex items-start gap-2 rounded-md border border-dashed border-border-strong bg-surface-muted px-3 py-2 text-label text-fg-secondary">
      <Ban aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-fg-icon" />
      <span>
        <span className="font-semibold text-fg">{block.doctorId === null ? "Clinic closed" : "Blocked"}</span> · {blockText(block)}
      </span>
    </li>
  );
}

export function Agenda({ data }: { data: ScheduleData }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const appointments = sortAgenda(data.appointments);
  const book = new URLSearchParams(params.toString());
  book.set("book", "1");
  return (
    <div data-agenda="" className="flex flex-col gap-2">
      {data.blocks.length > 0 && (
        <ul aria-label="Blocked time" className="flex flex-col gap-2">
          {data.blocks.map((block) => (
            <BlockLine key={block.id} block={block} />
          ))}
        </ul>
      )}
      {appointments.length === 0 ? (
        <div className="rounded-lg border border-border bg-surface px-4 py-8 text-center">
          <p className="text-body-md font-semibold text-fg">No appointments on this day</p>
          {data.canEdit && (
            <Link href={`${pathname}?${book.toString()}`} className={buttonClassName({ variant: "secondary", className: "mt-3" })}>
              Book the first one
            </Link>
          )}
        </div>
      ) : (
        <ul aria-label="Appointments" className="flex flex-col gap-2">
          {appointments.map((a) => (
            <AppointmentCard key={a.visitId} appointment={a} showDoctor />
          ))}
        </ul>
      )}
    </div>
  );
}

import Link from "next/link";
import type { Metadata } from "next";
import { BellOff, Phone } from "lucide-react";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectRefusedPage, withPageAuth } from "@/lib/auth/page";
import { clinicDateText, clockOf } from "@/lib/datetime";
import { formatClinicTime } from "@/lib/datetime/format";
import { listMissedReminders } from "@/features/schedule/missed-reminders";
import { missedReminderReasonText } from "@/lib/messaging/missed-reminder-reasons";
import { Alert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Missed reminders",
  description: "Coming appointments whose WhatsApp reminder was not sent",
};

const MISSED_REMINDERS_TITLE = "Missed reminders";
const MISSED_REMINDERS_INTRO =
  "Coming appointments whose automated WhatsApp reminder was not sent, with the reason. Call these patients to remind them.";
const MISSED_REMINDERS_EMPTY = "No missed reminders for today or the coming days.";

/**
 * Missed appointment reminders (CLQ-16, PO 2026-12-11): every clinic role with `appointments:view`; the tenant is the session's
 * (`listMissedReminders` reads through the caller's own client and RLS). Linked from the Appointment reminders card in clinic settings and
 * from the Schedule screen.
 */
async function MissedRemindersPage() {
  let ctx;
  try {
    ctx = await requireServiceContext("appointments:view");
  } catch (err) {
    return redirectRefusedPage(err);
  }
  const result = await listMissedReminders(ctx);

  return (
    <div className="mx-auto max-w-3xl space-y-4" data-missed-reminders="">
      <div className="space-y-1 border-b border-border pb-2">
        <Link href="/schedule" className="text-body-sm text-accent-fg underline-offset-4 hover:underline">
          Back to schedule
        </Link>
        <h1 className="text-title-1 font-semibold text-fg">{MISSED_REMINDERS_TITLE}</h1>
        <p className="text-body-sm text-fg-muted">{MISSED_REMINDERS_INTRO}</p>
      </div>
      {!result.ok ? (
        <Alert tone="danger">The missed reminders could not be loaded. Try again.</Alert>
      ) : result.items.length === 0 ? (
        <EmptyState icon={<BellOff aria-hidden="true" />} title={MISSED_REMINDERS_EMPTY} />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border bg-surface" aria-label={MISSED_REMINDERS_TITLE}>
          {result.items.map((item) => {
            const { hour, minute } = clockOf(item.scheduledAt, result.zone);
            const time = formatClinicTime(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
            return (
              <li
                key={`${item.visitId}-${item.scheduledAt}`}
                className="flex flex-col gap-1 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                data-missed-reminder={item.visitId}
              >
                <div className="min-w-0 space-y-0.5">
                  <Link
                    href={`/patients/${item.patientId}`}
                    className="block truncate text-body font-semibold text-accent-fg underline-offset-2 hover:underline"
                  >
                    {item.patientName}
                  </Link>
                  <p className="text-body-sm text-fg">
                    {clinicDateText(item.scheduledAt, result.zone)}, {time}
                  </p>
                  <p className="text-body-sm text-fg-muted">{missedReminderReasonText(item.reason)}</p>
                </div>
                {item.phone ? (
                  <a
                    href={`tel:${item.phone}`}
                    className="inline-flex min-h-control items-center gap-1.5 self-start text-body-sm font-medium text-accent-fg underline-offset-2 hover:underline sm:self-center"
                  >
                    <Phone aria-hidden="true" className="size-4" />
                    <span>{item.phone}</span>
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(MissedRemindersPage);

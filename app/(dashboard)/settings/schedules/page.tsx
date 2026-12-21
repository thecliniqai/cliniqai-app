import { resolveServiceContext } from "@/lib/auth/context";
import { withPageAuth } from "@/lib/auth/page";
import { getTenantDoctorDirectory } from "@/features/staff/service";
import { DoctorAvailabilityCard } from "@/components/profile/doctor-availability-card";
import { Alert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import type { Membership } from "@/lib/db/types";

export const metadata = { title: "Schedules" };

/**
 * V2-11 11-03 (IA §2 "Schedules"; 08 hand-off): every doctor's weekly hours, slot length and time off (schedule blocks) on one page, through the
 * existing commands (`updateDoctorAvailability`, `updateDoctorSlotDuration`, the schedule-block create and delete). Owner and admin.
 */
async function SchedulesSettingsPage() {
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) {
    return (
      <Alert tone="danger" live="alert">
        {resolved.error}
      </Alert>
    );
  }
  const doctors = await getTenantDoctorDirectory(resolved.ctx);
  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <div className="border-b border-border pb-3">
        <h1 className="font-display text-title-1 text-fg">Schedules</h1>
        <p className="text-body-sm text-fg-muted">Each doctor&apos;s weekly hours, appointment length and time off. Bookings follow these hours.</p>
      </div>
      {doctors.length === 0 ? (
        <EmptyState title="No doctors yet" description="Invite a doctor from Team to set their hours here." headingLevel={2} />
      ) : (
        doctors.map((d) => (
          <section key={d.membershipId} aria-label={d.name} className="flex flex-col gap-2" data-schedule-doctor={d.membershipId}>
            <h2 className="text-title-3 text-fg">{d.name}</h2>
            <DoctorAvailabilityCard
              membership={
                {
                  id: d.membershipId,
                  user_id: d.id,
                  tenant_id: resolved.ctx.tenantId,
                  role: d.role,
                  full_name: d.fullName,
                  availability_schedule: d.availability_schedule,
                  default_slot_duration_minutes: d.default_slot_duration_minutes,
                } as unknown as Membership
              }
            />
          </section>
        ))
      )}
    </div>
  );
}

export default withPageAuth(SchedulesSettingsPage);

import { getClinicProfileWithMembership } from "@/features/clinics/profile";
import { ClinicProfileForm } from "@/components/settings/clinic-profile-form";
import { Card, CardContent } from "@/components/ui/card";
import { withPageAuth } from "@/lib/auth/page";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";
import { ReminderSettingsCard } from "@/components/settings/reminder-settings-card";
import { getReminderSettings } from "@/features/settings/actions";
import { ClinicLogoCard } from "@/components/settings/clinic-logo-card";
import { getClinicLogoState } from "@/features/clinics/logo-queries";

async function ClinicSettingsPage() {
  // The versions this form is read at (R-9, R-18) ride on the clinic row's statement: no call of their own.
  // V2-12A 12A-04: the reminder settings (owner/admin only; null otherwise) are independent of the clinic row: same round trip.
  // CLQ-33: the logo card (owner/admin only; null otherwise) is independent too.
  const [{ tenant: profile, membership, versions: basis, enabledSpecialties }, reminders, logo] = await Promise.all([
    getClinicProfileWithMembership(),
    getReminderSettings(),
    getClinicLogoState(),
  ]);

  if (!profile) {
    return (
      <Card className="max-w-2xl border-danger-border/30 bg-danger-bg/50">
        <CardContent className="p-6">
          <h2 className="text-base font-bold text-danger-fg">Access Denied</h2>
          <p className="text-xs text-danger-fg mt-1">
            You do not have permission to view or manage clinic profile settings.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6 max-w-3xl">
      <ChangedElsewhere domains={["settings"]} basis={basis ?? undefined} />
      {/* Header */}
      <div className="pb-2 border-b border-border">
        <h1 className="text-2xl font-bold tracking-tight text-fg">
          Clinic Profile &amp; Settings
        </h1>
        <p className="text-sm text-fg-muted mt-0.5">
          Manage practice configuration, doctor credentials, and default OPD consultation fees.
        </p>
      </div>

      {logo && <ClinicLogoCard initial={logo} />}

      <ClinicProfileForm initialTenant={profile} initialOwnerMembership={membership} enabledSpecialties={enabledSpecialties} />

      {reminders && <ReminderSettingsCard initial={reminders} />}
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(ClinicSettingsPage);

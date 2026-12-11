import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { getActiveMembership } from "@/lib/auth/tenant";
import { hasPerm, legacySingleRole } from "@/lib/permissions";
import { RECORD_ID, RecordLookupError, redirectIfTenantLocked, redirectIfUnauthenticated, withPageAuth } from "@/lib/auth/page";
import { readPatientProfile, type ProfileRead } from "@/features/patients/profile-service";
import type { ServiceContext } from "@/lib/auth/context";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";
import { ProfileProvider } from "@/components/patients/profile/profile-context";
import { ProfileHeader } from "@/components/patients/profile/profile-header";

/**
 * The patient record (V2-11 11-02, D-3): ONE call (`public.patient_profile` with the view flag) answers the header, the tab counts and the Overview and
 * Consent tabs, and writes the `patient.view` audit row in the same call (fail-closed), once per opening: moving between the tabs (sub-routes under this
 * layout) re-renders only the tab's page. The not-found decision runs here, above the tabs' `loading.tsx`, so a record that is not the caller's
 * (another clinic's, deleted, malformed id) answers 404 on a full page load, never a streamed 200 (06-04b; journey-09-clinic-isolation). A failed read is
 * not "no such record": the route error boundary shows it (06-09c IND L-2). The record is never prefetched (its links say so).
 */
async function PatientRecordLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!RECORD_ID.test(id)) notFound();
  let ctx: ServiceContext | null = null;
  let read: ProfileRead = { status: "missing" };
  try {
    const membership = await getActiveMembership();
    if (hasPerm(membership.roles, "patients:view")) {
      ctx = await requireServiceContext("patients:view");
      read = await readPatientProfile(ctx, id, true);
      if (read.status === "error") throw new RecordLookupError();
    }
  } catch (err) {
    redirectIfUnauthenticated(err);
    await redirectIfTenantLocked(err);
    throw err;
  }
  if (read.status !== "ok" || !ctx) notFound();
  return (
    <ProfileProvider key={`${read.profile.patient.id}:${read.profile.patient.updatedAt ?? ""}`} profile={read.profile} role={legacySingleRole(ctx.roles)} tenantId={ctx.tenantId}>
      <ChangedElsewhere domains={["schedule", "billing"]} basis={read.versions ?? undefined} />
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4" data-patient-record={read.profile.patient.id}>
        <ProfileHeader />
        {children}
      </div>
    </ProfileProvider>
  );
}

export default withPageAuth(PatientRecordLayout);

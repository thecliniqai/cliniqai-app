import { ConsentTab } from "@/components/patients/profile/consent-tab";
import { PatientPrivacySection } from "@/components/privacy/patient-privacy-section";
import { PrivacyRestrictedBanner } from "@/components/privacy/restricted-banner";
import { getPatientPrivacy } from "@/features/privacy/service";
import { requireServiceContext } from "@/lib/auth/context";
import { hasPerm } from "@/lib/permissions";

/**
 * The record's Consent tab (V2-11 11-02): consents from the layout's one profile read. V2-13 13-02: for privacy:request holders, the patient's
 * privacy requests card (record, decide, withdraw, lift) and the restricted banner, from one RLS read of the restriction state and the requests
 * (a restricted patient's record and requests are visible only to the owner).
 */
export default async function PatientConsentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireServiceContext("patients:view");
  const privacy = hasPerm(ctx.roles, "privacy:request") ? await getPatientPrivacy(ctx, id) : null;
  return (
    <div className="flex flex-col gap-4">
      {privacy?.restricted && <PrivacyRestrictedBanner erased={privacy.erased} />}
      {privacy && (
        <PatientPrivacySection
          patientId={id}
          restricted={privacy.restricted}
          erased={privacy.erased}
          requests={privacy.requests}
          isOwner={hasPerm(ctx.roles, "privacy:decide")}
          currentUserId={ctx.userId}
        />
      )}
      <ConsentTab />
    </div>
  );
}

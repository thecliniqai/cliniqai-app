import { requireServiceContext } from "@/lib/auth/context";
import { getActiveMembership } from "@/lib/auth/tenant";
import { redirectIfTenantLocked, redirectIfUnauthenticated, withPageAuth } from "@/lib/auth/page";
import { hasPerm } from "@/lib/permissions";
import { Alert } from "@/components/ui/alert";
import { readPatientInvoices } from "@/features/patients/profile-service";
import { BillingTab } from "@/components/patients/profile/billing-tab";

/** The record's Billing tab (V2-11 11-02): the patient's bills in one read (billing:view; other roles read a notice, no call). */
async function PatientBillingPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  let read: Awaited<ReturnType<typeof readPatientInvoices>> | null = null;
  try {
    const membership = await getActiveMembership();
    if (hasPerm(membership.roles, "billing:view")) read = await readPatientInvoices(await requireServiceContext("billing:view"), id);
  } catch (err) {
    redirectIfUnauthenticated(err);
    await redirectIfTenantLocked(err);
    throw err;
  }
  if (!read) return <Alert tone="info">Bills are available to the front desk, admins and the owner.</Alert>;
  return <BillingTab rows={read.ok ? read.value : null} error={read.ok ? null : read.error.message} />;
}

export default withPageAuth(PatientBillingPage);

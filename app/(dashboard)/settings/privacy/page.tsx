import { PrivacyRegister } from "@/components/privacy/privacy-register";
import { RetentionCard } from "@/components/privacy/retention-card";
import { Card, CardContent } from "@/components/ui/card";
import { PRIVACY_SETTINGS_TITLE, registerFilterSchema } from "@/features/privacy/schema";
import { getRetentionYears, listRequests } from "@/features/privacy/service";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { hasAnyRole, hasPerm } from "@/lib/permissions";

export const metadata = {
  title: PRIVACY_SETTINGS_TITLE,
  description: "The clinic's register of patient privacy requests and the clinical record retention.",
};

interface PrivacySettingsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The privacy request register and the clinical record retention (V2-13 13-02; P1-11, P1-17, D-1, D-9). Owner and admin; a doctor or receptionist
 * records requests on the patient record and sees a short card here. The register is read on the server from the URL
 * (`?view=open|overdue|decided|all&page=N`, registerFilterSchema), one page at a time; RLS hides a restricted patient's requests from everyone but
 * the owner. Only the owner decides, withdraws a scheduled erasure and sets the retention (`privacy:decide`); the commands check again.
 */
async function PrivacySettingsPage(props: PrivacySettingsPageProps) {
  let ctx;
  try {
    ctx = await requireServiceContext();
  } catch (err) {
    await redirectIfTenantLocked(err);
    throw err;
  }
  if (!hasAnyRole(ctx.roles, ["owner", "admin"]) || !hasPerm(ctx.roles, "privacy:request")) {
    return (
      <Card className="max-w-2xl" data-testid="privacy-settings-denied">
        <CardContent className="p-6">
          <h2 className="text-title-3 font-semibold">{PRIVACY_SETTINGS_TITLE}</h2>
          <p className="mt-1 text-label text-fg-muted">
            Only the owner or an admin can see the clinic&apos;s privacy requests. Record a patient&apos;s request on their record.
          </p>
        </CardContent>
      </Card>
    );
  }

  const params = await props.searchParams;
  const filter = registerFilterSchema.parse({ view: first(params.view), page: first(params.page) });
  const isOwner = hasPerm(ctx.roles, "privacy:decide");
  const [register, years] = await Promise.all([listRequests(ctx, filter), getRetentionYears(ctx)]);

  return (
    <div className="flex max-w-4xl min-w-0 flex-col gap-6 py-2" data-testid="privacy-settings">
      <header className="flex flex-col gap-1">
        <h1 className="text-title-2 font-semibold">{PRIVACY_SETTINGS_TITLE}</h1>
        <p className="text-body-sm text-fg-muted">
          Patients&apos; requests under the Digital Personal Data Protection Act, and how long clinical records are kept.
        </p>
      </header>
      <PrivacyRegister
        rows={register.rows}
        total={register.total}
        overdue={register.overdue}
        filter={filter}
        isOwner={isOwner}
        currentUserId={ctx.userId}
      />
      <RetentionCard years={years} canChange={isOwner} />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(PrivacySettingsPage);

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { requireAccessDestination } from "@/lib/auth/access-page";
import { ONBOARDING_BILLING_PATH } from "@/lib/auth/access-redirect";
import { getSessionClaims } from "@/lib/auth/tenant";
import { AccessFact } from "@/components/subscription/access-page-shell";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { fill } from "@/components/onboarding/steps";
import { readBillingOverview } from "@/features/subscriptions/queries";
import { refreshCheckoutAction } from "@/features/subscriptions/commands";
import { trialFirstChargeAt } from "@/lib/billing/anchor";
import { billingNow } from "@/lib/billing/clock";
import { GST_STATES } from "@/lib/billing/gstin";
import { serverEnv } from "@/lib/env-server";
import { en } from "@/messages/en";
import { OnboardingBilling } from "./onboarding-billing";
import { hasAnyRole, hasRole } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/**
 * `/onboarding/billing` (V2-13b 13B-02; SUB §5.1 steps 3-4, §5.4; AUTH §3.1, §3.3): every member of an `incomplete` clinic lands
 * here. The owner enters the billing profile (owner/admin may edit it), then starts the trial with a mandate checkout. On every load
 * with a stored provider subscription the server fetches it from the provider and applies it (an interrupted checkout, e.g. an iOS
 * standalone return, recovers by itself); a clinic that is no longer incomplete goes to its home.
 * CLQ-13: steps 2-4 of the onboarding shell (the owner); members who are not the owner see the shell without steps. The loader
 * (access rule, refresh, redirect) is unchanged. Prices and dates are the server's (`overview.price`, the IST anchor).
 */
export default async function OnboardingBillingPage() {
  const { membership } = await requireAccessDestination(ONBOARDING_BILLING_PATH);
  const t = en.subscription.onboarding;
  const isOwner = hasRole(membership.roles, "owner");
  const managesBilling = hasAnyRole(membership.roles, ["owner", "admin"]);

  const supabase = await createClient();
  const { data: tenant } = await supabase
    .from("tenants")
    .select("name")
    .eq("id", membership.tenantId)
    .maybeSingle<{ name: string }>();

  let overview = managesBilling ? await readBillingOverview(supabase) : null;
  if (overview?.status === "incomplete" && overview.checkoutPending) {
    const refreshed = await refreshCheckoutAction();
    if (refreshed.ok && refreshed.status !== "incomplete") overview = await readBillingOverview(supabase);
  }
  if (overview && overview.status !== "incomplete") redirect("/today");

  const email = await signedInEmail();

  if (!overview) {
    const m = en.onboarding.member;
    return (
      <OnboardingShell
        step={null}
        testId="onboarding-billing"
        title={managesBilling ? t.title : m.title}
        lead={managesBilling ? t.owner_body : tenant?.name ? fill(m.body, { clinic: tenant.name }) : m.body_no_name}
        signedInAs={email}
      >
        {tenant?.name ? (
          <dl className="mt-6 border-y border-border text-body">
            <AccessFact label={t.clinic}>{tenant.name}</AccessFact>
          </dl>
        ) : null}
      </OnboardingShell>
    );
  }

  const now = billingNow();
  const trialDays = overview.price?.trialDays ?? 14;
  const firstCharge = trialFirstChargeAt(now, trialDays);
  return (
    <OnboardingBilling
      isOwner={isOwner}
      provider={serverEnv().BILLING_PROVIDER === "fake" ? "fake" : "razorpay"}
      states={GST_STATES}
      profile={overview.profile}
      basePaise={overview.price?.basePaise ?? null}
      chargePaise={overview.price?.chargePaise ?? null}
      trialDays={trialDays}
      trialEligible={overview.trialEligible}
      todayIso={now.toISOString()}
      firstChargeIso={firstCharge.toISOString()}
      checkoutPending={overview.checkoutPending}
      signupOpen={overview.signupOpen}
      tenantName={tenant?.name ?? null}
      signedInAs={email}
    />
  );
}

/** The signed-in user's own email for "Signed in as" (verified claims; null when absent). */
async function signedInEmail(): Promise<string | null> {
  try {
    return (await getSessionClaims()).email;
  } catch {
    return null;
  }
}

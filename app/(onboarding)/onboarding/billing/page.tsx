import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { requireAccessDestination } from "@/lib/auth/access-page";
import { ONBOARDING_BILLING_PATH } from "@/lib/auth/access-redirect";
import { AccessFact, AccessPageShell } from "@/components/subscription/access-page-shell";
import { readBillingOverview } from "@/features/subscriptions/queries";
import { refreshCheckoutAction } from "@/features/subscriptions/commands";
import { trialFirstChargeAt } from "@/lib/billing/anchor";
import { billingNow } from "@/lib/billing/clock";
import { GST_STATES } from "@/lib/billing/gstin";
import { serverEnv } from "@/lib/env-server";
import { en } from "@/messages/en";
import { OnboardingBilling } from "./onboarding-billing";

export const dynamic = "force-dynamic";

/**
 * `/onboarding/billing` (V2-13b 13B-02; SUB §5.1 steps 3-4, §5.4; AUTH §3.1, §3.3): every member of an `incomplete` clinic lands
 * here. The owner enters the billing profile (owner/admin may edit it), then starts the trial with a mandate checkout. On every load
 * with a stored provider subscription the server fetches it from the provider and applies it (an interrupted checkout, e.g. an iOS
 * standalone return, recovers by itself); a clinic that is no longer incomplete goes to its home.
 */
export default async function OnboardingBillingPage() {
  const { membership } = await requireAccessDestination(ONBOARDING_BILLING_PATH);
  const t = en.subscription.onboarding;
  const isOwner = membership.role === "owner";
  const managesBilling = isOwner || membership.role === "admin";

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

  if (!overview) {
    return (
      <AccessPageShell testId="onboarding-billing" title={t.title}>
        <p>{managesBilling ? t.owner_body : t.staff_body}</p>
        {tenant?.name ? (
          <dl>
            <AccessFact label={t.clinic}>{tenant.name}</AccessFact>
          </dl>
        ) : null}
      </AccessPageShell>
    );
  }

  const firstCharge = trialFirstChargeAt(billingNow(), overview.price?.trialDays ?? 14);
  return (
    <AccessPageShell testId="onboarding-billing" title={t.title}>
      {tenant?.name ? (
        <dl>
          <AccessFact label={t.clinic}>{tenant.name}</AccessFact>
        </dl>
      ) : null}
      <OnboardingBilling
        isOwner={isOwner}
        provider={serverEnv().BILLING_PROVIDER === "fake" ? "fake" : "razorpay"}
        states={GST_STATES}
        profile={overview.profile}
        chargePaise={overview.price?.chargePaise ?? null}
        trialEligible={overview.trialEligible}
        firstChargeIso={firstCharge.toISOString()}
        checkoutPending={overview.checkoutPending}
        signupOpen={overview.signupOpen}
      />
    </AccessPageShell>
  );
}

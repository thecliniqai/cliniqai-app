import Link from "next/link";
import { CLINIC_SWITCH_MESSAGES, hasActiveMembership } from "@/features/clinics/switch";
import { NewClinicForm } from "./new-clinic-form";
import { createClient } from "@/lib/supabase/server";
import { getSessionClaims } from "@/lib/auth/tenant";
import { OnboardingShell } from "@/components/onboarding/onboarding-shell";
import { BUTTON_BASE, BUTTON_INTERACTIVE, BUTTON_SIZE, BUTTON_VARIANT, FOCUS_RING, TRANSITION } from "@/lib/ui/variants";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";

/**
 * `/clinic/new` (onboarding). A user who already has an active membership does not set up another clinic here (V2-08 08-05, R-17):
 * the page says so with a fixed text and points to Today (the clinic switcher is in the menu; an invitation is the way into a
 * second clinic). A UX guard; `createClinic` refuses the same case. A signed-out visitor (the proxy sends them to sign-in before
 * this runs) and a user without a clinic see the form, as before.
 * CLQ-13: every variant renders in the onboarding shell; the form is step 1 of 4 (the refusals have no progress). The greeting and
 * "Signed in as" read the signed-in user's own name and email from the verified session (nothing else; omitted when absent).
 */
export default async function NewClinicPage() {
  const me = await signedInUser();
  if (await hasActiveMembership()) {
    return (
      <OnboardingShell
        step={null}
        testId="clinic-new-refused"
        rootData={{ "data-clinic-new-refused": "" }}
        title={en.onboarding.clinic.already_title}
        lead={CLINIC_SWITCH_MESSAGES.ALREADY_MEMBER}
        signedInAs={me.email}
      >
        <Link href="/today" className={cn(BUTTON_BASE, TRANSITION, FOCUS_RING, BUTTON_SIZE.md, BUTTON_VARIANT.primary, BUTTON_INTERACTIVE.primary, "mt-6 w-full min-h-control sm:w-auto")}>
          {en.onboarding.clinic.go_today}
        </Link>
      </OnboardingShell>
    );
  }
  // V2-13b 13B-02 (D-8, AUTH §3.3): a removed user, or an owner who already used a trial, gets the neutral page, never the form.
  const supabase = await createClient();
  const { data: verdict } = await supabase.rpc("my_clinic_creation_eligibility");
  if (verdict === "not_allowed" || verdict === "email_unverified") {
    return (
      <OnboardingShell
        step={null}
        testId="clinic-new-not-member"
        title={en.subscription.not_member.title}
        lead={en.subscription.not_member.body}
        signedInAs={me.email}
      />
    );
  }
  return <NewClinicForm fullName={me.fullName} email={me.email} />;
}

/** The signed-in user's own name (typed at signup, `user_metadata.full_name`) and email; nulls when the session has none. */
async function signedInUser(): Promise<{ fullName: string | null; email: string | null }> {
  try {
    const claims = await getSessionClaims();
    const name = claims.userMetadata.full_name;
    return { fullName: typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 80) : null, email: claims.email };
  } catch {
    return { fullName: null, email: null };
  }
}

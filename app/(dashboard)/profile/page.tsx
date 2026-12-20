import { getMyProfile } from "@/features/settings/actions";
import { UserProfileForm } from "@/components/profile/user-profile-form";
import { ChangePasswordForm } from "@/components/profile/change-password-form";
import { AppEntries } from "@/components/profile/app-entries";
import { withPageAuth } from "@/lib/auth/page";
import { getMySignatureState } from "@/features/signatures/queries";
import { MySignatureCard } from "@/components/signatures/my-signature-card";
import Link from "next/link";

export const metadata = {
  title: "My Profile",
  description: "Manage your personal information and clinical practice credentials",
};

async function ProfilePage() {
  const [{ user, membership, tenant, enabledSpecialties }, signature] = await Promise.all([getMyProfile(), getMySignatureState()]);

  return (
    <div className="space-y-6 max-w-3xl">
      {/* Header */}
      <div className="pb-2 border-b border-border">
        <h1 className="text-title-1 text-fg">
          My Profile &amp; Clinical Credentials
        </h1>
        <p className="text-body-sm text-fg-muted mt-0.5">
          Manage your account identity, mobile number, medical council registration, and degrees.
        </p>
      </div>

      {/* V2-11 11-04: two-step sign-in, the sign-in email, last sign-in and "Sign out of all devices". */}
      <Link href="/profile/security" className="inline-flex text-body-sm font-semibold text-accent hover:underline" data-security-link="">
        Sign-in and security
      </Link>

      <UserProfileForm
        user={user}
        membership={membership}
        clinicName={tenant.name}
        enabledSpecialties={enabledSpecialties}
      />

      {/* CLQ-32: the doctor's own signature (doctors only: no state for anyone else). */}
      {signature && <MySignatureCard initial={signature} />}

      {/* 03-12a (AUTH-04b): change password; FT-05 and other-device sign-out run in the server action. */}
      <ChangePasswordForm email={user.email} />

      {/* V2-11 11-05 (PWA_STRATEGY :473): "Install app" and "Check for updates" on this device. */}
      <AppEntries />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(ProfilePage);

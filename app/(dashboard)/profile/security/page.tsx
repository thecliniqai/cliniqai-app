import { resolveServiceContext } from "@/lib/auth/context";
import { withPageAuth } from "@/lib/auth/page";
import { readSecurityPage } from "@/features/auth/security";
import { SecurityView } from "@/components/profile/security/security-view";
import { Alert } from "@/components/ui/alert";

export const metadata = { title: "Sign-in and security" };

/**
 * V2-11 11-04 (AUTH-08 clinic side, AUTH-09; AUTH_REDESIGN §3.6, §3.7, §4.6): Profile > Security. Two-step sign-in (TOTP
 * enrol with QR and code; turning it off asks for a fresh code), the owner's sign-in email change (codes to both addresses),
 * the last sign-in and "Sign out of all devices". One database call after the session (`my_account_security`).
 */
async function SecurityPage() {
  const resolved = await resolveServiceContext(undefined, "billing");
  if (!resolved.ok) {
    return (
      <Alert tone="danger" live="alert">
        {resolved.error}
      </Alert>
    );
  }
  const data = await readSecurityPage(resolved.ctx);
  return <SecurityView initial={data} />;
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(SecurityPage);

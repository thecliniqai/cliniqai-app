import type { Metadata } from "next";
import { PlatformIdleSignOut } from "@/features/platform/idle-guard";

/**
 * V2-13c 13C-06a (adv M3): where a portal session that was idle for 30 minutes lands (server-side rule, `platform.touch_session`). Outside
 * the portal's layout (which would refuse the idle session again); it ends this device's session and goes to sign-in.
 */
export const metadata: Metadata = { title: "Signed out", robots: { index: false, follow: false } };

export default function PlatformSignedOutPage() {
  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-10">
      <p role="status">You were signed out after 30 minutes without activity.</p>
      <PlatformIdleSignOut />
    </main>
  );
}

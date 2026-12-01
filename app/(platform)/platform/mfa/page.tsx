import { redirect } from "next/navigation";
import { PLATFORM_HOME, portalReady, requirePlatformAdmin } from "@/features/platform/guard";
import { PlatformMfaPanel } from "@/features/platform/mfa-panel";
import { en } from "@/messages/en";
import { PlatformSignOut } from "@/features/platform/sign-out-button";

/**
 * V2-13c 13C-01 (AUTH §4.6 platform side, D-3): `/platform/mfa`, the only portal page an admin reaches before aal2 with two
 * verified factors. Non-admins get the outer layout's 404.
 */
export default async function PlatformMfaPage() {
  const who = await requirePlatformAdmin();
  if (portalReady(who)) redirect(PLATFORM_HOME);
  const t = en.platform.mfa;
  return (
    <main id="main" className="mx-auto max-w-lg space-y-4 px-4 py-10">
      <h1 className="text-title-1 font-semibold">{t.title}</h1>
      <p>{t.intro}</p>
      <PlatformMfaPanel aal={who.aal} verifiedFactors={who.verifiedFactors} />
      {/* 13C-06a (iso M-6): an admin on the wrong account, or without the phone, can leave the page. */}
      <PlatformSignOut />
    </main>
  );
}

import type { Metadata } from "next";
import { requirePlatformAdmin } from "@/features/platform/guard";
import { PlatformIdleGuard } from "@/features/platform/idle-guard";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-01 (SUB §9.1/§9.2; D-1): the platform portal's outer layout. Same app, its own route group: `noindex`, no
 * caching (the proxy marks every signed-in page `private, no-store`), its own 30-minute idle sign-out. A signed-in user who
 * is not an active platform admin gets a 404 here; the inner `(portal)` layout then requires aal2 and two TOTP factors.
 */
export const metadata: Metadata = {
  title: "Platform",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
};

export default async function PlatformLayout({ children }: { children: React.ReactNode }) {
  const who = await requirePlatformAdmin();
  return (
    <div className="min-h-dvh bg-canvas text-fg" data-platform-portal>
      <PlatformIdleGuard email={who.email ?? ""} />
      {children}
    </div>
  );
}

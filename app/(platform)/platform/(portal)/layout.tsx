import Link from "next/link";
import { requirePlatformPortal } from "@/features/platform/guard";
import { PlatformSignOut } from "@/features/platform/sign-out-button";
import { en } from "@/messages/en";

/**
 * V2-13c 13C-01 (D-3, AUTH §4.6): every portal screen needs an aal2 session and two verified TOTP factors; anything less goes
 * to `/platform/mfa`. Pages call `requirePlatformPortal` again (a client navigation does not re-run the layout); the
 * `platform.*` RPCs check the admin row and aal2 in the database whatever the page does.
 */
export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  await requirePlatformPortal();
  const t = en.platform;
  return (
    <>
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <span className="font-semibold">{t.title}</span>
          <nav aria-label={t.nav_label} className="flex flex-wrap gap-4 text-body-sm">
            {t.nav.map((item) => (
              <Link key={item.href} href={item.href} className="underline-offset-4 hover:underline">
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto">
            <PlatformSignOut />
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto max-w-7xl px-4 py-6">
        {children}
      </main>
    </>
  );
}

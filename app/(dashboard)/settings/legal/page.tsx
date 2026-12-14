import Link from "next/link";
import { withPageAuth } from "@/lib/auth/page";
import { formatLegalDate, LEGAL_ENTITY, LEGAL_LAST_UPDATED, LEGAL_PAGES } from "@/lib/legal/business";

export const metadata = {
  title: "Legal",
  description: "The Terms of Service, Privacy Policy, Refund & Cancellation, Shipping & Delivery and Contact pages.",
};

/**
 * CLQ-24: Settings → Legal. Links to the public legal pages (`/legal/**`, signed out by design). Reads no clinic or patient data, so
 * every member may open it: owners and admins from the Settings tab bar, every role from the account menu (Legal). The dashboard
 * layout's session and membership checks still apply.
 */
async function LegalSettingsPage() {
  return (
    <div className="flex max-w-2xl flex-col gap-4 py-2" data-testid="settings-legal">
      <header className="flex flex-col gap-1">
        <h1 className="text-title-2 font-semibold">Legal</h1>
        <p className="text-body-sm text-fg-muted">
          The terms and policies for this service, operated by {LEGAL_ENTITY}. Last updated {formatLegalDate(LEGAL_LAST_UPDATED)}.
        </p>
      </header>
      <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-surface">
        {LEGAL_PAGES.map((p) => (
          <li key={p.href}>
            <Link
              href={p.href}
              className="flex min-h-12 items-center px-4 text-body font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {p.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default withPageAuth(LegalSettingsPage);

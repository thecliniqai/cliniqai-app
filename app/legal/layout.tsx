import type { ReactNode } from "react";
import Link from "next/link";
import { BrandMark } from "@/components/brand/brand-mark";
import { LegalLinks } from "@/components/legal/legal-links";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { LEGAL_ENTITY } from "@/lib/legal/business";

/**
 * CLQ-24 (PO decision D2, 2026-12-14; roadmap SUB-10): the public legal pages, `/legal/**`. Signed out by design (the `/legal`
 * prefix in lib/auth/public-paths.ts): Razorpay KYC checks that they exist and are publicly reachable. They read no request data,
 * no session and no clinic; the proxy's page security headers and nonce CSP apply as on every page.
 *
 * Paper layout (DESIGN_SYSTEM §1.2): a white header with the brand and "Sign in", one readable column, the legal links and the
 * operator's name in the footer.
 */
export default function LegalLayout({ children }: { children: ReactNode }) {
  const linkClass =
    "rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 inline-flex min-h-11 items-center";
  return (
    <div className="min-h-app flex flex-col bg-canvas text-fg">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-4 px-4 py-2 sm:px-6">
          <Link href="/legal" className={`${linkClass} gap-2.5`}>
            <BrandMark size={32} decorative />
            <span className="font-display text-title-3 text-fg">{PRODUCT_NAME}</span>
          </Link>
          <Link href="/login" className={`${linkClass} text-body-sm font-semibold text-accent hover:underline`}>
            Sign in
          </Link>
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6 sm:py-10">{children}</main>
      <footer className="border-t border-border bg-surface">
        <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-1 px-4 py-4 sm:px-6">
          <LegalLinks />
          <p className="text-label text-fg-muted text-center">
            {PRODUCT_NAME} is operated by {LEGAL_ENTITY}.
          </p>
        </div>
      </footer>
    </div>
  );
}

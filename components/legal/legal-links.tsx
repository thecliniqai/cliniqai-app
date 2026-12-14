import Link from "next/link";
import { LEGAL_PAGES } from "@/lib/legal/business";
import { cn } from "@/lib/utils";

/**
 * CLQ-24: the links to the public legal pages (Terms, Privacy, Refunds, Shipping, Contact), for the footer of the signed-out pages
 * (sign in, sign up, password reset, invitation) and of the legal pages themselves. A labelled `nav`; each link is a 44 px target
 * (DESIGN_SYSTEM §8) and the row wraps at 320 px. Works in Server and Client Components.
 */
export function LegalLinks({ className }: { className?: string }) {
  return (
    <nav aria-label="Legal" className={className} data-testid="legal-links">
      <ul className="flex flex-wrap items-center justify-center gap-x-4">
        {LEGAL_PAGES.map((p) => (
          <li key={p.href}>
            <Link
              href={p.href}
              className={cn(
                "inline-flex min-h-11 items-center text-label text-fg-muted underline-offset-2 hover:text-fg hover:underline",
                "rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              )}
            >
              {p.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { claimBillingReload, clearBillingReload, documentNeedsBillingReload } from "@/lib/security/billing-document";
import { isBillingPage } from "@/lib/security/headers";

/** The URL this document was loaded on (after redirects); null where Navigation Timing is unavailable. */
function documentUrl(): string | null {
  try {
    const entry = performance.getEntriesByType("navigation")[0];
    return entry?.name ?? null;
  } catch {
    return null;
  }
}

/** Paths this page load already reloaded (the fallback when sessionStorage is unavailable). */
const reloadedThisPageLoad = new Set<string>();
const tabStorage = () => (typeof window === "undefined" ? null : window.sessionStorage);

/**
 * The client backstop of `lib/security/billing-document.ts`: a billing page shown in a document loaded on a non-billing
 * page (so without Razorpay in its CSP, COOP and Permissions-Policy) reloads once, and the reloaded document carries the
 * billing headers. The proxy normally turns such a navigation into a full page load before this ever renders.
 */
export function BillingDocumentGuard() {
  const pathname = usePathname();
  useEffect(() => {
    if (!documentNeedsBillingReload(pathname, documentUrl())) {
      if (isBillingPage(pathname)) clearBillingReload(tabStorage);
      return;
    }
    if (!claimBillingReload(pathname, tabStorage, reloadedThisPageLoad)) return;
    // The router has normally already written the new URL to history; if not, load the billing path itself.
    window.location.replace(window.location.pathname === pathname ? window.location.href : pathname);
  }, [pathname]);
  return null;
}

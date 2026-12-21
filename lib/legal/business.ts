/**
 * CLQ-24 (PO decision D2, 2026-12-14; roadmap SUB-10): the business facts the public legal pages show. Plain constants, no
 * request data, safe in Server and Client Components. The copy is Claude-drafted for the PO's approval (PO-12: no counsel).
 *
 * Placeholders the PO must settle before Razorpay KYC (listed in the CLQ-24 PR):
 * - `SUPPORT_EMAIL` and `GRIEVANCE_EMAIL`: aliases the PO creates (the grievance alias forwards to the Grievance Officer; his
 *   personal address is never published).
 * - `SUPPORT_PHONE`: supplied by the PO on 2026-12-19. If set back to null, the pages show "to be added" (never an invented number).
 *
 * The pages also state values that are platform settings (SUB §4, R2): the ₹1,499 + GST price, the 14-day trial, the 4/7-day
 * grace, the 30-day lock window, the 180-day purge horizon (000084 seeds) and the retention schedule (DATA_HANDLING §5). A change
 * to `plans`, `plan_prices`, `platform_settings` or the retention registry needs the matching copy change here and in
 * `app/legal/**`, and a new `LEGAL_LAST_UPDATED`.
 */
import { formatClinicDate } from "@/lib/datetime/format";

/** The legal entity that operates the product. */
export const LEGAL_ENTITY = "Samar AI Solutions Private Limited";

/** The registered office, one line per array entry (rendered as an address block). */
export const REGISTERED_ADDRESS: readonly string[] = [
  "190/191, A3-703, Sucasa Complex",
  "Datta Mandir Road, Wakad",
  "Pune 411057, Maharashtra, India",
];

/** Support and billing questions. Placeholder alias: the PO creates it. */
export const SUPPORT_EMAIL = "support@thecliniqai.com";

/** DPDP Act 2023 / IT Rules grievances. Placeholder alias that forwards to the Grievance Officer: the PO creates it. */
export const GRIEVANCE_EMAIL = "grievance@thecliniqai.com";

/** The Grievance Officer (name only: no personal contact details are published). */
export const GRIEVANCE_OFFICER = "Amol Karkhanis";

/** The support phone number, E.164-style display ("+91 …"). Null until the PO supplies it. */
export const SUPPORT_PHONE: string | null = "+91 79725 79897";

/** Shown wherever the phone number goes while `SUPPORT_PHONE` is null. */
export const PHONE_PLACEHOLDER = "To be added";

/**
 * The one "Last updated" date of every legal page (ISO date, IST). Changing any page's wording means changing this date. The
 * signup form stores it as the accepted Terms version (`features/auth/signup-flows.ts` TERMS_VERSION).
 */
export const LEGAL_LAST_UPDATED = "2026-12-14";

/** `2026-12-14` → `14 Dec 2026` (DESIGN_SYSTEM §5 display date). */
export function formatLegalDate(isoDate: string): string {
  return formatClinicDate(isoDate);
}

/** The public legal pages, in footer order. Every path sits under the `/legal` public prefix (lib/auth/public-paths.ts). */
export const LEGAL_PAGES = [
  { href: "/legal/terms", label: "Terms of Service" },
  { href: "/legal/privacy", label: "Privacy Policy" },
  { href: "/legal/refunds", label: "Refund & Cancellation" },
  { href: "/legal/shipping", label: "Shipping & Delivery" },
  { href: "/legal/contact", label: "Contact us" },
] as const;

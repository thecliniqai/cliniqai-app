import type { Metadata } from "next";
import Link from "next/link";
import { LegalDoc, P } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { LEGAL_ENTITY, LEGAL_PAGES } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Legal",
  description: `Terms, privacy, refunds, delivery and contact details for ${PRODUCT_NAME}.`,
};

/** CLQ-24: `/legal`, the index of the public legal pages (linked from the brand in the legal header and from Settings → Legal). */
export default function LegalIndexPage() {
  return (
    <LegalDoc title="Legal">
      <P>
        {PRODUCT_NAME} is a clinic management service operated by {LEGAL_ENTITY}. These pages explain the terms of the service, how
        we handle personal data, how billing, cancellation and refunds work, and how to reach us.
      </P>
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
    </LegalDoc>
  );
}

import type { Metadata } from "next";
import Link from "next/link";
import { Email, LegalDoc, LegalSection, P } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { SUPPORT_EMAIL } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Shipping & Delivery Policy",
  description: `${PRODUCT_NAME} is an online service: nothing is shipped.`,
};

const linkClass = "font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/** CLQ-24: `/legal/shipping` (Razorpay asks for a shipping/delivery page; the service is digital, nothing is shipped). */
export default function ShippingPage() {
  return (
    <LegalDoc title="Shipping & Delivery Policy">
      <LegalSection id="digital" title="1. A digital service, no physical goods">
        <P>
          {PRODUCT_NAME} is online software delivered over the internet. We do not sell or ship any physical goods, so there are no
          shipping charges and no delivery address is needed.
        </P>
      </LegalSection>

      <LegalSection id="delivery" title="2. How you get access">
        <P>
          Access starts online as soon as you create your account, verify your email address and set up AutoPay. You use the service in
          a web browser, or install it on your phone, tablet or computer from the browser. Confirmation and billing emails are sent to the
          clinic owner&apos;s email address.
        </P>
      </LegalSection>

      <LegalSection id="problems" title="3. If you cannot get access">
        <P>
          Write to <Email address={SUPPORT_EMAIL} /> and we will help. Cancellations and refunds are covered by our{" "}
          <Link href="/legal/refunds" className={linkClass}>Refund &amp; Cancellation Policy</Link>.
        </P>
      </LegalSection>
    </LegalDoc>
  );
}

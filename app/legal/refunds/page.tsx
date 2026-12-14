import type { Metadata } from "next";
import Link from "next/link";
import { Email, LegalDoc, LegalSection, List, P } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { SUPPORT_EMAIL } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Refund & Cancellation Policy",
  description: `How cancelling a ${PRODUCT_NAME} subscription works and when we give refunds.`,
};

const linkClass = "font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/**
 * CLQ-24: `/legal/refunds`. SUB R5 (cancel at any time, access to the end of the paid period, no pro-rata refund), §5.3 (cancel
 * during the trial), §6.3 (a charge that raced a cancellation is refunded automatically), §14.7 (refunds: admin exception path,
 * original method, 6-month provider limit, credit note) and §14.8 (refunds are the exception).
 */
export default function RefundsPage() {
  return (
    <LegalDoc
      title="Refund & Cancellation Policy"
      summary={
        <p>
          You can cancel {PRODUCT_NAME} at any time. Payments are not refunded for a month you have started, but we refund payments taken
          by mistake.
        </p>
      }
    >
      <LegalSection id="how" title="1. How to cancel">
        <P>
          The clinic owner cancels in the app: Settings → Plan &amp; billing → Cancel subscription. You do not need to contact us. Cancelling the
          AutoPay mandate from your UPI app or bank also cancels the subscription.
        </P>
      </LegalSection>

      <LegalSection id="trial" title="2. Cancelling during the free trial">
        <P>
          If you cancel during the 14-day trial, you are not charged anything. You keep access until the trial ends. The ₹5 authorisation
          charge taken through Razorpay when you set up AutoPay is refunded automatically.
        </P>
      </LegalSection>

      <LegalSection id="paid" title="3. Cancelling a paid subscription">
        <List>
          <li>No further payments are taken after you cancel.</li>
          <li>You keep access until the end of the month you have already paid for. Then access ends and your data is kept as described in section 7 of our <Link href="/legal/terms" className={linkClass}>Terms of Service</Link>.</li>
          <li>We do not refund the rest of a month you have started, and we do not give partial or pro-rata refunds.</li>
          <li>You can undo the cancellation before access ends, and you can renew later.</li>
        </List>
      </LegalSection>

      <LegalSection id="refunds" title="4. When we give refunds">
        <P>We give a full refund of a payment that was taken by mistake, for example:</P>
        <List>
          <li>you were charged twice for the same month;</li>
          <li>a payment was taken after your cancellation had taken effect (we refund this automatically);</li>
          <li>a valid offer code you used was not applied to the payment.</li>
        </List>
        <P>
          If you think you were charged in error, write to <Email address={SUPPORT_EMAIL} /> from the clinic owner&apos;s email address,
          with the clinic name and the date and amount of the payment. We will look into every request.
        </P>
      </LegalSection>

      <LegalSection id="process" title="5. How refunds are paid">
        <List>
          <li>Refunds go back to the payment method you paid with (your UPI account or card), through our payment partner Razorpay.</li>
          <li>Once we start a refund, it usually reaches you in 5 to 7 working days, depending on your bank.</li>
          <li>Our payment partner can refund only payments made in the last 6 months. For an older payment, we arrange the refund another way.</li>
          <li>For a refunded payment we issue a GST credit note against the original invoice.</li>
        </List>
      </LegalSection>

      <LegalSection id="contact" title="6. Questions">
        <P>
          Write to <Email address={SUPPORT_EMAIL} />. Our address and other details are on the{" "}
          <Link href="/legal/contact" className={linkClass}>Contact us</Link> page.
        </P>
      </LegalSection>
    </LegalDoc>
  );
}

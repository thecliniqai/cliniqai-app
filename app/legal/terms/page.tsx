import type { Metadata } from "next";
import Link from "next/link";
import { Email, LegalDoc, LegalSection, List, P } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { GRIEVANCE_EMAIL, LEGAL_ENTITY, SUPPORT_EMAIL } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: `The terms for using ${PRODUCT_NAME}, the clinic management service operated by ${LEGAL_ENTITY}.`,
};

const linkClass = "font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/**
 * CLQ-24: `/legal/terms`. Accurate to SUBSCRIPTIONS_AND_PLANS (trial with mandate §5, lifecycle §6, refunds §14.7-14.8), the V2-13c
 * lifecycle (export, archive, purge, owner deletion) and AI_STRATEGY (preview, owner opt-in). Claude-drafted; the PO approves.
 */
export default function TermsPage() {
  return (
    <LegalDoc
      title="Terms of Service"
      summary={
        <p>
          These terms are an agreement between {LEGAL_ENTITY} (&quot;we&quot;, &quot;us&quot;) and the clinic that signs up for{" "}
          {PRODUCT_NAME} (&quot;you&quot;, &quot;the clinic&quot;). By creating an account or using the service you accept them.
        </p>
      }
    >
      <LegalSection id="service" title="1. The service">
        <P>
          {PRODUCT_NAME} is online software for running a clinic: appointments, patient records, consultations and prescriptions,
          billing, documents, reminders and related tools. It is delivered over the internet as a web app that can be installed on a
          phone, tablet or computer. Nothing is shipped to you.
        </P>
        <P>
          The service is for clinics and medical practitioners in India. The person who signs up must be at least 18 years old and
          authorised to accept these terms for the clinic.
        </P>
      </LegalSection>

      <LegalSection id="accounts" title="2. Accounts and staff">
        <List>
          <li>The person who signs up becomes the clinic owner. The owner invites staff (admins, doctors, receptionists, nurses) and decides their roles.</li>
          <li>You are responsible for everything done through your clinic&apos;s accounts, for keeping passwords secret, and for removing staff who leave.</li>
          <li>We recommend that owners and admins turn on two-step sign-in with an authenticator app.</li>
          <li>Tell us at once at <Email address={SUPPORT_EMAIL} /> if you think an account has been misused.</li>
        </List>
      </LegalSection>

      <LegalSection id="trial" title="3. Free trial and AutoPay">
        <List>
          <li>Each new clinic gets a 14-day free trial of the Standard plan. One free trial is allowed per clinic and per owner account; a later clinic started by the same owner begins its paid plan at once.</li>
          <li>To start the trial, the owner sets up an AutoPay mandate with UPI AutoPay or a card. A ₹5 authorisation charge is taken through Razorpay and refunded automatically.</li>
          <li>Nothing is charged during the trial, apart from the refunded ₹5 authorisation. Unless you cancel first, the first monthly payment is taken on day 15 (the day you sign up is day 1). We remind you by email before the first payment.</li>
        </List>
      </LegalSection>

      <LegalSection id="price" title="4. Price, billing and taxes">
        <List>
          <li>The Standard plan costs ₹1,499 per clinic per month plus GST. At the current GST rate of 18% the monthly payment is ₹1,768.82.</li>
          <li>Payment is taken automatically every month on the same date through your AutoPay mandate, via our payment partner Razorpay. We issue a GST tax invoice for each payment.</li>
          <li>Prices do not include GST; GST is charged at the rate the law sets. If the GST rate changes, we will ask the owner to approve a new AutoPay mandate for the new amount.</li>
          <li>
            If we change the price, existing subscriptions keep their price until the owner approves a new AutoPay mandate for the new
            price. We will tell you before any change applies to you.
          </li>
          <li>Offer and coupon codes apply only as described with the code, one per subscription. They cannot be combined or exchanged for cash.</li>
          <li>AI features are a free preview during the trial and are not sold as a paid product at present.</li>
        </List>
      </LegalSection>

      <LegalSection id="failed" title="5. Failed payments">
        <P>
          If a payment fails, the payment provider retries it. Your access continues for a short grace period: currently up to 4 days
          after a failed first payment and up to 7 days after a failed renewal, or until the provider stops retrying, whichever comes
          first. The owner can change the payment method from Settings → Plan &amp; billing. If no payment succeeds in that time,
          access is paused as described in section 7.
        </P>
      </LegalSection>

      <LegalSection id="cancel" title="6. Cancellation">
        <List>
          <li>The owner can cancel at any time in Settings → Plan &amp; billing.</li>
          <li>If you cancel during the trial, you are not charged and access continues until the trial ends.</li>
          <li>If you cancel a paid plan, no further payments are taken and access continues until the end of the month you have paid for. There is no refund for the rest of that month.</li>
          <li>You can undo a cancellation before access ends. Cancelling AutoPay from your UPI app or bank counts as cancelling.</li>
          <li>
            Refunds are covered by our <Link href="/legal/refunds" className={linkClass}>Refund &amp; Cancellation Policy</Link>.
          </li>
        </List>
      </LegalSection>

      <LegalSection id="end" title="7. When access ends, archive and deletion">
        <P>When a subscription ends (after a cancellation, or when a failed payment is not fixed in time):</P>
        <List>
          <li>Access stops at once. Signed-in users see only the billing page; the owner can renew, download the clinic&apos;s data or manage the account. Links shared with patients stop working (a prescription&apos;s verification link shows only that the prescription is genuine).</li>
          <li>The clinic&apos;s data is kept unchanged for 30 days. Renewing in that time restores everything at once.</li>
          <li>After 30 days the clinic is archived. Message history, AI usage logs and similar working data are deleted; the records themselves are kept, locked. The owner can still download the data or renew, which restores the records.</li>
          <li>180 days after access ended, the clinic&apos;s data and files are permanently deleted. We email the owner before archiving (7 days and 1 day before) and before deletion (30, 7 and 1 days before), and issue a deletion certificate.</li>
          <li>The owner can also ask for the clinic to be deleted from Settings → Plan &amp; billing. Access ends at once and working data such as message history is deleted; the records are permanently deleted no earlier than 7 days later. The request can be withdrawn during those 7 days.</li>
          <li>Deleted data can remain in our encrypted backups for up to 30 days before it is overwritten.</li>
        </List>
        <P>
          We keep our own billing records (invoices, payments, refunds) and security logs for the periods the law requires, even after a
          clinic&apos;s data is deleted. These records contain no patient data.
        </P>
      </LegalSection>

      <LegalSection id="data" title="8. Your data and your responsibilities">
        <List>
          <li>The clinic owns the patient records it enters. Under the Digital Personal Data Protection Act, 2023 the clinic is the data fiduciary for its patients&apos; data, and we process that data on the clinic&apos;s behalf, only to provide the service. Our <Link href="/legal/privacy" className={linkClass}>Privacy Policy</Link> explains how.</li>
          <li>The owner can download a full export of the clinic&apos;s data (records and files) from the app at any time while the clinic has an account, including while it is paused or archived.</li>
          <li>You are responsible for keeping medical and billing records for as long as the law requires you to. If your subscription ends, download your data before it is deleted.</li>
          <li>You are responsible for giving patients the notices the law requires, for recording their consent (for example to appointment reminders on WhatsApp or SMS) and for acting on their requests about their data. The app has tools to help.</li>
          <li>Enter only accurate information, and only information you are allowed to collect.</li>
        </List>
      </LegalSection>

      <LegalSection id="clinical" title="9. Clinical responsibility and AI features">
        <List>
          <li>{PRODUCT_NAME} is a record-keeping and practice management tool. It does not diagnose, treat or give medical advice. Suggestions such as search results, favourites and drafts are aids; the doctor is responsible for every clinical decision and for the content of the record.</li>
          <li>AI features (such as the AI Scribe) are a preview. They are off until the owner turns them on and accepts the separate AI terms shown in Settings. AI drafts can be wrong and must be reviewed before saving. A preview may change or stop at any time.</li>
        </List>
      </LegalSection>

      <LegalSection id="use" title="10. Acceptable use">
        <P>You must not:</P>
        <List>
          <li>use the service against the law, or to store data you have no right to hold;</li>
          <li>try to reach another clinic&apos;s data, test or break our security, or get around plan limits;</li>
          <li>overload the service, scrape it, or copy, resell or reverse-engineer it;</li>
          <li>send messages to patients who have not agreed to receive them, or send spam through the service.</li>
        </List>
        <P>
          We may suspend an account that breaks these rules or puts other clinics or patients at risk. Where we can, we will tell you
          first and give you a chance to fix the problem.
        </P>
      </LegalSection>

      <LegalSection id="third" title="11. Third-party services">
        <P>
          Some parts of the service rely on other providers, for example Razorpay for payments, MSG91 and WhatsApp for patient messages,
          and the hosting and email providers listed in our Privacy Policy. Their own terms may also apply to you (for example your
          bank&apos;s or UPI app&apos;s terms for AutoPay).
        </P>
      </LegalSection>

      <LegalSection id="availability" title="12. Availability and changes to the service">
        <P>
          We work to keep the service available and your data safe, but we do not promise that it will be uninterrupted or free of
          errors. We may need maintenance windows, and features may change as the product develops. We will tell you in advance about
          changes that significantly reduce what your plan includes.
        </P>
      </LegalSection>

      <LegalSection id="ip" title="13. Intellectual property">
        <P>
          The software, design and brand of {PRODUCT_NAME} belong to {LEGAL_ENTITY}. Your subscription gives your clinic a
          non-exclusive, non-transferable right to use the service while it is active. Your data stays yours.
        </P>
      </LegalSection>

      <LegalSection id="liability" title="14. Liability">
        <List>
          <li>The service is provided &quot;as is&quot;. To the extent the law allows, we give no warranties beyond those in these terms.</li>
          <li>We are not liable for indirect or consequential loss, such as loss of profit or business, or for clinical decisions made using the service.</li>
          <li>To the extent the law allows, our total liability for any claim about the service is limited to the amount you paid us in the 12 months before the claim.</li>
          <li>Nothing in these terms limits liability that cannot be limited under Indian law.</li>
        </List>
      </LegalSection>

      <LegalSection id="termination" title="15. Ending the agreement">
        <P>
          You can end this agreement by cancelling, or by asking for your clinic to be deleted (sections 6 and 7). We can end it on 30
          days&apos; notice, or at once if you seriously break these terms. When the agreement ends, section 7 applies to your data.
        </P>
      </LegalSection>

      <LegalSection id="changes" title="16. Changes to these terms">
        <P>
          We may update these terms. We will show the new date at the top of this page and tell clinic owners by email or in the app
          before significant changes take effect. If you do not agree, you can cancel before the change applies to you.
        </P>
      </LegalSection>

      <LegalSection id="law" title="17. Governing law and disputes">
        <P>
          These terms are governed by the laws of India. The courts at Pune, Maharashtra have exclusive jurisdiction over any dispute
          about them or the service. Before going to court, please write to us so we can try to resolve the matter.
        </P>
      </LegalSection>

      <LegalSection id="contact" title="18. Contact">
        <P>
          Questions about these terms: <Email address={SUPPORT_EMAIL} />. Privacy concerns and grievances:{" "}
          <Email address={GRIEVANCE_EMAIL} />. Our address and other details are on the{" "}
          <Link href="/legal/contact" className={linkClass}>Contact us</Link> page.
        </P>
      </LegalSection>
    </LegalDoc>
  );
}

import type { Metadata } from "next";
import { Email, LegalDoc, LegalSection, P, Phone } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { GRIEVANCE_EMAIL, GRIEVANCE_OFFICER, LEGAL_ENTITY, REGISTERED_ADDRESS, SUPPORT_EMAIL } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Contact us",
  description: `How to contact ${LEGAL_ENTITY}, the company that operates ${PRODUCT_NAME}.`,
};

/** CLQ-24: `/legal/contact` (business name, registered address, email, phone, Grievance Officer). */
export default function ContactPage() {
  return (
    <LegalDoc title="Contact us">
      <LegalSection id="company" title="Company">
        <dl className="grid gap-x-6 gap-y-3 text-body sm:grid-cols-[12rem_1fr]">
          <dt className="font-semibold text-fg-secondary">Legal name</dt>
          <dd className="text-fg">{LEGAL_ENTITY}</dd>
          <dt className="font-semibold text-fg-secondary">Product</dt>
          <dd className="text-fg">{PRODUCT_NAME}</dd>
          <dt className="font-semibold text-fg-secondary">Registered office</dt>
          <dd className="text-fg">
            <address className="not-italic">
              {REGISTERED_ADDRESS.map((line) => (
                <span key={line} className="block">{line}</span>
              ))}
            </address>
          </dd>
        </dl>
      </LegalSection>

      <LegalSection id="support" title="Support and billing">
        <dl className="grid gap-x-6 gap-y-3 text-body sm:grid-cols-[12rem_1fr]">
          <dt className="font-semibold text-fg-secondary">Email</dt>
          <dd className="text-fg"><Email address={SUPPORT_EMAIL} /></dd>
          <dt className="font-semibold text-fg-secondary">Phone</dt>
          <dd className="text-fg"><Phone /></dd>
        </dl>
        <P>
          For questions about your account or a payment, write from the clinic owner&apos;s email address and include your clinic&apos;s
          name. Never send patient details by email.
        </P>
      </LegalSection>

      <LegalSection id="grievance" title="Grievance Officer">
        <dl className="grid gap-x-6 gap-y-3 text-body sm:grid-cols-[12rem_1fr]">
          <dt className="font-semibold text-fg-secondary">Name</dt>
          <dd className="text-fg">{GRIEVANCE_OFFICER}</dd>
          <dt className="font-semibold text-fg-secondary">Email</dt>
          <dd className="text-fg"><Email address={GRIEVANCE_EMAIL} /></dd>
          <dt className="font-semibold text-fg-secondary">Post</dt>
          <dd className="text-fg">Grievance Officer, {LEGAL_ENTITY}, at the registered office above</dd>
        </dl>
        <P>
          For privacy requests, complaints about how personal data is handled, and other grievances under the Digital Personal Data
          Protection Act, 2023. We acknowledge a grievance within 7 days and aim to resolve it within 30 days of receiving it. Patients:
          please contact your clinic first; it decides about your records.
        </P>
      </LegalSection>
    </LegalDoc>
  );
}

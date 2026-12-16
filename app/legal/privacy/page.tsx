import type { Metadata } from "next";
import Link from "next/link";
import { Email, LegalDoc, LegalSection, List, P } from "@/components/legal/legal-doc";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { GRIEVANCE_EMAIL, GRIEVANCE_OFFICER, LEGAL_ENTITY, REGISTERED_ADDRESS, SUPPORT_EMAIL } from "@/lib/legal/business";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: `How ${LEGAL_ENTITY} handles personal data in ${PRODUCT_NAME}, under the Digital Personal Data Protection Act, 2023.`,
};

const linkClass = "font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/**
 * The sub-processors (DATA_HANDLING §1 and §4, as updated 2026-11-10; AUTH_REDESIGN §10). Keep this list in step with
 * DATA_HANDLING: a new processor is a change to this page and to LEGAL_LAST_UPDATED.
 */
const PROCESSORS: ReadonlyArray<{ name: string; purpose: string; data: string; location: string }> = [
  { name: "Supabase (on Amazon Web Services)", purpose: "Database, sign-in and file storage", data: "All service data", location: "India (Mumbai)" },
  { name: "Vercel", purpose: "Hosting of the app", data: "Requests to the app and short-lived technical logs", location: "App servers in India (Mumbai); Vercel's global network may handle requests and logs outside India" },
  { name: "Amazon Web Services (S3)", purpose: "Encrypted backups", data: "Encrypted copies of the database and files, kept 30 days", location: "India (Mumbai)" },
  // PO ruling (roadmap §17.1 erratum X1, docs/runbooks/email-production.md): Resend sends email through UAT and production; SES moves to
  // V2-16. The Resend sending region is chosen on the domain and is not recorded in the repo (no India region known): PO to confirm.
  { name: "Resend", purpose: "Email (sign-in codes, invitations, billing and service notices)", data: "Email addresses and message content", location: "Outside India; the exact region is being confirmed" },
  { name: "MSG91 (Walkover Technologies)", purpose: "WhatsApp and SMS messages to patients, sent by the clinic", data: "Patient phone number, name and appointment or document details", location: "India; WhatsApp messages also pass through Meta" },
  { name: "Razorpay", purpose: "Subscription payments and refunds", data: "Clinic owner's billing and payment details (we keep only payment references and a masked payment method)", location: "India" },
  { name: "Google Cloud Vertex AI", purpose: "AI Scribe preview, only if the clinic owner turns it on", data: "Consultation notes with names, phone numbers and ID numbers removed, plus age, sex, vitals and known conditions", location: "India (Mumbai region); see section 9 on abuse monitoring" },
  { name: "Cloudflare Turnstile", purpose: "Bot protection on sign-up, sign-in, verification codes and password reset", data: "A challenge token, IP address and browser signals", location: "Outside India" },
  { name: "Have I Been Pwned (Pwned Passwords)", purpose: "Checking new passwords against known leaks", data: "The first 5 characters of a one-way hash of the password; never the password, and no personal data", location: "Outside India" },
];

/**
 * CLQ-24: `/legal/privacy`. DPDP Act 2023 framing per DATA_HANDLING §1 (the clinic is the fiduciary for patient data, we are its
 * processor; we are the fiduciary for account and clinic business data), sub-processors §4, retention §5 (the V2-13 adopted
 * schedule) and SUB §6 (lock, archive, purge), AI_STRATEGY §4 (pseudonymisation, opt-in, patient objection). Claude-drafted; the PO
 * approves (PO-12: no counsel).
 */
export default function PrivacyPage() {
  return (
    <LegalDoc
      title="Privacy Policy"
      summary={
        <p>
          This policy explains how {LEGAL_ENTITY} (&quot;we&quot;, &quot;us&quot;) handles personal data in {PRODUCT_NAME}, our clinic
          management service, in line with India&apos;s Digital Personal Data Protection Act, 2023 (DPDP Act).
        </p>
      }
    >
      <LegalSection id="roles" title="1. Who is responsible for your data">
        <List>
          <li>
            <strong>Patient data.</strong> Each clinic decides what it records about its patients and why. The clinic is the data
            fiduciary for that data. We are the clinic&apos;s data processor: we store and process patient data only on the
            clinic&apos;s instructions and only to provide the service. If you are a patient, please contact your clinic first (see
            section 10).
          </li>
          <li>
            <strong>Account and clinic data.</strong> For the accounts of clinic owners and staff, the clinic&apos;s business and billing
            details, and our own security records, we are the data fiduciary. A clinic also handles its staff&apos;s details as their
            employer.
          </li>
        </List>
      </LegalSection>

      <LegalSection id="collect" title="2. What we collect">
        <P><strong>About clinic owners and staff:</strong></P>
        <List>
          <li>Name, email address, phone number and role in the clinic.</li>
          <li>For doctors: qualifications, medical council registration number and signature, which appear on prescriptions.</li>
          <li>Sign-in and security records: when you sign in, how (password, code or authenticator app), and the type of browser and operating system.</li>
        </List>
        <P><strong>About the clinic and its billing:</strong></P>
        <List>
          <li>Clinic name, address, contact details and registrations; billing name, state, GSTIN (if any) and billing email.</li>
          <li>Payment references from Razorpay and a masked payment method (for example the card network and last 4 digits). We never see or store full card numbers or UPI PINs.</li>
          <li>Invoices, payments, refunds and coupon use.</li>
        </List>
        <P><strong>About patients (entered by the clinic):</strong></P>
        <List>
          <li>Identity and contact details: name, age or date of birth, sex, phone, address, guardian and emergency contact, and ABHA or other health ID numbers if the clinic enters them.</li>
          <li>Health records: visits, vitals, complaints, notes, diagnoses, prescriptions, allergies, lab reports and other documents.</li>
          <li>Appointments, bills and payments, reminders sent, consent records and privacy requests.</li>
        </List>
        <P>
          <strong>Technical data:</strong> IP addresses, in our sign-in provider&apos;s security logs and our hosting provider&apos;s short-lived
          logs, and as a one-way code used to limit repeated requests; error reports with patient data removed; and page timing
          measurements that are stored without any user or clinic identifier.
        </P>
      </LegalSection>

      <LegalSection id="purposes" title="3. Why we use it">
        <List>
          <li>To provide the service to the clinic: records, appointments, prescriptions, billing, documents and patient reminders.</li>
          <li>To create and secure accounts: sign-in, verification codes, two-step sign-in and protection against misuse.</li>
          <li>To run the subscription: trial, AutoPay, invoices, payment reminders and account notices.</li>
          <li>To support you, fix problems and keep the service reliable.</li>
          <li>To meet legal duties, such as keeping tax records and security logs.</li>
        </List>
        <P>
          We do not sell personal data, use it for advertising, or use patient data for any purpose of our own. We use the account data
          you give at sign-up with your consent and to provide the service you asked for.
        </P>
      </LegalSection>

      <LegalSection id="processors" title="4. Who we share it with">
        <P>
          We use the following service providers (sub-processors) to run {PRODUCT_NAME}. Each receives only what it needs for its
          purpose.
        </P>
        <ul className="flex flex-col gap-3" aria-label="Sub-processors">
          {PROCESSORS.map((p) => (
            <li key={p.name} className="rounded-lg border border-border bg-surface p-4">
              <h3 className="text-body font-semibold text-fg">{p.name}</h3>
              <dl className="mt-2 grid gap-x-4 gap-y-1 text-body-sm sm:grid-cols-[7rem_1fr]">
                <dt className="font-semibold text-fg-secondary">Purpose</dt>
                <dd className="text-fg">{p.purpose}</dd>
                <dt className="font-semibold text-fg-secondary">Data</dt>
                <dd className="text-fg">{p.data}</dd>
                <dt className="font-semibold text-fg-secondary">Location</dt>
                <dd className="text-fg">{p.location}</dd>
              </dl>
            </li>
          ))}
        </ul>
        <P>
          We may also disclose data when the law requires it, for example to a court or a government authority with legal power to ask.
          Clinics can connect their own systems through the integrations settings; data sent that way is the clinic&apos;s
          responsibility.
        </P>
      </LegalSection>

      <LegalSection id="location" title="5. Where your data is stored">
        <P>
          The database, files and backups are in India (Mumbai), and the app runs on servers in Mumbai. A few steps happen outside India,
          as listed above: sending email (Resend), bot protection (Cloudflare Turnstile), the leaked-password check (which sends no
          personal data), parts of our hosting provider&apos;s global network, and WhatsApp delivery through Meta.
        </P>
      </LegalSection>

      <LegalSection id="retention" title="6. How long we keep it">
        <P><strong>Patient data</strong> is kept as the clinic decides, within these defaults:</P>
        <List>
          <li>Clinical records: 7 years after the patient&apos;s last visit (the clinic can choose 3 to 10 years); for a patient under 18, at least until they turn 21; and never less than 8 years after the patient&apos;s latest bill. After that, the patient&apos;s identity is removed and their files are deleted.</li>
          <li>Patient bills: 8 years.</li>
          <li>Messages and reminders: 12 months; phone numbers and message details are cleared 30 days after sending.</li>
          <li>Consent records: for the life of the record plus 1 year.</li>
        </List>
        <P><strong>When a clinic&apos;s subscription ends</strong>, its data is locked and kept for 30 days, then archived, and permanently deleted 180 days after access ended (or, if the owner asks for deletion, from 7 days after the request). See section 7 of our <Link href="/legal/terms" className={linkClass}>Terms of Service</Link>.</P>
        <P><strong>Account, billing and security data:</strong></P>
        <List>
          <li>Account details: while the account is active. When a staff member is removed, their profile details are cleared 1 year later.</li>
          <li>Our invoices, payments and refunds: 72 months after the related tax return, as GST law requires.</li>
          <li>Sign-in records: 180 days. Our admin audit log: 1 year. A clinic&apos;s own audit log: 3 years.</li>
          <li>Error reports: 30 days. AI usage records (no text): 90 days. Clinic data export files: 30 days after they are made.</li>
        </List>
        <P>Deleted data can remain in our encrypted backups for up to 30 days before the backups expire.</P>
      </LegalSection>

      <LegalSection id="security" title="7. How we protect it">
        <List>
          <li>Each clinic&apos;s data is kept separate by access rules enforced in the database, and every request is checked against the user&apos;s clinic and role.</li>
          <li>Data is encrypted in transit (HTTPS) and at rest by our hosting providers. Backups are encrypted before they are stored.</li>
          <li>Owners and admins can turn on two-step sign-in with an authenticator app; sensitive actions ask for the password again.</li>
          <li>Changes to records, and each opening of a patient&apos;s record, are written to an audit trail that is protected against changes.</li>
          <li>Our team never needs to open patient records to run the service, and the platform admin tools do not show clinical data.</li>
        </List>
        <P>
          If a personal data breach affects a clinic&apos;s data, we will tell the clinic without undue delay so it can meet its own
          duties, and we will report to the authorities as the law requires.
        </P>
      </LegalSection>

      <LegalSection id="messages" title="8. Messages to patients">
        <P>
          Clinics can send appointment reminders and document links to patients by WhatsApp or SMS through MSG91. Reminders are sent only
          when the clinic has recorded the patient&apos;s consent, and a patient can stop them by replying STOP on WhatsApp or by asking the clinic.
        </P>
      </LegalSection>

      <LegalSection id="ai" title="9. AI features">
        <List>
          <li>The AI Scribe is a preview feature. It is off until the clinic owner turns it on and accepts the AI terms.</li>
          <li>Before any text is sent, names, phone numbers, ID numbers (such as Aadhaar and ABHA), email addresses, PIN codes and dates of birth are removed. The rest is processed by Google Cloud Vertex AI in its Mumbai region. Google does not use it to train its models.</li>
          <li>We do not store the notes sent or the drafts returned; we keep only technical records (time, model, size, outcome) for 90 days.</li>
          <li>Google may keep the de-identified text for up to 90 days to detect abuse of its service; where it keeps that record is not confirmed.</li>
          <li>Patients can ask their clinic not to use AI for their records. The clinic records this and the AI Scribe is then not available on that patient&apos;s visits.</li>
        </List>
      </LegalSection>

      <LegalSection id="rights" title="10. Your rights">
        <P>Under the DPDP Act you have the right to:</P>
        <List>
          <li>get a summary of the personal data held about you and how it is processed;</li>
          <li>have it corrected, completed or updated;</li>
          <li>have it erased when it is no longer needed, unless the law requires it to be kept (for example medical and tax records);</li>
          <li>withdraw consent you have given, as easily as you gave it;</li>
          <li>nominate someone to exercise your rights if you die or become unable to; and</li>
          <li>have your grievances addressed.</li>
        </List>
        <P>
          <strong>Patients:</strong> your clinic decides about your records, so please make your request to the clinic. The clinic records
          it in {PRODUCT_NAME} and acts on it. If you write to us instead, we will pass your request to your clinic and help it respond.
        </P>
        <P>
          <strong>Clinic owners and staff:</strong> you can update most of your details in the app (My Profile). For anything else, write
          to <Email address={GRIEVANCE_EMAIL} /> from the email address on your account.
        </P>
        <P>
          If you are not satisfied with our response, you can complain to the Data Protection Board of India.
        </P>
      </LegalSection>

      <LegalSection id="grievance" title="11. Grievance Officer">
        <P>
          Our Grievance Officer is {GRIEVANCE_OFFICER}. Write to <Email address={GRIEVANCE_EMAIL} />, or by post to:
        </P>
        <address className="not-italic text-body text-fg">
          Grievance Officer, {LEGAL_ENTITY}
          {REGISTERED_ADDRESS.map((line) => (
            <span key={line} className="block">{line}</span>
          ))}
        </address>
        <P>We acknowledge a grievance within 7 days and aim to resolve it within 30 days of receiving it.</P>
      </LegalSection>

      <LegalSection id="cookies" title="12. Cookies and device storage">
        <P>
          We use only cookies that the service needs to work: to keep you signed in, to remember which clinic you are working in, to
          protect your session, and to remember display preferences. We do not use advertising or third-party analytics cookies. The app
          does not keep patient data on your device for offline use, and signing out clears what it stored. Bot protection on the sign-in
          pages is provided by Cloudflare, which may process browser signals for that purpose.
        </P>
      </LegalSection>

      <LegalSection id="children" title="13. Children">
        <P>
          Accounts are for adults working in clinics; you must be 18 or older to create one. Clinics may record data about children as
          patients; obtaining a parent&apos;s or guardian&apos;s consent where the law requires it is the clinic&apos;s responsibility.
        </P>
      </LegalSection>

      <LegalSection id="changes" title="14. Changes to this policy">
        <P>
          We will update this policy when our practices or providers change, show the new date at the top of this page, and tell clinic
          owners about significant changes by email or in the app.
        </P>
      </LegalSection>

      <LegalSection id="contact" title="15. Contact">
        <P>
          Privacy questions and requests: <Email address={GRIEVANCE_EMAIL} />. Other questions: <Email address={SUPPORT_EMAIL} />. Full
          details are on the <Link href="/legal/contact" className={linkClass}>Contact us</Link> page.
        </P>
      </LegalSection>
    </LegalDoc>
  );
}

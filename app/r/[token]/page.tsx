import React from "react";
import { Calendar, Download, FileText, ShieldCheck, User } from "lucide-react";
import {
  CLINIC_UNAVAILABLE_MESSAGE,
  DOCUMENT_LINK_KINDS,
  isPlausibleToken,
  isSharedPdf,
  resolveShareToken,
  SHARED_RX_PENDING_MESSAGE,
  SHARED_RX_UNVERIFIED_MESSAGE,
  type PrescriptionVerification,
} from "@/features/sharing/public-links";
import { resolveSharedObject } from "@/features/sharing/system";
import { DEFAULT_CLINIC_TZ, clinicDateText, isYmd, ymdLabel, zonedDateTimeToUtcIso } from "@/lib/datetime";
import { ClinicHeader, DetailList, PublicCard, PublicPage, PublicStateCard, linkButtonClassName } from "@/components/public/public-page";
import { PdfPagePreview } from "@/components/public/pdf-page-preview";

/**
 * `/r/<token>`: a shared document (prescription, receipt, referral, patient document). Rebuilt on the V2-06 parts in V2-11 11-05 (M4.7, 320 px
 * first); the token checks and the fields shown are unchanged (11-NOTES "11-05" lists them per state):
 * - ok: the clinic (name, address, phone), the document's kind, date and title, the patient's name, the preview and the download;
 * - restricted (an expired clinic's prescription, SUB-D6): clinic name, doctor and registration number, issue date, valid or not;
 * - revoked / expired: the clinic's phone (Call clinic) when the token named one; not found / invalid: nothing of any clinic;
 * - clinic unavailable (SUB-02): the neutral text only.
 */
export const dynamic = "force-dynamic";

interface PublicDocumentPageProps {
  params: Promise<{ token: string }>;
}

const GONE_TEXT = "This document link has expired or been revoked for patient privacy and security.";

function formatClinicDate(ymd: string | null): string | null {
  // The clinic's date (YYYY-MM-DD) shown as-is: noon of that date in UTC lies in the same calendar day everywhere.
  if (!ymd || !isYmd(ymd)) return null;
  return new Date(zonedDateTimeToUtcIso(ymd, "12:00", "UTC")).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * V2-05 05-12 (SUB-D6, IND L-4): an expired clinic's prescription link shows the verification metadata only (clinic name, doctor name and
 * registration number, issue date, valid or not). No patient name, no document, no download.
 */
function PrescriptionVerificationCard({ verification: v }: { verification: PrescriptionVerification }) {
  const issued = formatClinicDate(v.issuedOn);
  return (
    <PublicPage>
      <PublicCard data-testid="share-restricted" data-public-state="restricted" className="flex flex-col gap-4">
        <h1 className="text-title-2 break-words text-fg">{v.clinicName ?? "Clinic"}</h1>
        <p className="inline-flex items-center gap-1.5 text-body-md font-semibold text-fg" data-testid="share-verification-status">
          <ShieldCheck aria-hidden="true" className={v.valid ? "size-4 text-success-fg" : "size-4 text-danger-fg"} />
          {v.valid ? "Valid prescription" : "This prescription is no longer valid"}
        </p>
        <DetailList
          items={[
            { label: "Doctor", value: v.doctorName ?? "Not available" },
            { label: "Registration number", value: <span className="break-all">{v.doctorRegistrationNumber ?? "Not available"}</span> },
            { label: "Issued on", value: <span className="tabular-nums">{issued ?? "Not available"}</span> },
          ]}
        />
        <p className="rounded-lg bg-surface-muted p-3 text-body-sm text-fg-secondary">
          {CLINIC_UNAVAILABLE_MESSAGE} The document cannot be viewed or downloaded here; please contact the clinic.
        </p>
      </PublicCard>
    </PublicPage>
  );
}

const BADGES: Record<string, string> = { prescription: "Prescription", invoice: "Receipt", referral: "Referral" };

export default async function PublicDocumentViewerPage({ params }: PublicDocumentPageProps) {
  const { token } = await params;

  if (!isPlausibleToken(token)) {
    return (
      <PublicPage>
        <PublicStateCard state="invalid" tone="danger" title="This link is not valid">
          This document link is incomplete or missing. Please check the address or ask your clinic for a new link.
        </PublicStateCard>
      </PublicPage>
    );
  }

  // Token-scoped resolution (P0-04, ADR-0005 D3): bound to the token's tenant and to document kinds only.
  const resolved = await resolveShareToken(token, DOCUMENT_LINK_KINDS);
  if (resolved.status === "clinic_unavailable") {
    return (
      <PublicPage>
        <PublicStateCard state="clinic_unavailable" tone="neutral" title={CLINIC_UNAVAILABLE_MESSAGE}>
          Please contact the clinic directly.
        </PublicStateCard>
      </PublicPage>
    );
  }
  if (resolved.status === "restricted") return <PrescriptionVerificationCard verification={resolved.verification} />;

  if (resolved.status !== "ok") {
    const phone = resolved.status === "revoked" || resolved.status === "expired" ? (resolved.clinic?.phone ?? null) : null;
    const title = resolved.status === "revoked" ? "Link revoked" : resolved.status === "expired" ? "Link expired" : "Link not found";
    return (
      <PublicPage>
        <PublicStateCard state={resolved.status} tone="warning" title={title} phone={phone}>
          {GONE_TEXT} {phone ? "Please call the clinic to request a new link." : "Please contact your clinic for a new link."}
        </PublicStateCard>
      </PublicPage>
    );
  }

  const doc = resolved.document;
  const docTitle = doc.title || "Clinical Document";
  const docBadge = BADGES[doc.resource_type] ?? (doc.document_type || "lab_report").replace(/_/g, " ");
  const originalFilename = doc.original_filename || "document.pdf";
  const mimeType = doc.mime_type || "application/pdf";
  const patientName = doc.patient_name || "Patient";
  const reportDateStr = doc.report_date
    ? // CLQ-40: a calendar date prints as itself; an instant is read in the clinic default zone (IST), never the server's.
      isYmd(doc.report_date)
      ? ymdLabel(doc.report_date)
      : clinicDateText(doc.report_date, DEFAULT_CLINIC_TZ)
    : null;

  // Short-lived signed URL for the object behind this token (tenant-prefix checked); else the download route. A prescription is signed only after its
  // bytes match the recorded SHA-256 (V2-09a 09A-06a, review S-5); while it is not archived, or when it fails the check, a fixed notice replaces it.
  const shared = await resolveSharedObject(token, DOCUMENT_LINK_KINDS);
  const signedUrl = shared?.status === "ok" ? shared.signedUrl : `/api/r/${token}?download=true`;
  const unavailableNotice =
    shared?.status === "pending" ? SHARED_RX_PENDING_MESSAGE : shared?.status === "unverified" ? SHARED_RX_UNVERIFIED_MESSAGE : null;

  const clinic = { name: doc.clinic?.name || "Clinic", phone: doc.clinic?.phone ?? null, address: doc.clinic?.address ?? null };
  // CLQ-43: the same rule as the preview route, so a box is shown only where the route can draw one.
  const isPdf = isSharedPdf(doc);
  const isImage = mimeType.startsWith("image/");

  return (
    <PublicPage>
      <ClinicHeader name={clinic.name} address={clinic.address} phone={clinic.phone} />

      <PublicCard className="flex flex-col gap-4" data-public-state="ok" aria-labelledby="shared-document-title">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
          <span className="inline-flex h-pill items-center rounded-pill bg-accent-subtle px-2 text-caption font-semibold capitalize text-accent-fg">
            {docBadge}
          </span>
          {reportDateStr && (
            <span className="inline-flex items-center gap-1.5 text-label text-fg-muted">
              <Calendar aria-hidden="true" className="size-3.5" />
              {reportDateStr}
            </span>
          )}
        </div>

        <div className="min-w-0">
          <h2 id="shared-document-title" className="text-title-3 break-words text-fg">
            {docTitle}
          </h2>
          <p className="mt-1 flex items-center gap-1.5 text-body-sm text-fg-secondary">
            <User aria-hidden="true" className="size-3.5 shrink-0 text-fg-icon" />
            <span className="min-w-0 break-words">
              Patient: <strong className="font-medium text-fg">{patientName}</strong>
            </span>
          </p>
        </div>

        <div className="flex min-h-[220px] items-center justify-center overflow-hidden rounded-lg border border-border bg-sunken">
          {unavailableNotice ? (
            <p role="status" data-testid="share-document-unavailable" className="p-6 text-center text-body-sm text-fg-secondary">
              {unavailableNotice}
            </p>
          ) : isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={signedUrl} alt={docTitle} className="max-h-[400px] w-full object-contain" />
          ) : isPdf ? (
            // CLQ-43: page 1 drawn on the server behind the token's own gate (`/api/r/<token>?preview=page1`); phones never drew the PDF in an iframe.
            <PdfPagePreview src={`/api/r/${token}?preview=page1`} alt={`${docTitle}, page 1`} />
          ) : (
            <div className="space-y-2 p-6 text-center">
              <FileText aria-hidden="true" className="mx-auto size-10 text-fg-icon" />
              <p className="break-all text-label text-fg-muted">{originalFilename}</p>
            </div>
          )}
        </div>

        {/* Download (not offered while the prescription is unavailable) */}
        {!unavailableNotice && (
          <a href={`/api/r/${token}?download=true`} target="_blank" rel="noopener noreferrer" className={linkButtonClassName("primary", "w-full")}>
            <Download aria-hidden="true" className="size-4" />
            Download Official PDF
          </a>
        )}
      </PublicCard>

      <footer className="flex flex-col items-center gap-1 text-center text-label text-fg-muted">
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck aria-hidden="true" className="size-4 text-success-fg" />
          Secure official document issued via CliniQ.
        </span>
        <span className="text-caption">Link expires 7 days after issuance.</span>
      </footer>
    </PublicPage>
  );
}

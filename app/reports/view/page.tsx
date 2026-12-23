import React from "react";
import { Download, FileText, ShieldCheck } from "lucide-react";
import {
  CLINIC_UNAVAILABLE_MESSAGE,
  isPlausibleToken,
  REPORT_LINK_KINDS,
  resolveShareToken,
} from "@/features/sharing/public-links";
import { signSharedObject } from "@/features/sharing/system";
import { ClinicHeader, DetailList, PublicCard, PublicPage, PublicStateCard, linkButtonClassName } from "@/components/public/public-page";
import { DEFAULT_CLINIC_TZ } from "@/lib/datetime";
import { clinicDateTimeText } from "@/lib/datetime/format";

/**
 * `/reports/view?token=`: a shared patient document (P0-04, ADR-0005 D3: patient_document tokens only, bound to the token's tenant). Rebuilt on
 * the V2-06 parts in V2-11 11-05 (M4.7, 320 px first); the token checks and the document fields are unchanged (11-NOTES "11-05"):
 * - ok: the clinic (name, address; its phone now as "Call clinic"), the title, the abnormal flag, the file name, patient, report date, type, size,
 *   the clinic's note on the document, the preview, the download and the link's expiry;
 * - revoked / expired: the clinic's phone (Call clinic); not found / invalid: nothing of any clinic; clinic unavailable: the neutral text only.
 */
export const dynamic = "force-dynamic";

interface ReportViewerPageProps {
  searchParams: Promise<{ token?: string }>;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 Bytes";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export default async function PublicReportViewerPage({ searchParams }: ReportViewerPageProps) {
  const { token } = await searchParams;

  if (!isPlausibleToken(token)) {
    return (
      <PublicPage>
        <PublicStateCard state="invalid" tone="danger" title="This link is not valid">
          This link is missing or incomplete. Please check the address or ask your clinic for a new link.
        </PublicStateCard>
      </PublicPage>
    );
  }

  const resolved = await resolveShareToken(token, REPORT_LINK_KINDS);

  // V2-05 05-10a (SUB-02): a clinic whose access level is not `full` shows the neutral page.
  if (resolved.status === "clinic_unavailable") {
    return (
      <PublicPage>
        <PublicStateCard state="clinic_unavailable" tone="neutral" title={CLINIC_UNAVAILABLE_MESSAGE}>
          Please contact the clinic directly.
        </PublicStateCard>
      </PublicPage>
    );
  }

  const signed = resolved.status === "ok" ? await signSharedObject(token, REPORT_LINK_KINDS) : null;
  if (resolved.status !== "ok" || !signed) {
    const phone = resolved.status === "revoked" || resolved.status === "expired" ? (resolved.clinic?.phone ?? null) : null;
    const state = resolved.status === "ok" ? "unavailable" : resolved.status;
    const title =
      resolved.status === "revoked" ? "Link revoked" : resolved.status === "expired" ? "Link expired" : "Link expired or invalid";
    return (
      <PublicPage>
        <PublicStateCard state={state} tone="warning" title={title} phone={phone}>
          This document link has expired or has been revoked for your security. Please contact your clinic to request a fresh link.
        </PublicStateCard>
      </PublicPage>
    );
  }

  const doc = {
    ...resolved.document,
    file_size_bytes: Number(resolved.document.file_size_bytes ?? 0),
    is_abnormal: Boolean(resolved.document.is_abnormal),
    notes: resolved.document.notes ?? null,
  };
  const clinic = { name: doc.clinic?.name || "Clinic", phone: doc.clinic?.phone ?? null, address: doc.clinic?.address ?? null };
  const patientName = doc.patient_name || "Patient";
  const signedUrl = signed.signedUrl;
  // 06-09b (N-1): the signed link above feeds the preview, which loads at once, and expires 5 minutes after signing.
  // Download goes through the token route, which checks the token again and signs a new link on every click.
  const downloadHref = `/api/reports/view?${new URLSearchParams({ token, download: "true" }).toString()}`;

  const isPdf = doc.mime_type === "application/pdf" || doc.original_filename.toLowerCase().endsWith(".pdf");
  const isImage = doc.mime_type.startsWith("image/");
  // CLQ-40: in IST (the clinic default zone; a public page has no clinic session), never the server's UTC.
  const formattedExpiry = clinicDateTimeText(doc.expires_at, DEFAULT_CLINIC_TZ);

  return (
    <PublicPage wide>
      <ClinicHeader name={clinic.name} address={clinic.address} phone={clinic.phone}>
        <p className="mt-2 inline-flex h-pill items-center gap-1 rounded-pill bg-success-bg px-2 text-caption font-semibold text-success-fg">
          <ShieldCheck aria-hidden="true" className="size-3.5" />
          Verified record
        </p>
      </ClinicHeader>

      <PublicCard className="flex flex-col gap-4" data-public-state="ok" aria-labelledby="report-title">
        <div className="flex flex-col gap-3 border-b border-border-subtle pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="report-title" className="text-title-3 break-words text-fg">
                {doc.title}
              </h2>
              {doc.is_abnormal && (
                <span className="inline-flex h-pill items-center rounded-pill bg-danger-bg px-2 text-caption font-semibold text-danger-fg">
                  Abnormal findings
                </span>
              )}
            </div>
            <p className="mt-0.5 break-all text-label text-fg-muted">Original file: {doc.original_filename}</p>
          </div>
          <a
            href={downloadHref}
            download={doc.original_filename}
            target="_blank"
            rel="noopener noreferrer"
            className={linkButtonClassName("primary", "w-full sm:w-auto")}
          >
            <Download aria-hidden="true" className="size-4" />
            Download Report
          </a>
        </div>

        <DetailList
          items={[
            { label: "Patient", value: patientName },
            { label: "Report date", value: doc.report_date ?? "Not recorded" },
            { label: "Type", value: <span className="capitalize">{doc.document_type.replace(/_/g, " ")}</span> },
            { label: "Size", value: formatBytes(doc.file_size_bytes) },
          ]}
        />

        {doc.notes && (
          <p className="rounded-lg bg-sunken p-3 text-body-sm text-fg-secondary">
            <span className="font-semibold text-fg">Clinical notes:</span> {doc.notes}
          </p>
        )}
      </PublicCard>

      <PublicCard className="flex flex-col gap-3 p-2 sm:p-4" aria-label="Document preview">
        <div className="flex min-h-[320px] items-center justify-center rounded-lg bg-sunken p-2 sm:min-h-[500px]">
          {isPdf ? (
            <iframe src={`${signedUrl}#toolbar=0`} title={doc.title} className="h-[480px] w-full rounded-md border-0 bg-surface sm:h-[650px]" />
          ) : isImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={signedUrl} alt={doc.title} className="max-h-[650px] max-w-full rounded-md object-contain" />
          ) : (
            <div className="flex flex-col items-center gap-2 p-6 text-center">
              <FileText aria-hidden="true" className="size-12 text-fg-icon" />
              <p className="text-body-sm font-medium text-fg">Preview not available for this file format.</p>
              <a href={downloadHref} download={doc.original_filename} className={linkButtonClassName("secondary")}>
                <Download aria-hidden="true" className="size-4" />
                Download the file
              </a>
            </div>
          )}
        </div>
      </PublicCard>

      <footer className="flex flex-col gap-1 pb-4 text-center text-label text-fg-muted">
        <p>
          This secure medical link is valid until <span className="font-semibold text-fg-secondary">{formattedExpiry}</span>.
        </p>
        <p className="text-caption">Confidential health information, protected under India&apos;s Digital Personal Data Protection (DPDP) Act.</p>
      </footer>
    </PublicPage>
  );
}

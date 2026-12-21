"use client";

import React, { useState } from "react";
import { Download, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toast";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { reportClientError } from "@/lib/log/client";

interface DpdpExportActionsProps {
  patientId: string;
}

/** The route's answer, with its refusal text when it is one (403 `{ error, reason }`), so the re-auth dialog can read it. */
async function requestExport(patientId: string, format: "json" | "pdf"): Promise<{ response: Response; error?: string }> {
  // Session-authenticated app route (not the public /api/v1 API, which is off by default).
  const response = await fetch(`/api/patients/${patientId}/export?format=${format}`);
  if (response.status !== 403) return { response };
  try {
    const body = (await response.clone().json()) as { error?: unknown };
    return { response, error: typeof body.error === "string" ? body.error : undefined };
  } catch {
    return { response };
  }
}

/**
 * The in-app DPDP export (Right to Access). V2-11 11-04 (D-11): the export needs recent authentication at the most-sensitive
 * level; on the route's refusal the re-auth dialog asks for the code or password and the download is requested once more.
 */
export function DpdpExportActions({ patientId }: DpdpExportActionsProps) {
  const [exporting, setExporting] = useState<"json" | "pdf" | null>(null);
  const { guarded, dialog } = useRecentAuth();

  const handleDownload = async (format: "json" | "pdf") => {
    setExporting(format);
    try {
      const { response } = await guarded(() => requestExport(patientId, format));
      if (!response.ok) {
        throw new Error(`Export failed with HTTP ${response.status}`);
      }

      const blob = await response.blob();
      const filename =
        format === "json" ? `patient-dpdp-export-${patientId.slice(0, 8)}.json` : `medical-summary-${patientId.slice(0, 8)}.pdf`;

      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(downloadUrl);
    } catch (err) {
      reportClientError("dpdp.export.failed", err);
      notify.error("Failed to export patient records. Please try again.");
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={exporting !== null}
        loading={exporting === "json"}
        onClick={() => handleDownload("json")}
        startIcon={<FileText className="size-3.5" aria-hidden="true" />}
      >
        {exporting === "json" ? "Exporting JSON..." : "Export JSON Archive"}
      </Button>

      <Button
        variant="primary"
        size="sm"
        disabled={exporting !== null}
        loading={exporting === "pdf"}
        onClick={() => handleDownload("pdf")}
        startIcon={<Download className="size-3.5" aria-hidden="true" />}
      >
        {exporting === "pdf" ? "Generating PDF..." : "Download Medical Summary (PDF)"}
      </Button>
      {dialog}
    </div>
  );
}

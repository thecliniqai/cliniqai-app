"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { exportDownloadCheckAction, requestTenantExportAction, type ExportActionResult } from "@/features/subscriptions/export-actions";

/**
 * V2-13c 13C-03 (SUB §6.5): "Download all clinic data" for the owner. Requests an export (a background job); lists the clinic's
 * exports with their parts; a part's download first passes the re-auth gate (dialog when needed), then opens
 * /api/billing/export/<id>?part=<name>, which redirects to a 15-minute signed URL. No link to the files is ever shown or sent.
 */
export interface ExportRow {
  id: string;
  status: "queued" | "running" | "ready" | "failed" | "expired";
  createdAt: string;
  expiresAt: string | null;
  parts: Array<{ name: string; bytes: number }>;
}

const STATUS: Record<ExportRow["status"], string> = {
  queued: "Preparing…",
  running: "Preparing…",
  ready: "Ready",
  failed: "Failed. Request a new export.",
  expired: "Expired",
};

const MESSAGES: Partial<Record<Extract<ExportActionResult, { ok: false }>["code"], string>> = {
  in_progress: "An export is already being prepared.",
  too_large: "This export is too large to prepare here. Contact support.",
  not_available: "Data export is not available for this clinic.",
  forbidden: "Only the clinic owner can export the clinic's data.",
  unavailable: "Export is not available right now. Try again in a few minutes.",
};

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function ExportPanel({ exports, formatDate }: { exports: ExportRow[]; formatDate: Record<string, string> }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const { guarded, dialog } = useRecentAuth();
  // 13C-06a (iso M-3): while an export is being prepared, the list refreshes itself every 15 seconds.
  const preparing = exports.some((e) => e.status === "queued" || e.status === "running");
  useEffect(() => {
    if (!preparing) return;
    const timer = setInterval(() => router.refresh(), 15_000);
    return () => clearInterval(timer);
  }, [preparing, router]);

  const request = () =>
    startTransition(async () => {
      setMessage(null);
      const res = await requestTenantExportAction();
      if (!res.ok) return setMessage(MESSAGES[res.code] ?? "Something went wrong. Try again.");
      router.refresh();
    });

  const download = (id: string, part: string) =>
    startTransition(async () => {
      setMessage(null);
      const res = await guarded(() => exportDownloadCheckAction());
      if (!res.ok) return setMessage(res.code === "recent_auth_required" ? "Confirm it's you to download." : MESSAGES[res.code] ?? "Something went wrong. Try again.");
      // A route handler (302 to a signed URL), not a page: a full navigation, never the client router.
      window.location.assign(new URL(`/api/billing/export/${id}?part=${encodeURIComponent(part)}`, window.location.origin).href);
    });

  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface p-4" data-export-panel aria-labelledby="export-title">
      <h2 id="export-title" className="text-title-3 font-semibold">
        Download all clinic data
      </h2>
      <p className="text-body-sm text-fg-muted">
        A copy of your clinic&apos;s records and files, prepared in the background. You are responsible for retaining medical records as
        required by law. Downloads need you to confirm it&apos;s you; each link works for 15 minutes.
      </p>
      {message ? (
        <Alert tone="warning" live="status">
          {message}
        </Alert>
      ) : null}
      <Button onClick={request} loading={pending} variant="secondary">
        Prepare export
      </Button>
      {exports.length > 0 ? (
        <ul className="divide-y divide-border">
          {exports.map((e) => (
            <li key={e.id} className="space-y-1 py-2" data-export-row={e.id}>
              <p className="text-body-sm">
                {formatDate[e.id] ?? ""} · <span data-export-status>{STATUS[e.status]}</span>
                {e.status === "ready" && e.expiresAt && formatDate[`${e.id}:expires`] ? ` · available until ${formatDate[`${e.id}:expires`]}` : ""}
              </p>
              {e.status === "ready" ? (
                <div className="flex flex-wrap gap-2">
                  {e.parts.map((p) => (
                    <Button key={p.name} size="sm" variant="secondary" onClick={() => download(e.id, p.name)} data-export-part={p.name}>
                      {p.name} ({size(p.bytes)})
                    </Button>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {dialog}
    </section>
  );
}

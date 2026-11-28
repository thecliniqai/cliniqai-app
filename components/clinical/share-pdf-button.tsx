"use client";

import { useEffect, useState } from "react";
import { Download, Share2 } from "lucide-react";
import { Button, buttonClassName, type ButtonProps } from "@/components/ui/button";
import { reportClientError } from "@/lib/log/client";

/**
 * "Share PDF" (V2-09c 09C-05, R-14, PWA-12, PWA §4 D-6): the prescription's PDF through the device's own share sheet (WhatsApp, Mail, Drive, AirDrop, print).
 *
 * The prescription's file is fetched from the PDF route into MEMORY when the button mounts, because Safari only opens the share sheet inside the tap itself (an
 * await before `navigator.share` loses the gesture). A `source` PDF (the receipt, V2-10 10-06) is fetched only when pressed (see the `idle` phase). It is shared as a `File` named by the server (`Prescription-{date}-v{n}.pdf`, no patient name: PWA D-7) when
 * `navigator.canShare({ files })` says the device can take it, and the button is "Download PDF" everywhere else. Nothing is written to any storage API (no
 * cache, no IndexedDB, no localStorage); the route answers `no-store`; the bytes are dropped when the button unmounts. The bytes never leave this component
 * except into the share sheet or the download the person asked for.
 */
type Phase =
  | { kind: "loading" }
  /** V2-10 10-05: a `source` PDF on a device that cannot share files at all: a plain download link, nothing fetched until it is pressed. */
  | { kind: "link" }
  /**
   * V2-10 10-06 (independent review 9, L-4(c)): a `source` PDF on a device that can share files: nothing is fetched until "Share PDF" is pressed (opening
   * the receipt no longer renders, audits or downloads its PDF). The press fetches the file, then opens the share sheet; a browser that drops the gesture
   * across the fetch (Safari) leaves the file ready, and the next press shares it at once.
   */
  | { kind: "idle"; fetching: boolean }
  | { kind: "ready"; file: File; canShare: boolean }
  | { kind: "error" };

const FALLBACK_NAME = "Prescription.pdf";
/** A name the route would produce; anything else is replaced, so a header can never put a path or a patient's name in a file. */
const SAFE_NAME = /^Prescription-[0-9A-Za-z-]+\.pdf$/;

/** True when the browser can share a PDF file through the share sheet (a probe file; nothing is read). */
function canSharePdfFiles(): boolean {
  try {
    return (
      typeof navigator.canShare === "function" &&
      typeof navigator.share === "function" &&
      navigator.canShare({ files: [new File([""], "probe.pdf", { type: "application/pdf" })] })
    );
  } catch {
    return false;
  }
}

export function fileNameFromDisposition(header: string | null, safeName: RegExp = SAFE_NAME, fallback: string = FALLBACK_NAME): string {
  const match = header?.match(/filename="([^"]+)"/);
  return match && safeName.test(match[1]) ? match[1] : fallback;
}

/**
 * V2-10 10-05 (PWA-12): the same button for another PDF route (the receipt): its address, the file names the route may give (anything else is replaced by
 * `fallbackName`), the share sheet's title and the event name a failed fetch is reported under.
 */
export interface SharePdfSource {
  src: string;
  safeName: RegExp;
  fallbackName: string;
  title: string;
  errorEvent: `${string}.${string}`;
}

export interface SharePdfButtonProps {
  /** The prescription of this visit (09C), unless `source` names another PDF. */
  visitId?: string;
  source?: SharePdfSource;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
}

export function SharePdfButton({ visitId, source, variant = "secondary", size, className }: SharePdfButtonProps) {
  const src = source?.src ?? `/api/visits/${encodeURIComponent(visitId ?? "")}/prescription-pdf`;
  const safeName = source?.safeName ?? SAFE_NAME;
  const fallbackName = source?.fallbackName ?? FALLBACK_NAME;
  const shareTitle = source?.title ?? "Prescription";
  const errorEvent: `${string}.${string}` = source?.errorEvent ?? "prescriptions.share_pdf_fetch.failed";
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    // V2-10 10-05: for a `source` PDF (the receipt), a device that cannot share a PDF file at all (desktop browsers) gets a download link instead of a
    // prefetch: nothing is rendered or fetched until the person asks. The prescription keeps its prefetch (09C), unchanged.
    if (source) {
      const id = setTimeout(() => setPhase(canSharePdfFiles() ? { kind: "idle", fetching: false } : { kind: "link" }), 0);
      return () => clearTimeout(id);
    }
    const controller = new AbortController();
    fetch(src, { cache: "no-store", credentials: "same-origin", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok || !res.headers.get("content-type")?.startsWith("application/pdf")) throw new Error("pdf_unavailable");
        const blob = await res.blob();
        const file = new File([blob], fileNameFromDisposition(res.headers.get("content-disposition"), safeName, fallbackName), { type: "application/pdf" });
        const canShare = typeof navigator.canShare === "function" && typeof navigator.share === "function" && navigator.canShare({ files: [file] });
        setPhase({ kind: "ready", file, canShare });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        reportClientError(errorEvent, err);
        setPhase({ kind: "error" });
      });
    // The bytes are dropped with the component: nothing is kept after the screen closes.
    return () => controller.abort();
  }, [source, src, safeName, fallbackName, errorEvent, attempt]);

  if (phase.kind === "error") {
    return (
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        data-share-pdf="error"
        onClick={() => {
          setPhase({ kind: "loading" });
          setAttempt((n) => n + 1);
        }}
      >
        PDF unavailable. Try again
      </Button>
    );
  }
  if (phase.kind === "link") {
    return (
      <a href={src} download className={buttonClassName({ variant, size })} data-share-pdf="download">
        <Download aria-hidden="true" className="size-4" />
        <span>Download PDF</span>
      </a>
    );
  }
  if (phase.kind === "idle") {
    const fetchAndShare = async () => {
      setNotice(null);
      setPhase({ kind: "idle", fetching: true });
      let file: File;
      try {
        const res = await fetch(src, { cache: "no-store", credentials: "same-origin" });
        if (!res.ok || !res.headers.get("content-type")?.startsWith("application/pdf")) throw new Error("pdf_unavailable");
        const blob = await res.blob();
        file = new File([blob], fileNameFromDisposition(res.headers.get("content-disposition"), safeName, fallbackName), { type: "application/pdf" });
      } catch (err: unknown) {
        reportClientError(errorEvent, err);
        setPhase({ kind: "error" });
        return;
      }
      try {
        await navigator.share({ files: [file], title: shareTitle });
        setPhase({ kind: "ready", file, canShare: true });
      } catch (err) {
        // Closing the share sheet is not a failure; a gesture lost across the fetch leaves the file ready for a second press.
        if (err instanceof DOMException && (err.name === "AbortError" || err.name === "NotAllowedError")) {
          setPhase({ kind: "ready", file, canShare: true });
          return;
        }
        reportClientError("prescriptions.share_pdf.failed", err);
        setNotice("The share sheet could not open. Download the PDF instead.");
        setPhase({ kind: "ready", file, canShare: false });
      }
    };
    return (
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        data-share-pdf="share"
        loading={phase.fetching}
        disabled={phase.fetching}
        startIcon={<Share2 />}
        onClick={() => void fetchAndShare()}
      >
        Share PDF
      </Button>
    );
  }
  if (phase.kind === "loading") {
    return (
      <Button type="button" variant={variant} size={size} className={className} data-share-pdf="loading" loading disabled>
        Preparing PDF
      </Button>
    );
  }

  const { file, canShare } = phase;
  const download = () => {
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const share = async () => {
    setNotice(null);
    try {
      await navigator.share({ files: [file], title: shareTitle });
    } catch (err) {
      // Closing the share sheet is not a failure.
      if (err instanceof DOMException && err.name === "AbortError") return;
      reportClientError("prescriptions.share_pdf.failed", err);
      setNotice("The share sheet could not open. Download the PDF instead.");
      setPhase({ kind: "ready", file, canShare: false });
    }
  };

  return (
    <span className="inline-flex flex-col gap-1">
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        data-share-pdf={canShare ? "share" : "download"}
        startIcon={canShare ? <Share2 /> : <Download />}
        onClick={canShare ? share : download}
      >
        {canShare ? "Share PDF" : "Download PDF"}
      </Button>
      {notice && (
        <span role="status" className="text-caption text-fg-muted">
          {notice}
        </span>
      )}
    </span>
  );
}

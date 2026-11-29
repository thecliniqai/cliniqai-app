"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Printer } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetContent,
  ResponsiveSheetFooter,
  ResponsiveSheetHeader,
} from "@/components/ui/responsive-sheet";
import { SharePdfButton, type SharePdfSource } from "@/components/clinical/share-pdf-button";
import { getReceiptView } from "@/features/billing/actions";
import type { GetReceiptViewResult } from "@/features/billing/service";
import { buildReceiptContent } from "@/features/billing/pdf/receipt-content";
import { ReceiptPrintPortal, ReceiptView } from "./receipt-view";

export interface ReceiptModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoiceId: string;
}

/** A name the receipt route gives (`Receipt-INV-2026-27-00001.pdf`); anything else is replaced, so a header can never put a path or a name in a file. */
const SAFE_RECEIPT_NAME = /^Receipt-[0-9A-Za-z-]+\.pdf$/;

/**
 * The receipt sheet (V2-10 10-05, P2-10, PWA-12): the receipt as the clinic prints it, from one read of the rows (`getReceiptView`: the payload the PDF is
 * drawn from, nothing stored), with
 * - Print: the browser prints the receipt alone (`ReceiptPrintPortal` + `receipt-print.css`) on the clinic's paper (A4 or A5) and margins;
 * - Share PDF on a device that can share files (`navigator.canShare({ files })`: WhatsApp, Mail, Drive, print), Download PDF everywhere else: the 09C button
 *   over the receipt route (`private, no-store`; fetched only when pressed (10-06), the bytes held in memory while the sheet is open, never stored).
 * The WhatsApp receipt link (the checkout drawer's) is unchanged.
 */
export function ReceiptModal({ isOpen, onClose, invoiceId }: ReceiptModalProps) {
  const [result, setResult] = useState<{ id: string; res: GetReceiptViewResult } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isOpen || !invoiceId) return;
    let cancelled = false;
    getReceiptView(invoiceId)
      .then((res) => {
        if (!cancelled) setResult({ id: `${invoiceId}:${attempt}`, res });
      })
      .catch(() => {
        if (!cancelled) setResult({ id: `${invoiceId}:${attempt}`, res: { success: false, error: "The receipt could not be loaded." } });
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, invoiceId, attempt]);

  const current = result?.id === `${invoiceId}:${attempt}` ? result.res : null;
  const content = useMemo(() => (current?.success ? buildReceiptContent(current.payload) : null), [current]);
  const source = useMemo<SharePdfSource>(
    () => ({
      src: `/api/invoices/${encodeURIComponent(invoiceId)}/receipt-pdf?download=true`,
      safeName: SAFE_RECEIPT_NAME,
      fallbackName: "Receipt.pdf",
      title: "Receipt",
      errorEvent: "billing.receipt_share_fetch.failed",
    }),
    [invoiceId],
  );

  return (
    <ResponsiveSheet open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <ResponsiveSheetContent size="lg" data-receipt-sheet="" aria-describedby={undefined}>
        <ResponsiveSheetHeader title="Receipt" />
        <ResponsiveSheetBody>
          {!current && (
            <div className="space-y-2" role="status" aria-label="Loading the receipt">
              <Skeleton shape="text" className="w-48" />
              <Skeleton shape="text" className="w-full" />
              <Skeleton shape="text" className="w-2/3" />
            </div>
          )}
          {current && !current.success && (
            <Alert
              tone="danger"
              action={
                <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </Button>
              }
            >
              {current.error}
            </Alert>
          )}
          {content && (
            <div data-receipt-ready="">
              <ReceiptView content={content} />
              <ReceiptPrintPortal content={content} />
            </div>
          )}
        </ResponsiveSheetBody>
        {content && (
          <ResponsiveSheetFooter>
            <Button variant="secondary" startIcon={<Printer />} onClick={() => window.print()} requiresNetwork={false}>
              Print
            </Button>
            <SharePdfButton source={source} variant="primary" />
          </ResponsiveSheetFooter>
        )}
      </ResponsiveSheetContent>
    </ResponsiveSheet>
  );
}

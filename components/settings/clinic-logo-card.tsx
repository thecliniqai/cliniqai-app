"use client";

import React, { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ImageIcon, Upload } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { logoMessage } from "@/features/clinics/logo";
import { processLogoFile, type ProcessedLogo } from "@/features/clinics/logo-image";
import { removeClinicLogoAction, uploadClinicLogoAction } from "@/features/clinics/logo-actions";
import { bytesToBase64 } from "@/features/signatures/png";
import type { ClinicLogoState } from "@/features/clinics/logo-queries";

/**
 * Settings → Clinic → Logo (CLQ-33, PO 2026-12-20). Owner and admin only (the page shows the card to clinic:manage alone; the actions and the
 * database refuse anyone else). The chosen image is cleaned up in the browser (empty edges trimmed, fitted within 600 × 200 px, PNG or JPEG,
 * at most 256 KB), previewed, and saved only when "Save logo" is pressed. The logo prints on blank-paper prescriptions inside a fixed box, never
 * stretched and never taller than the header; pre-printed stationery carries its own.
 */
export function ClinicLogoCard({ initial }: { initial: ClinicLogoState }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [current, setCurrent] = useState<string | null>(initial.dataUrl);
  const [candidate, setCandidate] = useState<Extract<ProcessedLogo, { ok: true }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setNotice("");
    setBusy(true);
    try {
      const processed = await processLogoFile(file);
      if (!processed.ok) {
        setError(logoMessage(processed.reason));
        return;
      }
      setCandidate(processed);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!candidate) return;
    setBusy(true);
    setError(null);
    try {
      const res = await uploadClinicLogoAction({ data: bytesToBase64(candidate.bytes) });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setCurrent(candidate.dataUrl);
      setCandidate(null);
      setNotice("Logo saved. Prescriptions printed on blank paper show it from now on.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await removeClinicLogoAction();
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setCurrent(null);
      setNotice("Logo removed.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-clinic-logo="">
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 items-center justify-center rounded-lg border border-accent-border bg-accent-tint text-accent">
            <ImageIcon className="size-4" aria-hidden="true" />
          </div>
          <div>
            <CardTitle>Clinic logo</CardTitle>
            <CardDescription>Printed at the top of prescriptions on blank paper, in a small fixed box next to the clinic&apos;s name.</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <section aria-labelledby="clinic-logo-current" className="space-y-2">
          <h3 id="clinic-logo-current" className="text-label text-fg-secondary">
            Current logo
          </h3>
          {current ? (
            <div className="flex min-h-20 items-center justify-center rounded-lg border border-border bg-surface p-3" data-logo-current="">
              {/* eslint-disable-next-line @next/next/no-img-element -- a data URL of the clinic's own checked image */}
              <img src={current} alt="Your clinic's current logo" className="max-h-16 max-w-full object-contain" />
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-border p-3 text-body-sm text-fg-muted" data-logo-none="">
              No logo. Prescriptions show the clinic&apos;s name only.
            </p>
          )}
        </section>

        {candidate && (
          <section aria-labelledby="clinic-logo-new" className="space-y-2 rounded-lg border border-accent-border bg-accent-tint p-3" data-logo-candidate="">
            <h3 id="clinic-logo-new" className="text-label text-fg">
              New logo
            </h3>
            <div className="flex min-h-20 items-center justify-center rounded-md border border-border bg-surface p-3">
              {/* eslint-disable-next-line @next/next/no-img-element -- a data URL preview of the processed image */}
              <img src={candidate.dataUrl} alt="Your new logo" className="max-h-16 max-w-full object-contain" data-logo-preview="" />
            </div>
            <p className="text-body-sm text-fg-secondary">
              Trimmed and resized to {candidate.width} × {candidate.height} px. It is not used until you save it.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={save} disabled={busy} data-logo-save="">
                Save logo
              </Button>
              <Button type="button" variant="secondary" onClick={() => setCandidate(null)} disabled={busy}>
                Discard
              </Button>
            </div>
          </section>
        )}

        {error && (
          <p role="alert" className="text-body-sm text-danger-fg" data-logo-error="">
            {error}
          </p>
        )}
        {/* Always present, so screen readers announce the text when it appears. */}
        <p role="status" className="text-body-sm text-success-fg empty:hidden" data-logo-notice="">
          {notice}
        </p>

        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={candidate ? "secondary" : "primary"} onClick={() => fileRef.current?.click()} disabled={busy} data-logo-upload="">
            <Upload aria-hidden="true" className="size-4" />
            {current ? "Replace logo" : "Upload logo"}
          </Button>
          {current ? (
            <Button type="button" variant="danger-quiet" onClick={() => setConfirmRemove(true)} disabled={busy} data-logo-remove="">
              Remove
            </Button>
          ) : null}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={onFile}
            data-logo-file=""
          />
        </div>
        <p className="text-body-sm text-fg-muted">PNG or JPG. Empty edges are trimmed; a wide logo works best.</p>
      </CardContent>

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogTitle>Remove the clinic logo?</AlertDialogTitle>
          <AlertDialogDescription>
            Prescriptions printed from now on show the clinic&apos;s name only. Prescriptions already signed keep the copy that was saved.
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction onClick={remove}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

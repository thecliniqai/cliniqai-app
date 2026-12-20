"use client";

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { PenLine, QrCode, Upload } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { SignaturePad } from "@/components/signatures/signature-pad";
import { processingMessage, processSignatureFile, type ProcessedSignature } from "@/features/signatures/image";
import { bytesToBase64 } from "@/features/signatures/png";
import {
  activateSignatureAction,
  discardPendingSignatureAction,
  removeSignatureAction,
  setPrintSignatureAction,
  signatureCaptureStatusAction,
  stageSignatureAction,
  startSignatureCaptureAction,
} from "@/features/signatures/actions";
import { recentAuthRefusal } from "@/lib/auth/recent-auth-rules";
import type { MySignatureState } from "@/features/signatures/queries";

/**
 * CLQ-32: Profile → "My signature" (plan "Doctor profile → My signature"; PO D2, D3, D4, D6). Shown to doctors only (the page passes
 * no state otherwise).
 * - Desktop (a fine pointer): "Upload a photo or scan" and "Sign on my phone" (a QR code; the phone's upload shows here within
 *   about 2 seconds: the card polls the capture's status while the code is open).
 * - Phone and tablet (a coarse pointer): "Draw" (the full-screen pad) and "Upload".
 * Every new image is a preview first (pending, never on a prescription); "Use this signature" makes it active after the password
 * re-check (the re-auth dialog, `useRecentAuth().guarded`). Remove, and "Print my signature too" (off by default).
 */

const POLL_MS = 2000;

function useCoarsePointer(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia("(pointer: coarse)");
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia("(pointer: coarse)").matches,
    () => false,
  );
}

type Pending = { sha256: string; dataUrl: string; source: string };
type Capture = { captureId: string; url: string; qrDataUrl: string; expiresAt: string; issuedAt: string };

const SOURCE_LABEL: Record<string, string> = { upload: "Uploaded", draw: "Drawn", phone: "Signed on your phone" };

export function MySignatureCard({ initial }: { initial: MySignatureState }) {
  const router = useRouter();
  const coarse = useCoarsePointer();
  const { guarded, dialog } = useRecentAuth();
  const [pending, setPending] = useState<Pending | null>(initial.pending);
  const [capture, setCapture] = useState<Capture | null>(null);
  const [captureExpired, setCaptureExpired] = useState(false);
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [printSignature, setPrintSignature] = useState(initial.printSignature);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // While a QR code is open: poll for the phone's upload, and stop at the code's expiry.
  useEffect(() => {
    if (!capture) return;
    let stopped = false;
    let timer = 0;
    // The code's 10 minutes counted on this device's clock from when it was shown (a skewed clock does not end it early).
    const expiresAt = Date.now() + Math.max(0, Math.min(10 * 60_000, Date.parse(capture.expiresAt) - Date.parse(capture.issuedAt)));
    const tick = async () => {
      if (stopped) return;
      if (Date.now() >= expiresAt) {
        setCaptureExpired(true);
        return;
      }
      try {
        const result = await signatureCaptureStatusAction({ captureId: capture.captureId });
        if (stopped) return;
        if (result.ok && result.pending) {
          setPending({ sha256: result.pending.sha256, dataUrl: result.pending.dataUrl, source: result.pending.source });
          setCapture(null);
          setNotice("Your signature arrived from the phone. Check it, then use it.");
          return;
        }
      } catch {
        // A failed poll is retried on the next tick.
      }
      timer = window.setTimeout(tick, POLL_MS);
    };
    timer = window.setTimeout(tick, POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [capture]);

  const stage = useCallback(async (processed: Extract<ProcessedSignature, { ok: true }>, source: "upload" | "draw") => {
    const result = await stageSignatureAction({ png: bytesToBase64(processed.bytes), source });
    if (!result.ok) {
      setError(result.message);
      return false;
    }
    setPending({ sha256: result.sha256, dataUrl: processed.dataUrl, source });
    setCapture(null);
    setNotice(null);
    return true;
  }, []);

  const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const processed = await processSignatureFile(file);
      if (!processed.ok) {
        setError(processingMessage(processed.reason));
        return;
      }
      await stage(processed, "upload");
    } catch {
      setError("Could not read that file. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const onDrawn = async (processed: Extract<ProcessedSignature, { ok: true }>) => {
    setBusy(true);
    setError(null);
    try {
      if (await stage(processed, "draw")) setPadOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const startCapture = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await startSignatureCaptureAction();
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setCaptureExpired(false);
      setCapture({ captureId: result.captureId, url: result.url, qrDataUrl: result.qrDataUrl, expiresAt: result.expiresAt, issuedAt: result.issuedAt });
    } catch {
      setError("Could not make a QR code. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const activate = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setError(null);
    try {
      const sha256 = pending.sha256;
      const result = await guarded(() => activateSignatureAction({ sha256 }));
      if (!result.ok) {
        setError(recentAuthRefusal(result) ? "Confirm it's you to use the new signature." : result.message);
        return;
      }
      setPending(null);
      setNotice("Signature saved. It is used on prescriptions you sign from now on.");
      router.refresh();
    } catch {
      setError("Could not save the signature. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await discardPendingSignatureAction();
      if (!result.ok) setError(result.message);
      else {
        setPending(null);
        setNotice(null);
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setConfirmRemove(false);
    setBusy(true);
    setError(null);
    try {
      const result = await removeSignatureAction();
      if (!result.ok) setError(result.message);
      else {
        // remove_doctor_signature also clears the pending slot.
        setPending(null);
        setCapture(null);
        setNotice("Signature removed. WhatsApp prescriptions show the electronic-signature stamp instead.");
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const togglePrint = async (next: boolean) => {
    setPrintSignature(next);
    setError(null);
    const result = await setPrintSignatureAction({ enabled: next });
    if (!result.ok) {
      setPrintSignature(!next);
      setError(result.message);
    }
  };

  const active = initial.active;

  return (
    <Card data-my-signature="">
      <CardHeader>
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 items-center justify-center rounded-lg border border-accent-border bg-accent-tint text-accent">
            <PenLine className="size-4" aria-hidden="true" />
          </div>
          <div>
            <CardTitle id="my-signature-title">My signature</CardTitle>
            <CardDescription>Shown on prescriptions sent on WhatsApp, above &ldquo;Electronically signed by&rdquo;.</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <section aria-labelledby="my-signature-current" className="space-y-2">
          <h3 id="my-signature-current" className="text-label text-fg-secondary">
            Current signature
          </h3>
          {active ? (
            <div className="flex min-h-24 items-center justify-center rounded-lg border border-border bg-surface p-3" data-signature-current="">
              {active.dataUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- a data URL of the doctor's own image; next/image adds nothing here
                <img src={active.dataUrl} alt="Your current signature" className="max-h-24 max-w-full object-contain" />
              ) : (
                <p className="text-body-sm text-fg-muted">Your signature is saved but could not be shown right now.</p>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-border p-3 text-body-sm text-fg-muted" data-signature-none="">
              No signature yet. Prescriptions sent on WhatsApp carry an &ldquo;Electronically signed by&rdquo; stamp instead.
            </p>
          )}
        </section>

        {pending && (
          <section aria-labelledby="my-signature-new" className="space-y-2 rounded-lg border border-accent-border bg-accent-tint p-3" data-signature-pending="">
            <h3 id="my-signature-new" className="text-label text-fg">
              New signature ({SOURCE_LABEL[pending.source] ?? "Uploaded"})
            </h3>
            <div className="flex min-h-24 items-center justify-center rounded-md border border-border bg-surface p-3">
              {/* eslint-disable-next-line @next/next/no-img-element -- a data URL preview of the pending image */}
              <img src={pending.dataUrl} alt="Your new signature" className="max-h-24 max-w-full object-contain" data-signature-preview="" />
            </div>
            <p className="text-body-sm text-fg-secondary">It is not used until you confirm. You will be asked for your password.</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={activate} disabled={busy} data-signature-use="">
                Use this signature
              </Button>
              <Button type="button" variant="secondary" onClick={discard} disabled={busy}>
                Discard
              </Button>
            </div>
          </section>
        )}

        {capture && (
          <section aria-labelledby="my-signature-qr" className="space-y-2 rounded-lg border border-border p-3" data-signature-capture="" data-capture-url={capture.url}>
            <h3 id="my-signature-qr" className="text-label text-fg">
              Sign on your phone
            </h3>
            {captureExpired ? (
              <p className="text-body-sm text-fg-secondary" data-capture-expired="">
                This QR code has expired. Get a new one to try again.
              </p>
            ) : (
              <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                {/* eslint-disable-next-line @next/next/no-img-element -- an SVG data URL generated on the server */}
                <img src={capture.qrDataUrl} alt="QR code that opens the signature page on your phone" className="size-44 shrink-0 rounded-md border border-border bg-surface" />
                <ol className="list-decimal space-y-1 ps-5 text-body-sm text-fg-secondary">
                  <li>Scan the code with your phone&apos;s camera.</li>
                  <li>Sign with your finger and tap Upload.</li>
                  <li>Your signature appears here. Check it and tap &ldquo;Use this signature&rdquo;.</li>
                  <li>The code works once and expires in 10 minutes.</li>
                </ol>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {captureExpired && (
                <Button type="button" onClick={startCapture} disabled={busy}>
                  Get a new code
                </Button>
              )}
              <Button type="button" variant="secondary" onClick={() => setCapture(null)} disabled={busy}>
                Close
              </Button>
            </div>
          </section>
        )}

        {error && (
          <p role="alert" className="text-body-sm text-danger-fg" data-signature-error="">
            {error}
          </p>
        )}
        {/* Always present, so screen readers announce the text when it appears. */}
        <p role="status" className="text-body-sm text-success-fg empty:hidden" data-signature-notice="">
          {notice}
        </p>

        <div className="flex flex-wrap gap-2">
          {coarse ? (
            <Button type="button" onClick={() => setPadOpen(true)} disabled={busy} data-signature-draw="">
              <PenLine aria-hidden="true" className="size-4" />
              Draw
            </Button>
          ) : null}
          <Button type="button" variant={coarse ? "secondary" : "primary"} onClick={() => fileRef.current?.click()} disabled={busy} data-signature-upload="">
            <Upload aria-hidden="true" className="size-4" />
            {coarse ? "Upload" : "Upload a photo or scan"}
          </Button>
          {!coarse ? (
            <Button type="button" variant="secondary" onClick={startCapture} disabled={busy} data-signature-phone="">
              <QrCode aria-hidden="true" className="size-4" />
              Sign on my phone
            </Button>
          ) : null}
          {active ? (
            <Button type="button" variant="danger-quiet" onClick={() => setConfirmRemove(true)} disabled={busy} data-signature-remove="">
              Remove
            </Button>
          ) : null}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={onFile}
            data-signature-file=""
          />
        </div>

        <div className="border-t border-border-subtle pt-3">
          <Switch
            label="Print my signature too"
            checked={printSignature}
            onCheckedChange={togglePrint}
            data-signature-print=""
          />
          <p className="mt-1 text-body-sm text-fg-muted">Off: printed prescriptions keep a blank space for your pen signature.</p>
        </div>
      </CardContent>

      {padOpen && <SignaturePad open onCancel={() => setPadOpen(false)} onDone={onDrawn} busy={busy} error={error} doneLabel="Save" />}

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogTitle>Remove your signature?</AlertDialogTitle>
          <AlertDialogDescription>
            Prescriptions you sign from now on carry the electronic-signature stamp instead. Prescriptions already signed keep theirs.
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep</AlertDialogCancel>
            <AlertDialogAction onClick={remove}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {dialog}
    </Card>
  );
}

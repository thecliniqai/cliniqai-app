"use client";

import React, { useRef, useState } from "react";
import { PenLine, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  PublicCard,
  PublicPage,
  PublicStateCard,
} from "@/components/public/public-page";
import { SignaturePad } from "@/components/signatures/signature-pad";
import {
  processingMessage,
  processSignatureFile,
  type ProcessedSignature,
} from "@/features/signatures/image";
import { formatDoctorName } from "@/lib/doctor-name";

/**
 * CLQ-32: the phone side of "Sign on my phone" (`/s/<token>`). "Signature for Dr. <first name>", then Sign (the full-screen pad) or
 * Upload a photo; the processed PNG is posted to `/api/s/<token>` (the token is the only authorisation). States: ready, sent, used,
 * exhausted, expired, invalid. The image only becomes the doctor's signature after they confirm it on the computer.
 */
type State = "ready" | "sent" | "used" | "exhausted" | "expired" | "invalid";

export function PhoneSignatureCapture({
  token,
  firstName,
}: {
  token: string;
  firstName: string | null;
}) {
  const [state, setState] = useState<State>("ready");
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const send = async (
    processed: Extract<ProcessedSignature, { ok: true }>
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/s/${token}`, {
        method: "POST",
        headers: { "content-type": "image/png" },
        body: new Blob([processed.bytes as BlobPart], { type: "image/png" }),
        cache: "no-store",
        credentials: "omit",
      });
      if (response.ok) {
        setState("sent");
        setPadOpen(false);
        return true;
      }
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        state?: string;
      };
      if (response.status === 410) {
        setState(
          body.state === "used"
            ? "used"
            : body.state === "exhausted"
              ? "exhausted"
              : "expired"
        );
        setPadOpen(false);
      } else if (response.status === 404) {
        setState("invalid");
        setPadOpen(false);
      } else {
        setError(body.error ?? "Could not upload the signature. Try again.");
      }
      return false;
    } catch {
      setError(
        "Could not upload the signature. Check your connection and try again."
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || busy) return;
    setError(null);
    const processed = await processSignatureFile(file);
    if (!processed.ok) {
      setError(processingMessage(processed.reason));
      return;
    }
    await send(processed);
  };

  if (state === "sent") {
    return (
      <PublicPage>
        <PublicStateCard state="sent" tone="success" title="Signature sent">
          Go back to the computer, check your signature and tap &ldquo;Use this
          signature&rdquo;. You can close this page.
        </PublicStateCard>
      </PublicPage>
    );
  }
  if (
    state === "used" ||
    state === "exhausted" ||
    state === "expired" ||
    state === "invalid"
  ) {
    return (
      <PublicPage>
        <PublicStateCard
          state={state}
          tone={state === "invalid" ? "danger" : "warning"}
          title={
            state === "used"
              ? "This link was already used"
              : state === "exhausted"
                ? "Too many tries with this link"
                : state === "expired"
                  ? "This link has expired"
                  : "This link is not valid"
          }
        >
          Choose &ldquo;Sign on my phone&rdquo; again on the computer for a new
          QR code.
        </PublicStateCard>
      </PublicPage>
    );
  }

  return (
    <PublicPage>
      <PublicCard data-public-state="ready" className="flex flex-col gap-4">
        <div>
          <h1 className="text-title-2 text-fg" data-signature-for="">
            {firstName
              ? `Signature for ${formatDoctorName(firstName)}`
              : "Signature for the doctor"}
          </h1>
          <p className="mt-1 text-body-sm text-fg-secondary">
            Sign with your finger, or upload a photo of your signature on white
            paper.
          </p>
        </div>
        {error && !padOpen && (
          <p
            role="alert"
            className="text-body-sm text-danger-fg"
            data-signature-error=""
          >
            {error}
          </p>
        )}
        <div className="flex flex-col gap-2">
          <Button
            type="button"
            size="lg"
            onClick={() => setPadOpen(true)}
            disabled={busy}
            data-signature-draw=""
          >
            <PenLine aria-hidden="true" className="size-4" />
            Sign here
          </Button>
          <Button
            type="button"
            size="lg"
            variant="secondary"
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            data-signature-upload=""
          >
            <Upload aria-hidden="true" className="size-4" />
            Upload a photo
          </Button>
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
      </PublicCard>
      {padOpen && (
        <SignaturePad
          open
          title={
            firstName ? `Signature for ${formatDoctorName(firstName)}` : "Your signature"
          }
          doneLabel="Upload"
          busy={busy}
          error={error}
          onCancel={() => setPadOpen(false)}
          onDone={async (processed) => {
            await send(processed);
          }}
        />
      )}
    </PublicPage>
  );
}

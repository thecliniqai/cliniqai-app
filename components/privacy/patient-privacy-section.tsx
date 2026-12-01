"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { createPrivacyRequest, liftPatientRestriction } from "@/features/privacy/actions";
import { KIND_LABELS, PRIVACY_REQUEST_KINDS, type PrivacyRequestKind, type PrivacyRequestRow } from "@/features/privacy/schema";
import { useCommand } from "@/lib/commands/use-command";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { DecideRequestDialog, type DecidableRequest } from "./decide-request-dialog";
import { OverdueBadge, RequestStatusBadge } from "./request-status-badge";
import { WithdrawRequestButton } from "./withdraw-request-button";

export interface PatientPrivacySectionProps {
  patientId: string;
  restricted: boolean;
  erased: boolean;
  requests: Array<PrivacyRequestRow & { note: string | null }>;
  /** The clinic owner (`privacy:decide`): decides requests and lifts a restriction. */
  isOwner: boolean;
  currentUserId: string;
}

const NOTE_MAX = 1000;
const REASON_MIN = 3;
const REASON_MAX = 500;

/**
 * The patient record's "Privacy" card (V2-13 13-02; P1-11, D-9, D-10), for `privacy:request` holders: the restriction state, the patient's requests
 * (kind, status, received, due), "Record a request", Withdraw for the requester's own open requests (and the owner's), and, for the owner, Decide and
 * Lift restriction. Every write is one command through `useCommand`; the page is read again on success.
 */
export function PatientPrivacySection({ patientId, restricted, erased, requests, isOwner, currentUserId }: PatientPrivacySectionProps) {
  const timeZone = useClinicTimeZone();
  const [deciding, setDeciding] = useState<DecidableRequest | null>(null);

  return (
    <Card data-testid="privacy-section">
      <CardHeader>
        <CardTitle className="text-title-3">Privacy requests</CardTitle>
        <CardDescription>
          Record what the patient asks for: to see or correct their data, to be erased, a grievance or a consent withdrawal. The owner decides each
          request within 30 days.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {restricted && (
          <p className="text-body-sm font-semibold text-warning-fg">{erased ? "Erasure scheduled or done." : "Record restricted."}</p>
        )}

        {requests.length === 0 ? (
          <p className="text-body-sm text-fg-muted">No privacy request has been recorded for this patient.</p>
        ) : (
          <ul aria-label="This patient's privacy requests" className="flex flex-col divide-y divide-border rounded-md border border-border">
            {requests.map((r) => {
              const canWithdraw = (r.status === "received" || r.status === "scheduled") && (isOwner || r.requestedBy === currentUserId);
              const canDecide = isOwner && r.status === "received";
              return (
                <li key={r.id} data-testid={`privacy-row-${r.id}`} className="flex min-w-0 flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-start sm:gap-4">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-body font-semibold">{KIND_LABELS[r.kind]}</span>
                      <RequestStatusBadge status={r.status} />
                      {r.overdue && <OverdueBadge />}
                    </div>
                    <p className="text-body-sm text-fg-secondary">
                      Received {clinicDateText(r.receivedAt, timeZone)} · Due {clinicDateText(r.dueAt, timeZone)}
                    </p>
                    {r.note && <p className="text-body-sm break-words text-fg-secondary">{r.note}</p>}
                  </div>
                  {(canDecide || canWithdraw) && (
                    <div className="flex shrink-0 flex-wrap items-start gap-2">
                      {canDecide && (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => setDeciding({ id: r.id, kind: r.kind, requestedBy: r.requestedBy })}
                          data-testid={`privacy-decide-${r.id}`}
                        >
                          Decide
                        </Button>
                      )}
                      {canWithdraw && <WithdrawRequestButton requestId={r.id} scheduled={r.status === "scheduled"} />}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <RecordRequestForm patientId={patientId} />

        {isOwner && restricted && !erased && <LiftRestriction patientId={patientId} />}
      </CardContent>

      {isOwner && <DecideRequestDialog request={deciding} currentUserId={currentUserId} onOpenChange={(open) => !open && setDeciding(null)} />}
    </Card>
  );
}

function RecordRequestForm({ patientId }: { patientId: string }) {
  const router = useRouter();
  const create = useCommand();
  const [kind, setKind] = useState<PrivacyRequestKind | "">("");
  const [note, setNote] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaved(false);
    if (!kind) {
      setFieldError("Choose the kind of request.");
      return;
    }
    setFieldError(null);
    const trimmed = note.trim();
    const result = await create.run((clientRequestId) =>
      createPrivacyRequest({ patientId, kind, ...(trimmed ? { note: trimmed } : {}) }, clientRequestId),
    );
    if (result.ok) {
      setKind("");
      setNote("");
      setSaved(true);
      router.refresh();
    }
  };

  const edited = () => {
    setSaved(false);
    create.reset();
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 border-t border-border pt-4" aria-labelledby={`privacy-record-${patientId}`}>
      <h3 id={`privacy-record-${patientId}`} className="text-body font-semibold">
        Record a request
      </h3>
      {saved && <Alert tone="success">Request recorded. It is due in 30 days.</Alert>}
      <Field htmlFor={`privacy-record-kind-${patientId}`} label="Kind of request" required error={fieldError ?? undefined}>
        <NativeSelect
          data-testid="privacy-record-kind"
          value={kind}
          wrapperClassName="sm:max-w-80"
          onChange={(e) => {
            setKind(e.target.value as PrivacyRequestKind | "");
            setFieldError(null);
            edited();
          }}
        >
          <option value="">Choose…</option>
          {PRIVACY_REQUEST_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field htmlFor={`privacy-record-note-${patientId}`} label="Note" optional hint="What the patient asked for, in a few words. No other patient's details.">
        <Textarea
          data-testid="privacy-record-note"
          value={note}
          maxLength={NOTE_MAX}
          onChange={(e) => {
            setNote(e.target.value);
            edited();
          }}
        />
      </Field>
      {create.error && (
        <Alert tone="danger">
          {create.error.message}
          {create.unresolved && (
            <Button type="button" size="sm" variant="secondary" className="ml-2" onClick={() => create.startOver()}>
              Start over
            </Button>
          )}
        </Alert>
      )}
      <div>
        <Button type="submit" variant="secondary" loading={create.pending} data-testid="privacy-record-submit">
          Record request
        </Button>
      </div>
    </form>
  );
}

function LiftRestriction({ patientId }: { patientId: string }) {
  const router = useRouter();
  const lift = useCommand();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = reason.trim();
    if (trimmed.length < REASON_MIN || trimmed.length > REASON_MAX) {
      setFieldError(`Give a reason of ${REASON_MIN} to ${REASON_MAX} characters.`);
      return;
    }
    setFieldError(null);
    const result = await lift.run((clientRequestId) => liftPatientRestriction({ patientId, reason: trimmed }, clientRequestId));
    if (result.ok) {
      setOpen(false);
      setReason("");
      router.refresh();
    }
  };

  if (!open) {
    return (
      <div className="border-t border-border pt-4">
        <Button type="button" variant="secondary" onClick={() => setOpen(true)} data-testid="privacy-lift">
          Lift restriction
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 border-t border-border pt-4" aria-labelledby={`privacy-lift-${patientId}`}>
      <h3 id={`privacy-lift-${patientId}`} className="text-body font-semibold">
        Lift restriction
      </h3>
      <p className="text-body-sm text-fg-secondary">The record becomes visible to the care team again and can be changed. Messages follow the patient&apos;s consent again.</p>
      <Field htmlFor={`privacy-lift-reason-${patientId}`} label="Reason" required error={fieldError ?? undefined}>
        <Textarea
          data-testid="privacy-lift-reason"
          value={reason}
          maxLength={REASON_MAX}
          onChange={(e) => {
            setReason(e.target.value);
            lift.reset();
          }}
        />
      </Field>
      {lift.error && <Alert tone="danger">{lift.error.message}</Alert>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={lift.pending}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={lift.pending} data-testid="privacy-lift-submit">
          Lift restriction
        </Button>
      </div>
    </form>
  );
}

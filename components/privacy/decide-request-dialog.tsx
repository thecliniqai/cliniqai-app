"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { RadioGroup } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { decidePrivacyRequest } from "@/features/privacy/actions";
import {
  COOLOFF_NOTE,
  DECISION_HELP,
  DECISION_LABELS,
  KIND_LABELS,
  type PrivacyDecision,
  type PrivacyRequestKind,
} from "@/features/privacy/schema";
import { useCommand } from "@/lib/commands/use-command";

/** What the dialog needs of a request (a register row or a row of the patient record). */
export interface DecidableRequest {
  id: string;
  kind: PrivacyRequestKind;
  requestedBy: string;
}

export interface DecideRequestDialogProps {
  request: DecidableRequest | null;
  /** The signed-in owner: when they also recorded an erasure request, the erasure waits out the 24-hour cool-off (D-2). */
  currentUserId: string;
  onOpenChange: (open: boolean) => void;
}

const REASON_MIN = 3;
const REASON_MAX = 500;

/** The choices per kind: an erasure request is restricted, erased or rejected; any other request is fulfilled or rejected. */
export function decisionsFor(kind: PrivacyRequestKind): PrivacyDecision[] {
  return kind === "erasure" ? ["restrict", "erase", "reject"] : ["fulfil", "reject"];
}

/**
 * The owner's decision on a privacy request (V2-13 13-02; D-2, D-9, D-10): the choice, what it does, and the reason (3 to 500 characters), sent as one
 * `privacy_request_decide` command through `useCommand` (a retry after a lost response replays the first result). The page is read again on success.
 */
export function DecideRequestDialog({ request, currentUserId, onOpenChange }: DecideRequestDialogProps) {
  return (
    <Dialog open={request !== null} onOpenChange={onOpenChange}>
      {request && <DecideBody key={request.id} request={request} currentUserId={currentUserId} onClose={() => onOpenChange(false)} />}
    </Dialog>
  );
}

function DecideBody({ request, currentUserId, onClose }: { request: DecidableRequest; currentUserId: string; onClose: () => void }) {
  const router = useRouter();
  const decide = useCommand();
  const choices = decisionsFor(request.kind);
  const [decision, setDecision] = useState<PrivacyDecision | "">("");
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const busy = decide.pending;
  const holdWhileBusy = (event: Event) => {
    if (busy) event.preventDefault();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = reason.trim();
    if (!decision) {
      setFieldError("Choose a decision.");
      return;
    }
    if (trimmed.length < REASON_MIN || trimmed.length > REASON_MAX) {
      setFieldError(`Give a reason of ${REASON_MIN} to ${REASON_MAX} characters.`);
      return;
    }
    setFieldError(null);
    const result = await decide.run((clientRequestId) =>
      decidePrivacyRequest({ requestId: request.id, decision, reason: trimmed }, clientRequestId),
    );
    if (result.ok) {
      onClose();
      router.refresh();
    }
  };

  const showCooloff = decision === "erase" && request.requestedBy === currentUserId;
  const error = decide.error?.message ?? null;

  return (
    <DialogContent
      size="md"
      closeLabel="Close"
      showClose={!busy}
      dirty={reason.trim().length > 0 && !busy}
      onEscapeKeyDown={holdWhileBusy}
      onInteractOutside={holdWhileBusy}
      data-testid="privacy-decide-dialog"
    >
      <DialogHeader>
        <DialogTitle>Decide the request</DialogTitle>
        <DialogDescription>{KIND_LABELS[request.kind]} request. Record the decision and the reason you will give the patient.</DialogDescription>
      </DialogHeader>
      <form onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-3">
        <DialogBody className="flex flex-col gap-4">
          <RadioGroup
            label="Decision"
            orientation="vertical"
            value={decision}
            onValueChange={(value) => {
              setDecision(value as PrivacyDecision);
              decide.reset();
            }}
            options={choices.map((d) => ({
              value: d,
              label: <span data-testid={`privacy-decision-${d}`}>{DECISION_LABELS[d]}</span>,
            }))}
          />
          {decision && (
            <p className="text-body-sm text-fg-secondary" aria-live="polite">
              {DECISION_HELP[decision]}
            </p>
          )}
          {showCooloff && (
            <Alert tone="info" live="off">
              {COOLOFF_NOTE}
            </Alert>
          )}
          <Field htmlFor={`privacy-reason-${request.id}`} label="Reason" required hint="The reason you will tell the patient.">
            <Textarea
              data-testid="privacy-reason"
              value={reason}
              maxLength={REASON_MAX}
              onChange={(e) => {
                setReason(e.target.value);
                decide.reset();
              }}
            />
          </Field>
          {(fieldError || error) && (
            <Alert tone="danger">
              {fieldError ?? error}
              {!fieldError && decide.unresolved && (
                <Button type="button" size="sm" variant="secondary" className="ml-2" onClick={() => decide.startOver()}>
                  Start over
                </Button>
              )}
            </Alert>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} data-testid="privacy-decide-submit">
            Save decision
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

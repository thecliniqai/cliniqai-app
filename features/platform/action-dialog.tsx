"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { en } from "@/messages/en";
import type { PlatformActionResult } from "./actions";

/**
 * V2-13c 13C-02: every portal write opens this dialog: the action's own fields (children), a before/after preview, a required
 * reason (1..500 characters, recorded in the platform audit log) where the RPC takes one, and the refusal's fixed text on screen.
 * Success closes the dialog and refreshes the server page (the action also revalidates it).
 */
export interface ActionDialogProps {
  triggerLabel: string;
  /** Accessible name of the trigger when the visible label is shared by several rows ("Revoke"). */
  triggerAriaLabel?: string;
  triggerVariant?: "primary" | "secondary" | "danger-quiet" | "soft";
  title: string;
  description?: React.ReactNode;
  submitLabel: string;
  submitVariant?: "primary" | "danger";
  /** The action's fields. */
  children?: React.ReactNode;
  /** "Trial ends 10 Dec 2026 → 17 Dec 2026". */
  preview?: React.ReactNode;
  /** False while the fields are incomplete (the reason is checked here). */
  ready?: boolean;
  /** False for an RPC that records no reason (price versions, availability). */
  withReason?: boolean;
  /** Runs the server action with the trimmed reason; a refusal's fixed message is shown in the dialog. */
  onSubmit: (reason: string) => Promise<PlatformActionResult>;
  /** Called on open, so the fields start from the current values. */
  onOpen?: () => void;
  dataAttr?: string;
}

export function ActionDialog({
  triggerLabel,
  triggerAriaLabel,
  triggerVariant = "secondary",
  title,
  description,
  submitLabel,
  submitVariant = "primary",
  children,
  preview,
  ready = true,
  withReason = true,
  onSubmit,
  onOpen,
  dataAttr,
}: ActionDialogProps) {
  const t = en.platform.action;
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const reasonOk = !withReason || (reason.trim().length >= 1 && reason.trim().length <= 500);

  const onOpenChange = (next: boolean) => {
    if (next) {
      setReason("");
      setError(null);
      onOpen?.();
    }
    setOpen(next);
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || !reasonOk || pending) return;
    startTransition(async () => {
      setError(null);
      try {
        const res = await onSubmit(reason.trim());
        if (!res.ok) {
          setError(res.message);
          return;
        }
        setOpen(false);
        router.refresh();
      } catch {
        setError(en.platform.errors.unavailable);
      }
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant={triggerVariant} size="sm" aria-label={triggerAriaLabel}>
          {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent size="lg" {...(dataAttr ? { [`data-${dataAttr}`]: "" } : {})}>
        <form onSubmit={submit} className="flex flex-col gap-3" noValidate>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
          <DialogBody>
            {children}
            {preview ? (
              <p className="rounded-md border border-border bg-surface-soft px-3 py-2 text-body-sm tabular-nums" data-action-preview>
                {preview}
              </p>
            ) : null}
            {withReason ? (
              <Field label={t.reason} hint={t.reason_hint} required>
                <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={2} />
              </Field>
            ) : null}
            {error ? (
              <Alert tone="danger" live="alert">
                {error}
              </Alert>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              {t.cancel}
            </Button>
            <Button type="submit" variant={submitVariant} loading={pending} disabled={!ready || !reasonOk}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

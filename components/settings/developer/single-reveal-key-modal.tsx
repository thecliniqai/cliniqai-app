"use client";

import React, { useState } from "react";
import { Check, Copy, AlertTriangle, ShieldCheck } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { reportClientError } from "@/lib/log/client";

/**
 * Shows a secret exactly once (an API key at create, a webhook signing secret at create or rotate; 12A-05, D-16): the
 * value lives only in this dialog's props and is gone when it closes; no list or detail shows it again.
 */
export interface SingleRevealKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
  keyDetails: {
    name: string;
    rawKey: string;
  } | null;
  title?: string;
  secretLabel?: string;
  /** Extra line under the warning (e.g. how long a rotated-out secret stays valid). */
  note?: string;
}

export function SingleRevealKeyModal({
  isOpen,
  onClose,
  keyDetails,
  title = "API key created",
  secretLabel = "API key",
  note,
}: SingleRevealKeyModalProps) {
  const [copied, setCopied] = useState(false);

  if (!keyDetails) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(keyDetails.rawKey);
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, 2000);
    } catch (err) {
      reportClientError("apikeys.copy.failed", err);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent size="lg" closeLabel="Close dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{`For "${keyDetails.name}".`}</DialogDescription>
        </DialogHeader>
      <div className="space-y-6">
        {/* Amber Security Warning Banner (06-UI-SPEC.md §1.3) */}
        <div className="bg-warning-bg border border-warning-border rounded-xl p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-warning-fg shrink-0 mt-0.5" />
          <div className="text-sm text-warning-fg leading-relaxed">
            <span className="font-semibold block mb-0.5">Copy it now: it is shown only once.</span>
            It will never be displayed again. If you lose it, create a new one.
            {note ? <span className="block mt-1">{note}</span> : null}
          </div>
        </div>

        {/* Secret Key Display Box */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-fg-secondary uppercase tracking-wider block">{secretLabel}</p>
          <div data-testid="revealed-secret" className="relative font-mono text-xs font-semibold bg-surface-soft border border-border-strong rounded-xl p-4 select-all overflow-x-auto break-all text-fg tabular-nums">
            {keyDetails.rawKey}
          </div>
        </div>

        {/* Copy Button */}
        <div>
          <Button
            type="button"
            variant={copied ? "outline" : "secondary"}
            size="md"
            onClick={handleCopy}
            className={copied ? "border-success-border/30 bg-success-bg text-success-fg w-full" : "w-full"}
            startIcon={copied ? <Check className="w-4 h-4 text-success-fg" /> : <Copy className="w-4 h-4" />}
            aria-label={`Copy the ${secretLabel.toLowerCase()} to the clipboard`}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>

        {/* Modal Footer */}
        <div className="pt-4 border-t border-border-subtle flex items-center justify-end">
          <Button
            type="button"
            variant="primary"
            size="md"
            onClick={onClose}
            className="w-full sm:w-auto"
          >
            Done, I have saved it
          </Button>
        </div>
      </div>
      </DialogContent>
    </Dialog>
  );
}

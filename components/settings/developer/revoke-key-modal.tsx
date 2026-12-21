"use client";

import React from "react";
import { ShieldAlert } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ApiKeyItem } from "@/features/api-keys/actions";

export interface RevokeKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (keyId: string) => Promise<void>;
  apiKey: ApiKeyItem | null;
  isLoading?: boolean;
}

export function RevokeKeyModal({
  isOpen,
  onClose,
  onConfirm,
  apiKey,
  isLoading = false,
}: RevokeKeyModalProps) {
  if (!apiKey) return null;

  const handleConfirm = async () => {
    await onConfirm(apiKey.id);
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open || isLoading ? undefined : onClose())}>
      <DialogContent size="md" showClose={false} aria-describedby={undefined}>
      <div className="space-y-5">
        <div className="flex items-start gap-4">
          <div className="w-10 h-10 rounded-xl bg-danger-bg text-danger-fg border border-danger-border/30 flex items-center justify-center shrink-0">
            <ShieldAlert className="w-5 h-5" />
          </div>

          <div>
            <DialogTitle className="font-sans text-lg font-semibold text-fg tracking-tight">Revoke API Key</DialogTitle>
            <p className="text-sm text-fg-secondary mt-2 leading-relaxed">
              Are you sure you want to revoke key <span className="font-semibold text-fg">&ldquo;{apiKey.name}&rdquo;</span> (<code className="font-mono text-xs px-1.5 py-0.5 rounded bg-surface-muted">clq_live_…{apiKey.last4 ?? "????"}</code>)? Any external services, AI voice agents, or partner EHR integrations using this key will immediately lose access. This action cannot be undone.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 pt-4 border-t border-border-subtle">
          <Button
            type="button"
            variant="secondary"
            size="md"
            onClick={onClose}
            disabled={isLoading}
          >
            Keep API Key
          </Button>

          <Button
            type="button"
            variant="danger"
            size="md"
            loading={isLoading}
            disabled={isLoading}
            onClick={handleConfirm}
          >
            Revoke API Key
          </Button>
        </div>
      </div>
      </DialogContent>
    </Dialog>
  );
}

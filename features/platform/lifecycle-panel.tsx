"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { approvePurgeAction, cancelPurgeBatchAction, purgeDryRunAction, runLifecycleNowAction, type LifecycleResult } from "./lifecycle";

/**
 * V2-13c 13C-04 (D-9): the lifecycle queue's controls. "Dry run" builds a batch from the clinics due for purge (counts stored);
 * a dry-run batch is approved with the typed confirmation `PURGE <n> CLINICS`, a reason and, when a clinic lacks its notices or an
 * export, an override reason. The purge itself runs in the tenant.lifecycle job after the batch's backup ("Run lifecycle now").
 */
function message(res: LifecycleResult): string | null {
  if (res.ok) return null;
  return res.message ?? (res.code === "invalid_input" ? "Check the fields and try again." : "Something went wrong. Try again.");
}

export function LifecycleControls() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  const run = (fn: () => Promise<LifecycleResult>, done: string) =>
    start(async () => {
      const res = await fn();
      setNote(message(res) ?? done);
      router.refresh();
    });
  return (
    <div className="flex flex-wrap items-center gap-3" data-lifecycle-controls>
      <Button variant="secondary" loading={pending} onClick={() => run(purgeDryRunAction, "Dry run stored. Review the batch below.")}>
        Dry run purge
      </Button>
      <Button variant="secondary" loading={pending} onClick={() => run(runLifecycleNowAction, "Lifecycle job queued.")}>
        Run lifecycle now
      </Button>
      {note ? (
        <p className="text-body-sm" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

export function ApproveBatch({ batchId, tenants, needsOverride }: { batchId: string; tenants: number; needsOverride: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState("");
  const [reason, setReason] = useState("");
  const [override, setOverride] = useState("");
  const [error, setError] = useState<string | null>(null);
  const phrase = `PURGE ${tenants} CLINICS`;
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    start(async () => {
      const res = await approvePurgeAction({ batchId, confirm, reason, override: override || undefined });
      setError(message(res));
      if (res.ok) router.refresh();
    });
  };
  const cancel = () =>
    start(async () => {
      const res = await cancelPurgeBatchAction({ batchId, reason: reason || "Cancelled from the lifecycle queue" });
      setError(message(res));
      if (res.ok) router.refresh();
    });
  return (
    <form onSubmit={submit} className="space-y-2 rounded-md border border-border p-3" data-approve-batch={batchId}>
      <p className="text-body-sm">
        Type <code className="font-semibold">{phrase}</code> to approve. Purged data cannot be recovered (backups hold copies for up to 30 days).
      </p>
      <div className="space-y-1">
        <label htmlFor={`batch-confirm-${batchId}`} className="block text-body-sm font-medium">
          Confirmation
        </label>
        <Input id={`batch-confirm-${batchId}`} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
      </div>
      <div className="space-y-1">
        <label htmlFor={`batch-reason-${batchId}`} className="block text-body-sm font-medium">
          Reason
        </label>
        <Input id={`batch-reason-${batchId}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </div>
      {needsOverride ? (
        <div className="space-y-1">
          <label htmlFor={`batch-override-${batchId}`} className="block text-body-sm font-medium">
            Override reason (notices or export missing)
          </label>
          <Input id={`batch-override-${batchId}`} value={override} onChange={(e) => setOverride(e.target.value)} maxLength={500} />
        </div>
      ) : null}
      {error ? (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="danger" loading={pending} disabled={confirm !== phrase || reason.trim().length < 3}>
          Approve purge
        </Button>
        <Button type="button" variant="secondary" loading={pending} onClick={cancel}>
          Cancel batch
        </Button>
      </div>
    </form>
  );
}

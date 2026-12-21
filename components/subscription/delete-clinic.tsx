"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { cancelClinicDeletionAction, requestClinicDeletionAction } from "@/features/subscriptions/export-actions";
import { reauthOutcomeMessage } from "@/lib/auth/recent-auth-rules";

/**
 * V2-13c 13C-04 (SUB §6.3 T12, D-11): the owner's "Delete this clinic" on /settings/plan. Typed confirmation of the clinic name,
 * re-authentication through the dialog; access ends at once and the data is deleted after a 7-day cooling-off.
 */
export function DeleteClinic({ clinicName, requestedPurgeAfter }: { clinicName: string; requestedPurgeAfter: string | null }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { guarded, dialog } = useRecentAuth();

  if (requestedPurgeAfter) {
    const withdraw = () =>
      start(async () => {
        const res = await cancelClinicDeletionAction();
        if (!res.ok) return setError(res.message ?? "Something went wrong. Try again.");
        router.refresh();
      });
    return (
      <section className="space-y-2 rounded-lg border border-border bg-surface p-4 text-body-sm" data-delete-clinic="requested">
        <p>Deletion requested. The clinic&apos;s data will be permanently deleted after {requestedPurgeAfter}. Download your data before then.</p>
        {error ? (
          <Alert tone="danger" live="alert">
            {error}
          </Alert>
        ) : null}
        <Button variant="secondary" size="sm" loading={pending} onClick={withdraw}>
          Withdraw the deletion request
        </Button>
      </section>
    );
  }
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    start(async () => {
      const res = await guarded(() => requestClinicDeletionAction({ confirm }));
      if (!res.ok) return setError(reauthOutcomeMessage(res, res.message ?? "Something went wrong. Try again."));
      // Access has just ended: a hard reload, so the server's layout reads the new access level and sends the owner to the locked
      // page (as `pay-now.tsx` does after a payment). (Before CLQ-30 a router.refresh() here was also answered with the proxy's
      // "load a billing document" response and never completed; the reload is still the right step because access changed.)
      window.location.reload();
    });
  };
  // The re-auth dialog sits outside the form (its own submit must never reach this one).
  return (
    <>
      <form onSubmit={submit} className="space-y-3 rounded-lg border border-border bg-surface p-4" data-delete-clinic aria-labelledby="delete-title">
        <h2 id="delete-title" className="text-title-3 font-semibold">
          Delete this clinic
        </h2>
        <p className="text-body-sm text-fg-muted">
          Access ends at once and the subscription is cancelled. After 7 days every record and file of the clinic is permanently deleted;
          our GST invoices and payment records stay as the law requires. Download your data first.
        </p>
        <div className="space-y-1">
          <label htmlFor="delete-clinic-confirm" className="block text-body-sm font-medium">
            Type the clinic name to confirm
          </label>
          <Input id="delete-clinic-confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
        </div>
        {error ? (
          <Alert tone="danger" live="alert">
            {error}
          </Alert>
        ) : null}
        <Button type="submit" variant="danger" loading={pending} disabled={confirm !== clinicName}>
          Delete clinic
        </Button>
      </form>
      {dialog}
    </>
  );
}

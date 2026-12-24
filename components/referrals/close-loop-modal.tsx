"use client";

import React, { useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { closeReferralLoop } from "@/features/referrals/actions";
import { ReferralItem } from "@/features/referrals/types";
import { useClinicToday } from "@/lib/datetime/client";
import { formatDoctorName } from "@/lib/doctor-name";

export interface CloseLoopModalProps {
  referral: ReferralItem;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export function CloseLoopModal({
  referral,
  isOpen,
  onClose,
  onSuccess,
}: CloseLoopModalProps) {
  // Defaults to the clinic's date in its zone (V2-03 03-05)
  const clinicToday = useClinicToday();
  const [returnDate, setReturnDate] = useState<string>(clinicToday);
  const [closureNotes, setClosureNotes] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!closureNotes.trim()) {
      setError("Please document clinical findings or specialist follow-up notes.");
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const res = await closeReferralLoop({
        referral_id: referral.id,
        closure_notes: closureNotes.trim(),
        return_date: returnDate || null,
      });

      if (!res.success) {
        setError(res.error || "Failed to close referral loop.");
        setIsSubmitting(false);
        return;
      }

      onSuccess();
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "An unexpected error occurred.");
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open || isSubmitting ? undefined : onClose())}>
      <DialogContent size="lg" closeLabel="Close dialog" dirty={closureNotes.trim().length > 0 && !isSubmitting}>
        <DialogHeader>
          <DialogTitle>Close referral loop</DialogTitle>
          <DialogDescription>
            Patient: <span className="font-semibold text-fg">{referral.patient?.full_name || "Patient"}</span> · Ref:{" "}
            {referral.id.slice(0, 8).toUpperCase()}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && <Alert tone="danger">{error}</Alert>}

          <div className="rounded-md bg-accent-subtle p-3 text-body-sm text-accent-fg">
            <div className="font-semibold">Referred to: {formatDoctorName(referral.referred_to_name)}</div>
            <div className="mt-0.5">
              {referral.referred_to_specialty ? `${referral.referred_to_specialty} · ` : ""}
              {referral.referred_to_facility || "External Specialist"}
            </div>
            {referral.reason_for_referral && (
              <div className="mt-1 border-t border-accent-border pt-1 text-label">
                <span className="font-semibold">Reason:</span> {referral.reason_for_referral}
              </div>
            )}
          </div>

          <Field label="Return / review date" htmlFor="return-date-input">
            <Input id="return-date-input" type="date" value={returnDate} onChange={(e) => setReturnDate(e.target.value)} />
          </Field>

          <Field
            label="Specialist findings and ongoing care plan"
            htmlFor="closure-notes-input"
            required
            hint="Closing the loop marks the referral as completed and attaches the return notes to the patient's visit history."
          >
            <Textarea
              id="closure-notes-input"
              rows={4}
              required
              value={closureNotes}
              onChange={(e) => setClosureNotes(e.target.value)}
              placeholder="e.g. 2D Echo showed EF 58%, trivial MR. Started on a beta-blocker. Review in 3 months."
            />
          </Field>

          <DialogFooter>
            <Button type="button" variant="secondary" disabled={isSubmitting} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={isSubmitting}
              disabled={!closureNotes.trim()}
              startIcon={<CheckCircle2 aria-hidden="true" />}
            >
              Save and complete referral
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

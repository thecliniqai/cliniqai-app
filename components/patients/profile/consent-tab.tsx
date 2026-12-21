"use client";

import React, { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { notify } from "@/components/ui/toast";
import { DpdpExportActions } from "@/components/patients/dpdp-export-actions";
import { ReminderConsentControl } from "@/components/patients/reminder-consent";
import { grantConsent, toggleGlobalConsent, withdrawConsent } from "@/features/patients/consent";
import type { ConsentState } from "@/features/patients/profile-schema";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { hasPerm } from "@/lib/permissions";
import { useProfile } from "./profile-context";

const PURPOSES = [
  { key: "treatment" as const, title: "Treatment", text: "Consultation, prescriptions and the clinical record." },
  { key: "dataSharing" as const, title: "Data sharing", text: "Referrals and sharing the record with other providers." },
];

const DB_TYPE = { treatment: "treatment", dataSharing: "data_sharing" } as const;

/**
 * The record's Consent tab (V2-11 11-02; DPDP parity with the v1 section): the processing consent (granted / withdrawn, append-only records), the two
 * purposes, and the DPDP export for roles with exports:create. Reads nothing: the states come from the opening's profile read; a change applies the new
 * state to the open record (the database keeps every earlier record).
 */
export function ConsentTab() {
  const { profile, roles, update } = useProfile();
  const timeZone = useClinicTimeZone();
  const { treatment, dataSharing } = profile.consents;
  const canEdit = hasPerm(roles, "patients:edit") && !profile.patient.erased;
  const patientId = profile.patient.id;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const granted = treatment.status === "granted";

  const apply = (patch: Partial<{ treatment: ConsentState; dataSharing: ConsentState }>) =>
    update((p) => ({ ...p, consents: { ...p.consents, ...patch } }));

  const setAll = async (status: "granted" | "withdrawn") => {
    setBusy(true);
    setError(null);
    try {
      const res = await toggleGlobalConsent(patientId, status);
      if (!res.success) {
        setError(res.error ?? "The consent could not be recorded.");
        return;
      }
      const now: ConsentState = { status, recordedAt: new Date().toISOString(), note: null };
      apply({ treatment: now, dataSharing: now });
      notify.success(status === "granted" ? "Consent recorded" : "Consent withdrawal recorded");
    } finally {
      setBusy(false);
    }
  };

  const setPurpose = async (key: "treatment" | "dataSharing", current: ConsentState) => {
    setBusy(true);
    setError(null);
    try {
      const withdraw = current.status === "granted";
      const res = withdraw
        ? await withdrawConsent(patientId, DB_TYPE[key], "Patient requested purpose-specific withdrawal")
        : await grantConsent(patientId, DB_TYPE[key], "Purpose-specific informed consent obtained");
      if (!res.success) {
        setError(res.error ?? "The consent could not be recorded.");
        return;
      }
      apply({ [key]: { status: withdraw ? "withdrawn" : "granted", recordedAt: new Date().toISOString(), note: null } });
    } finally {
      setBusy(false);
    }
  };

  const stateText = (c: ConsentState) =>
    c.status === "none" ? "Not recorded" : `${c.status === "granted" ? "Granted" : "Withdrawn"}${c.recordedAt ? ` on ${clinicDateText(c.recordedAt, timeZone)}` : ""}`;

  return (
    <div className="flex flex-col gap-4" data-profile-consent="">
      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Processing consent (DPDP Act 2023)</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Badge color={granted ? "success" : "warning"} size="sm">
                {granted ? "Consent active" : treatment.status === "none" ? "Not recorded" : "Withdrawn"}
              </Badge>
              <p className="mt-1 text-body-sm text-fg-muted">
                {granted
                  ? "The patient has consented to care, communications and processing of the clinical record."
                  : "Without consent, messages to the patient and sharing with others are suppressed; the statutory record is kept."}
              </p>
            </div>
            {canEdit &&
              (granted ? (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirmWithdraw(true)}>
                  Record withdrawal
                </Button>
              ) : (
                <Button size="sm" loading={busy} onClick={() => void setAll("granted")}>
                  Record consent
                </Button>
              ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Purposes</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col divide-y divide-border">
            {PURPOSES.map((purpose) => {
              const c = purpose.key === "treatment" ? treatment : dataSharing;
              return (
                <li key={purpose.key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-consent-purpose={DB_TYPE[purpose.key]}>
                  <div>
                    <p className="text-body font-medium text-fg">{purpose.title}</p>
                    <p className="text-body-sm text-fg-muted">
                      {purpose.text} {stateText(c)}.
                    </p>
                  </div>
                  {canEdit && (
                    <Button variant="secondary" size="sm" disabled={busy} onClick={() => void setPurpose(purpose.key, c)}>
                      {c.status === "granted" ? "Withdraw" : "Grant"}
                      <span className="sr-only"> {purpose.title.toLowerCase()} consent</span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </CardContent>
      </Card>

      {/* V2-12A 12A-03 (D-5): the WhatsApp reminder opt-in (standalone control; ticking or unticking records through record_consent). */}
      <Card data-patient-reminder-consent="">
        <CardHeader>
          <CardTitle>Appointment reminders</CardTitle>
        </CardHeader>
        <CardContent>
          <ReminderConsentControl patientId={patientId} />
        </CardContent>
      </Card>

      {hasPerm(roles, "exports:create") && (
        <Card>
          <CardHeader>
            <CardTitle>Patient data export</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-body-sm text-fg-muted">The patient&apos;s full record, for a DPDP access request. Every export is audited.</p>
            <DpdpExportActions patientId={patientId} />
          </CardContent>
        </Card>
      )}

      <AlertDialog open={confirmWithdraw} onOpenChange={setConfirmWithdraw}>
        <AlertDialogContent>
          <AlertDialogTitle>Record the withdrawal of consent?</AlertDialogTitle>
          <AlertDialogDescription>Messages to the patient and sharing with other providers stop. The clinical record is kept as the law requires.</AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmWithdraw(false);
                void setAll("withdrawn");
              }}
            >
              Record withdrawal
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

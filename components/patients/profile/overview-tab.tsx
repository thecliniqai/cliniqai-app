"use client";

import React, { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { notify } from "@/components/ui/toast";
import { AllergyBanner } from "@/components/clinical/allergy-banner";
import { AllergyEditor } from "@/components/clinical/allergy-editor";
import {
  AI_OBJECTION_CARD_TITLE,
  AI_OBJECTION_CLEARED,
  AI_OBJECTION_LABEL,
  AI_OBJECTION_RECORDED,
  aiObjectionStateText,
} from "@/components/clinical/ai-objection-field";
import { reloadPatientAllergies, setPatientAiObjectionAction } from "@/features/patients/profile-actions";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { hasAnyRole, hasPerm } from "@/lib/permissions";
import { useConfirmedCommand } from "@/lib/query/mutations";
import { patientAgeText } from "@/lib/ui/age";
import { formatTenDigitsDisplay } from "@/lib/utils/phone";
import { useProfile } from "./profile-context";

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-caption text-fg-muted">{label}</dt>
      <dd className="text-body text-fg">{children}</dd>
    </div>
  );
}

const NOT_RECORDED = <span className="text-fg-muted">Not recorded</span>;

/**
 * The record's Overview (V2-11 11-02, D-3): details from the opening's one profile read (no call of its own), the allergy editor for clinical roles (09C
 * hand-off, confirm class through `record_patient_allergies`) and the AI-objection switch (08 hand-off, confirm class). Saves apply their answer to the open
 * record.
 */
export function OverviewTab() {
  const { profile, roles, setPatient } = useProfile();
  const timeZone = useClinicTimeZone();
  const p = profile.patient;
  const [allergyOpen, setAllergyOpen] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const canEditAllergies = p.clinical && hasPerm(roles, "patients:edit") && !p.erased;
  // Setting an objection: anyone who edits patients; clearing one: a doctor, the front desk or the owner (AI §4.6; database rule, 000092 / 000094).
  const canClearObjection = hasAnyRole(roles, ["doctor", "receptionist", "owner"]);
  const canToggleAi = hasPerm(roles, "patients:edit") && !p.erased && (!p.aiObjected || canClearObjection);

  const ai = useConfirmedCommand<boolean, { aiObjected: boolean; aiObjectedAt: string | null }>({
    call: (objected, clientRequestId) => setPatientAiObjectionAction({ patientId: p.id, objected }, clientRequestId),
    keyOf: (objected) => String(objected),
    onValue: (value) => {
      setAiError(null);
      setPatient({ aiObjected: value.aiObjected, aiObjectedAt: value.aiObjectedAt });
      notify.success(value.aiObjected ? AI_OBJECTION_RECORDED : AI_OBJECTION_CLEARED);
    },
    onFailure: (error) => setAiError(error.message),
  });

  // CLQ-17: the explicit state ("Allowed" / "Not allowed"); registration never sets the objection, only this card and the consult header do.
  const aiState = aiObjectionStateText(p.aiObjected, p.aiObjectedAt ? clinicDateText(p.aiObjectedAt, timeZone) : null);

  const address = [p.address?.line1, p.address?.city, p.address?.state, p.address?.pincode].filter(Boolean).join(", ");
  const emergency = p.emergencyContact;

  return (
    <div className="grid gap-4 lg:grid-cols-2" data-profile-overview="">
      {p.clinical && (
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Allergies and conditions</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <AllergyBanner
              allergies={p.allergies}
              conditions={p.chronicConditions ?? []}
              onRecord={canEditAllergies ? () => setAllergyOpen(true) : undefined}
              onEdit={canEditAllergies ? () => setAllergyOpen(true) : undefined}
            />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-3 sm:grid-cols-2">
            <Detail label="Mobile">{p.phone ? <span className="tabular-nums">{formatTenDigitsDisplay(p.phone) || p.phone}</span> : NOT_RECORDED}</Detail>
            <Detail label="Sex">{p.sex ? <span className="capitalize">{p.sex}</span> : NOT_RECORDED}</Detail>
            <Detail label="Date of birth">{p.dateOfBirth ? clinicDateText(`${p.dateOfBirth}T12:00:00Z`, timeZone) : NOT_RECORDED}</Detail>
            <Detail label="Age">{patientAgeText(p.dateOfBirth, p.age, timeZone) ?? NOT_RECORDED}</Detail>
            <Detail label="ABHA">{p.abhaId ?? <span className="text-fg-muted">Not linked</span>}</Detail>
            <Detail label="Registered">{clinicDateText(p.createdAt, timeZone)}</Detail>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Address and emergency contact</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-3">
            <Detail label="Address">{address || NOT_RECORDED}</Detail>
            <Detail label="Emergency contact">
              {emergency && (emergency.name || emergency.phone)
                ? [emergency.name, emergency.relation ? `(${emergency.relation})` : null, emergency.phone].filter(Boolean).join(" ")
                : NOT_RECORDED}
            </Detail>
          </dl>
        </CardContent>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle>{AI_OBJECTION_CARD_TITLE}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p id="ai-objection-label" className="text-body text-fg">
                {AI_OBJECTION_LABEL}
              </p>
              <p id="ai-objection-state" className="text-body-sm text-fg-muted" data-ai-objection-state="">
                <span className="font-medium text-fg">{aiState.state}</span>, {aiState.detail}
                {p.aiObjected && !canClearObjection ? " Only a doctor, the front desk or the clinic owner can clear it." : ""}
              </p>
            </div>
            <Switch
              aria-labelledby="ai-objection-label"
              aria-describedby="ai-objection-state"
              checked={p.aiObjected}
              disabled={!canToggleAi || ai.pending}
              onCheckedChange={(checked) => void ai.run(checked)}
              data-ai-objection=""
            />
          </div>
          {aiError && (
            <Alert tone="danger" live="alert">
              {aiError}
            </Alert>
          )}
        </CardContent>
      </Card>

      {canEditAllergies && (
        <AllergyEditor
          open={allergyOpen}
          onOpenChange={setAllergyOpen}
          patientId={p.id}
          initial={p.allergies}
          onSaved={(list) => setPatient({ allergies: list })}
          reload={async () => {
            const res = await reloadPatientAllergies(p.id).catch(() => null);
            if (!res?.ok) return undefined;
            setPatient({ allergies: res.value.allergies });
            return res.value.allergies;
          }}
        />
      )}
    </div>
  );
}

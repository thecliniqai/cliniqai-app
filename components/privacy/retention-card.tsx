"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { NativeSelect } from "@/components/ui/native-select";
import { setClinicRetention } from "@/features/privacy/actions";
import { useCommand } from "@/lib/commands/use-command";

const YEARS = [3, 4, 5, 6, 7, 8, 9, 10] as const;

/**
 * "Clinical record retention" (V2-13; P1-17, D-1): how many years after the last visit a patient's clinical record is kept before the horizon rules
 * anonymise it (3 to 10, 7 by default; minors and bills have longer floors, private.patient_horizons). The owner changes it (`retention_settings_set`, one command through `useCommand`); an admin
 * sees the value.
 */
export function RetentionCard({ years, canChange }: { years: number; canChange: boolean }) {
  const router = useRouter();
  const save = useCommand();
  const [value, setValue] = useState(String(years));
  const [saved, setSaved] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const clinicalYears = Number(value);
    const result = await save.run((clientRequestId) => setClinicRetention({ clinicalYears }, clientRequestId));
    if (result.ok) {
      setValue(String(result.value.clinicalYears));
      setSaved(true);
      router.refresh();
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-title-3">Clinical record retention</CardTitle>
        <CardDescription>
          Clinical notes, prescriptions and files are kept for this many years after the patient&apos;s last visit, then the record is anonymised.
          Records of children and bills are kept longer where the law asks for it. Choose 3 to 10 years; 7 is the default.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {canChange ? (
          <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
            {saved && <Alert tone="success">Saved. Records are kept for {value} years.</Alert>}
            {save.error && <Alert tone="danger">{save.error.message}</Alert>}
            <Field htmlFor="retention-years" label="Keep clinical records for">
              <NativeSelect
                data-testid="retention-years"
                value={value}
                wrapperClassName="max-w-48"
                onChange={(e) => {
                  setValue(e.target.value);
                  setSaved(false);
                  save.reset();
                }}
              >
                {YEARS.map((y) => (
                  <option key={y} value={String(y)}>
                    {y} years
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <div>
              <Button type="submit" loading={save.pending} data-testid="retention-save">
                Save retention
              </Button>
            </div>
          </form>
        ) : (
          <p className="text-body">
            Clinical records are kept for <span data-testid="retention-years">{years}</span> years. Only the owner can change this.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

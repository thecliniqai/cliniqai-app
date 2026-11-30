"use client";

import React, { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toast";
import { updatePatient } from "@/features/patients/actions";
import type { PatientInput } from "@/features/patients/schema";
import { noteAppError } from "@/lib/pwa/skew";
import { extractTenDigits } from "@/lib/utils/phone";
import { useProfile } from "./profile-context";

/**
 * Edit details (V2-11 11-02, replaces the v1 edit modal): demographics, contact, address, emergency contact and, for clinical roles, chronic conditions
 * (allergies have their own editor in the Overview). One `updatePatient` save (confirm class: nothing changes on screen until the server answered); the
 * answer is applied to the open record, nothing is re-read.
 */
export function EditPatientSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent placement="responsive" size="lg" data-edit-patient="">
        <SheetHeader title="Edit details" description="Demographics and contact" />
        {open ? <EditBody onDone={() => onOpenChange(false)} /> : null}
      </SheetContent>
    </Sheet>
  );
}

function EditBody({ onDone }: { onDone: () => void }) {
  const { profile, setPatient } = useProfile();
  const p = profile.patient;
  const [fullName, setFullName] = useState(p.fullName);
  const [phone, setPhone] = useState(p.phone ? extractTenDigits(p.phone) : "");
  const [sex, setSex] = useState(p.sex ?? "");
  const [dob, setDob] = useState(p.dateOfBirth ?? "");
  const [age, setAge] = useState(p.age !== null ? String(p.age) : "");
  const [abha, setAbha] = useState(p.abhaId ?? "");
  const [address, setAddress] = useState({ line1: p.address?.line1 ?? "", city: p.address?.city ?? "", state: p.address?.state ?? "", pincode: p.address?.pincode ?? "" });
  const [emergency, setEmergency] = useState({ name: p.emergencyContact?.name ?? "", phone: p.emergencyContact?.phone ?? "", relation: p.emergencyContact?.relation ?? "" });
  const [chronic, setChronic] = useState((p.chronicConditions ?? []).join(", "));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const ageNumber = age.trim() === "" ? null : Number.parseInt(age, 10);
    const input = {
      full_name: fullName,
      phone,
      date_of_birth: dob || null,
      age: dob ? null : Number.isFinite(ageNumber) ? ageNumber : null,
      sex: sex === "male" || sex === "female" || sex === "other" ? sex : null,
      abha_id: abha,
      address: address.line1 || address.city || address.state || address.pincode ? address : null,
      emergency_contact: emergency.name || emergency.phone || emergency.relation ? emergency : null,
      ...(p.clinical
        ? { chronic_conditions: chronic.split(",").map((c) => c.trim()).filter(Boolean) }
        : {}),
    } as unknown as PatientInput;
    setSaving(true);
    try {
      const res = await updatePatient(p.id, input);
      if (!res.success) {
        setError(res.error);
        return;
      }
      const u = res.patient;
      setPatient({
        fullName: u.full_name,
        phone: u.phone,
        age: u.age,
        sex: u.sex,
        dateOfBirth: u.date_of_birth,
        abhaId: u.abha_id,
        address: (u.address as Record<string, string> | null) ?? null,
        emergencyContact: (u.emergency_contact as Record<string, string> | null) ?? null,
        updatedAt: u.updated_at,
        ...(p.clinical ? { chronicConditions: u.chronic_conditions ?? [] } : {}),
      });
      notify.success("Details saved");
      onDone();
    } catch (err) {
      // 11-CI E-45: a thrown action (a Server Action the new deployment no longer has, a network failure) goes to the skew guard, which shows
      // "This app was updated" and never reloads; the typed text stays. Only a non-skew failure is this sheet's own error.
      if (noteAppError(err) !== "skew") setError("The details could not be saved. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="contents">
      <SheetBody className="flex flex-col gap-4">
        {error && (
          <Alert tone="danger" live="alert">
            {error}
          </Alert>
        )}
        <Field label="Full name" htmlFor="edit-name" required>
          <Input id="edit-name" value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="off" required />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mobile number" htmlFor="edit-phone" required hint="10 digits">
            <Input id="edit-phone" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="numeric" autoComplete="off" required />
          </Field>
          <Field label="Sex" htmlFor="edit-sex" optional>
            <NativeSelect id="edit-sex" value={sex} onChange={(e) => setSex(e.target.value)}>
              <option value="">Not recorded</option>
              <option value="female">Female</option>
              <option value="male">Male</option>
              <option value="other">Other</option>
            </NativeSelect>
          </Field>
          <Field label="Date of birth" htmlFor="edit-dob" optional hint="Leave empty to use the age">
            <Input id="edit-dob" type="date" value={dob} onChange={(e) => setDob(e.target.value)} />
          </Field>
          <Field label="Age (years)" htmlFor="edit-age" optional>
            <Input id="edit-age" value={age} onChange={(e) => setAge(e.target.value)} inputMode="numeric" disabled={Boolean(dob)} />
          </Field>
          <Field label="ABHA number or address" htmlFor="edit-abha" optional>
            <Input id="edit-abha" value={abha} onChange={(e) => setAbha(e.target.value)} autoComplete="off" />
          </Field>
        </div>
        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 text-body-sm font-semibold text-fg">Address</legend>
          <Field label="Address line" htmlFor="edit-line1" optional className="sm:col-span-2">
            <Input id="edit-line1" value={address.line1} onChange={(e) => setAddress({ ...address, line1: e.target.value })} />
          </Field>
          <Field label="City" htmlFor="edit-city" optional>
            <Input id="edit-city" value={address.city} onChange={(e) => setAddress({ ...address, city: e.target.value })} />
          </Field>
          <Field label="State" htmlFor="edit-state" optional>
            <Input id="edit-state" value={address.state} onChange={(e) => setAddress({ ...address, state: e.target.value })} />
          </Field>
          <Field label="PIN code" htmlFor="edit-pincode" optional>
            <Input id="edit-pincode" value={address.pincode} onChange={(e) => setAddress({ ...address, pincode: e.target.value })} inputMode="numeric" />
          </Field>
        </fieldset>
        <fieldset className="grid gap-4 sm:grid-cols-3">
          <legend className="mb-2 text-body-sm font-semibold text-fg">Emergency contact</legend>
          <Field label="Name" htmlFor="edit-em-name" optional>
            <Input id="edit-em-name" value={emergency.name} onChange={(e) => setEmergency({ ...emergency, name: e.target.value })} />
          </Field>
          <Field label="Phone" htmlFor="edit-em-phone" optional>
            <Input id="edit-em-phone" value={emergency.phone} onChange={(e) => setEmergency({ ...emergency, phone: e.target.value })} inputMode="tel" />
          </Field>
          <Field label="Relation" htmlFor="edit-em-relation" optional>
            <Input id="edit-em-relation" value={emergency.relation} onChange={(e) => setEmergency({ ...emergency, relation: e.target.value })} />
          </Field>
        </fieldset>
        {p.clinical && (
          <Field label="Chronic conditions" htmlFor="edit-chronic" optional hint="Separate with commas">
            <Input id="edit-chronic" value={chronic} onChange={(e) => setChronic(e.target.value)} />
          </Field>
        )}
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" loading={saving}>
          Save details
        </Button>
      </SheetFooter>
    </form>
  );
}

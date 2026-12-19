"use client";

import React, { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Tenant, Membership } from "@/lib/db/types";
import { updateClinicSettings } from "@/features/settings/actions";
import { DOCTOR_SPECIALTY_KEYS, SPECIALTIES, isSpecialtyKey, specialtyLabel, type SpecialtyKey } from "@/features/clinics/specialties";
import { SaveError, SavedStatus, useSaveConfirmation } from "@/components/settings/save-confirmation";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { DoctorAvailabilityCard } from "@/components/profile/doctor-availability-card";
import { StatutoryFieldsCard } from "@/components/settings/statutory-fields-card";
import { RxPrintCard } from "@/components/settings/rx-print-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PhoneInput } from "@/components/ui/phone-input";
import { Field } from "@/components/ui/field";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Building2,
  Stethoscope,
  IndianRupee,
  Save,
  CreditCard,
  QrCode,
  Banknote,
  GraduationCap,
  ShieldCheck,
  User,
  Phone,
} from "lucide-react";

interface ClinicProfileFormProps {
  initialTenant: Tenant;
  initialOwnerMembership?: Membership | null;
  /** CLQ-18: the specialities released platform-wide (`public.enabled_specialties()`); the others are shown as "Coming soon". */
  enabledSpecialties: readonly string[];
}

export function ClinicProfileForm({ initialTenant, initialOwnerMembership, enabledSpecialties }: ClinicProfileFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(initialTenant.name || "");
  const [address, setAddress] = useState(initialTenant.address || "");
  const [timezone, setTimezone] = useState(initialTenant.timezone || "Asia/Kolkata");
  const [specialties, setSpecialties] = useState<SpecialtyKey[]>((initialTenant.specialties || []).filter(isSpecialtyKey));
  
  const [ownerIsPracticing, setOwnerIsPracticing] = useState<boolean>(
    initialTenant.owner_is_practicing_doctor ?? true
  );

  // Owner Doctor Clinical Credentials
  const [doctorName, setDoctorName] = useState(
    initialOwnerMembership?.full_name || ""
  );
  const [doctorPhone, setDoctorPhone] = useState(
    initialOwnerMembership?.phone || ""
  );
  const [medicalCouncilRegNo, setMedicalCouncilRegNo] = useState(
    initialOwnerMembership?.medical_council_reg_no || ""
  );
  const [qualifications, setQualifications] = useState(
    initialOwnerMembership?.qualifications || ""
  );
  // CLQ-18 D3: the stored doctor speciality is kept even when it is not released; anything outside the keys reads as general physician.
  const storedDoctorSpecialty = (DOCTOR_SPECIALTY_KEYS as readonly string[]).includes(initialOwnerMembership?.default_specialty ?? "")
    ? (initialOwnerMembership?.default_specialty as string)
    : "general_physician";
  const [defaultSpecialty, setDefaultSpecialty] = useState(storedDoctorSpecialty);

  const [consultationFee, setConsultationFee] = useState<number>(
    initialTenant.default_consultation_fee ?? 500
  );
  const [followupFee, setFollowupFee] = useState<number>(
    initialTenant.default_followup_fee ?? 300
  );
  const [paymentMethods, setPaymentMethods] = useState<string[]>(
    initialTenant.accepted_payment_methods ?? ["cash", "upi", "card"]
  );
  // CLQ-28: doctors may add bill items (procedures, medicines, other) when they finish a visit. On by default.
  const [doctorBillItems, setDoctorBillItems] = useState<boolean>(initialTenant.doctor_bill_items_enabled ?? true);

  // CLQ-15: the save result next to the Save button (toast + inline "Saved · time"; errors inline, role=alert).
  const save = useSaveConfirmation();
  // The inline "Saved" stays only while every value is the one saved: a change by any means (typing, a toggle, the degree chips,
  // which set state without a native change event) hides it, as the availability card does.
  const formValues = JSON.stringify([
    name, address, timezone, specialties, ownerIsPracticing, doctorName, doctorPhone, medicalCouncilRegNo, qualifications,
    defaultSpecialty, consultationFee, followupFee, paymentMethods, doctorBillItems,
  ]);
  const [savedValues, setSavedValues] = useState<string | null>(null);
  const savedShown = savedValues !== null && savedValues === formValues;

  const handleSpecialtyToggle = (spec: SpecialtyKey) => {
    setSpecialties((prev) =>
      prev.includes(spec) ? prev.filter((s) => s !== spec) : [...prev, spec]
    );
  };

  const handlePaymentMethodToggle = (method: string) => {
    setPaymentMethods((prev) => {
      const exists = prev.includes(method);
      if (exists) {
        if (prev.length === 1) return prev; // Keep at least one
        return prev.filter((m) => m !== method);
      }
      return [...prev, method];
    });
  };

  const addDegreeChip = (degree: string) => {
    if (!qualifications.includes(degree)) {
      setQualifications((prev) => (prev ? `${prev}, ${degree}` : degree));
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    save.reset();
    const submitted = formValues;

    startTransition(async () => {
      const res = await updateClinicSettings({
        name,
        address: address || null,
        specialties,
        timezone,
        owner_is_practicing_doctor: ownerIsPracticing,
        default_consultation_fee: Number(consultationFee),
        default_followup_fee: Number(followupFee),
        accepted_payment_methods: paymentMethods as ("cash" | "upi" | "card")[],
        doctor_bill_items_enabled: doctorBillItems,
        doctor_name: ownerIsPracticing ? doctorName : undefined,
        doctor_phone: ownerIsPracticing ? doctorPhone : undefined,
        medical_council_reg_no: ownerIsPracticing ? medicalCouncilRegNo : undefined,
        qualifications: ownerIsPracticing ? qualifications : undefined,
        default_specialty: defaultSpecialty,
      });

      if (res.success) {
        setSavedValues(submitted);
        save.saved("Clinic settings saved");
        router.refresh();
      } else {
        save.failed(res.error || "Failed to update settings.");
      }
    });
  };

  return (
    <div className="space-y-6">
      <form onSubmit={handleSubmit} onChange={save.edited} className="space-y-6" data-clinic-settings-form="">

      {/* Card 1: Clinic Identity & Organization */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-accent-tint flex items-center justify-center text-accent border border-accent-border">
              <Building2 className="w-4 h-4" />
            </div>
            <div>
              <CardTitle>Clinic Identity & Operations</CardTitle>
              <CardDescription>
                Public organization information visible on appointment slips and receipts
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <Field label="Clinic Name" htmlFor="name" required>
            <Input
              id="name"
              name="name"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. City Health Clinic"
            />
          </Field>

          <Field label="Physical Address" htmlFor="address">
            <Input
              id="address"
              name="address"
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Suite 101, Main Healthcare Complex"
            />
          </Field>

          {/* CLQ-18 Part 1: every speciality is listed; only the released ones can be chosen. A stored one that is not released stays ticked (D2). */}
          <fieldset aria-describedby="specialties-help">
            <legend className="block text-sm font-semibold text-fg">Practice Specialties</legend>
            <p id="specialties-help" className="text-xs text-fg-muted mt-1">
              Select the medical disciplines offered at this clinic. Specialities marked Coming soon are not available yet.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2 p-3 bg-surface-soft/70 rounded-xl border border-border">
              {SPECIALTIES.map(({ key, label }) => {
                const checked = specialties.includes(key);
                const released = enabledSpecialties.includes(key);
                const soonId = `specialty-${key}-soon`;
                // The chip sits outside the label: the checkbox's name is the speciality alone, "Coming soon" is its description.
                return (
                  <div key={key} data-specialty={key} className="flex min-h-control items-center gap-2">
                  <label
                    className={`flex items-center gap-2 text-sm select-none ${released ? "text-fg cursor-pointer" : "text-fg-muted cursor-not-allowed"}`}
                  >
                    <input
                      type="checkbox"
                      name="specialties"
                      value={key}
                      checked={checked}
                      disabled={!released}
                      aria-describedby={released ? undefined : soonId}
                      onChange={() => handleSpecialtyToggle(key)}
                      className="w-4 h-4 rounded border-border-strong text-accent focus:ring-ring/20 cursor-pointer disabled:cursor-not-allowed"
                    />
                    <span>{label}</span>
                  </label>
                    {!released && (
                      <span
                        id={soonId}
                        className="ms-auto shrink-0 rounded-pill border border-border px-2 py-0.5 text-caption font-medium text-fg-secondary"
                      >
                        Coming soon
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>

          <Field label="Operational Timezone" htmlFor="timezone" required>
            <Input
              id="timezone"
              name="timezone"
              type="text"
              required
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
            />
          </Field>
        </CardContent>
      </Card>

      {/* Card 2: Practitioner Model & OPD Fee Defaults */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-success-bg flex items-center justify-center text-success-fg border border-success-border/30">
              <Stethoscope className="w-4 h-4" />
            </div>
            <div>
              <CardTitle>Practicing Doctors & OPD Fees</CardTitle>
              <CardDescription>
                Configure practice model, practitioner permissions, and standard consultation charges
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Owner Practicing Doctor Switch */}
          <div className="p-4 rounded-xl border border-border bg-surface-soft/60 flex items-start justify-between gap-4">
            <div>
              <div className="font-semibold text-sm text-fg">
                Is Clinic Owner a practicing doctor?
              </div>
              <p className="text-xs text-fg-muted mt-1 max-w-lg leading-relaxed">
                When enabled (standard for single-doctor outpatient clinics), the owner
                automatically has clinical access to Doctor&apos;s Cabin, e-prescriptions,
                and direct consultation workflows.
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer shrink-0 mt-1">
              <input
                type="checkbox"
                aria-label="Clinic owner is a practising doctor"
                checked={ownerIsPracticing}
                onChange={(e) => setOwnerIsPracticing(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-border peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-surface after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-surface after:border-border-strong after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-accent" />
            </label>
          </div>

          {/* Owner Doctor Credentials Card */}
          {ownerIsPracticing && (
            <div className="p-4 sm:p-5 rounded-2xl border border-accent-border bg-accent-tint/80 space-y-4">
              <div className="flex items-center gap-2 pb-2 border-b border-accent-border">
                <GraduationCap className="w-4 h-4 text-accent" />
                <h4 className="text-sm font-bold text-fg">
                  Owner Doctor Credentials (Printed on Prescriptions &amp; Receipts)
                </h4>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label="Doctor Full Name" htmlFor="doctor_name" required>
                  <div className="relative">
                    <span className="absolute start-3 top-2.5 text-fg-subtle">
                      <User className="w-4 h-4" />
                    </span>
                    <Input
                      id="doctor_name"
                      type="text"
                      placeholder="e.g. Dr. Rajesh Sharma"
                      value={doctorName}
                      onChange={(e) => setDoctorName(e.target.value)}
                      className="ps-9 font-semibold"
                    />
                  </div>
                </Field>

                <Field label="Doctor Mobile / Phone" htmlFor="doctor_phone">
                  <PhoneInput
                    id="doctor_phone"
                    value={doctorPhone}
                    onChange={(digits) => setDoctorPhone(digits)}
                    disabled={isPending}
                  />
                </Field>

                <Field
                  label="Medical Council Reg. Number"
                  htmlFor="medicalCouncilRegNo"
                  help="e.g. KMC 48291 / MCI-2019-1234 (Mandatory under NMC rules)"
                  required
                >
                  <div className="relative">
                    <span className="absolute start-3 top-2.5 text-fg-subtle">
                      <ShieldCheck className="w-4 h-4" />
                    </span>
                    <Input
                      id="medicalCouncilRegNo"
                      type="text"
                      placeholder="e.g. KMC 48291"
                      value={medicalCouncilRegNo}
                      onChange={(e) => setMedicalCouncilRegNo(e.target.value)}
                      className="ps-9 font-semibold uppercase"
                    />
                  </div>
                </Field>

                <Field label="Primary Clinical Specialty" htmlFor="defaultSpecialty">
                  <select
                    id="defaultSpecialty"
                    value={defaultSpecialty}
                    onChange={(e) => setDefaultSpecialty(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl border border-border-strong bg-surface text-sm font-medium text-fg focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                  >
                    {DOCTOR_SPECIALTY_KEYS.map((key) => {
                      // CLQ-18 D3: an unreleased speciality cannot be newly chosen; the stored one stays selectable.
                      const offered = enabledSpecialties.includes(key) || key === storedDoctorSpecialty;
                      return (
                        <option key={key} value={key} disabled={!offered}>
                          {offered ? specialtyLabel(key) : `${specialtyLabel(key)} (Coming soon)`}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </div>

              {/* Degrees / Qualifications */}
              <div className="space-y-2">
                <Field
                  label="Degrees & Medical Qualifications"
                  htmlFor="qualifications"
                  help="Displayed beside doctor name on prescription letterhead."
                  required
                >
                  <Input
                    id="qualifications"
                    type="text"
                    placeholder="e.g. MBBS, MD (General Medicine), DNB"
                    value={qualifications}
                    onChange={(e) => setQualifications(e.target.value)}
                    className="font-medium"
                  />
                </Field>

                {/* Quick Add Chips */}
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <span className="text-caption text-fg-muted font-medium me-1">Quick Add:</span>
                  {["MBBS", "MD", "MS", "DNB", "BDS", "MDS", "DM", "MCh", "DCH", "DGO"].map((deg) => (
                    <button
                      key={deg}
                      type="button"
                      onClick={() => addDegreeChip(deg)}
                      className="px-2 py-0.5 rounded-md text-caption font-semibold bg-surface border border-accent-border text-accent hover:bg-accent-subtle transition-colors cursor-pointer"
                    >
                      +{deg}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* OPD Consultation Fees */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field
              label="Standard Consultation Fee (₹)"
              htmlFor="consultationFee"
              help="Default fee applied when starting a new OPD consultation."
              required
            >
              <div className="relative">
                <span className="absolute start-3 top-2.5 text-fg-subtle font-medium text-sm">
                  ₹
                </span>
                <Input
                  id="consultationFee"
                  type="number"
                  min="0"
                  step="10"
                  required
                  value={consultationFee}
                  onChange={(e) => setConsultationFee(Number(e.target.value))}
                  className="ps-7"
                />
              </div>
            </Field>

            <Field
              label="Follow-up Consultation Fee (₹)"
              htmlFor="followupFee"
              help="Discounted fee applied for patient reviews within validity window."
              required
            >
              <div className="relative">
                <span className="absolute start-3 top-2.5 text-fg-subtle font-medium text-sm">
                  ₹
                </span>
                <Input
                  id="followupFee"
                  type="number"
                  min="0"
                  step="10"
                  required
                  value={followupFee}
                  onChange={(e) => setFollowupFee(Number(e.target.value))}
                  className="ps-7"
                />
              </div>
            </Field>
          </div>

          {/* Accepted Payment Methods */}
          <div>
            <p className="block text-sm font-semibold text-fg mb-1.5">
              Accepted Payment Methods
            </p>
            <p className="text-xs text-fg-muted mb-3">
              Payment methods available during consultation checkout and front desk billing.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label
                className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${
                  paymentMethods.includes("cash")
                    ? "bg-accent-subtle border-accent-border text-accent"
                    : "bg-surface border-border text-fg-secondary"
                }`}
              >
                <input
                  type="checkbox"
                  checked={paymentMethods.includes("cash")}
                  onChange={() => handlePaymentMethodToggle("cash")}
                  className="w-4 h-4 rounded border-border-strong text-accent focus:ring-ring/20 cursor-pointer"
                />
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Banknote className="w-4 h-4" />
                  <span>Cash</span>
                </div>
              </label>

              <label
                className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${
                  paymentMethods.includes("upi")
                    ? "bg-accent-subtle border-accent-border text-accent"
                    : "bg-surface border-border text-fg-secondary"
                }`}
              >
                <input
                  type="checkbox"
                  checked={paymentMethods.includes("upi")}
                  onChange={() => handlePaymentMethodToggle("upi")}
                  className="w-4 h-4 rounded border-border-strong text-accent focus:ring-ring/20 cursor-pointer"
                />
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <QrCode className="w-4 h-4" />
                  <span>UPI QR</span>
                </div>
              </label>

              <label
                className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-colors ${
                  paymentMethods.includes("card")
                    ? "bg-accent-subtle border-accent-border text-accent"
                    : "bg-surface border-border text-fg-secondary"
                }`}
              >
                <input
                  type="checkbox"
                  checked={paymentMethods.includes("card")}
                  onChange={() => handlePaymentMethodToggle("card")}
                  className="w-4 h-4 rounded border-border-strong text-accent focus:ring-ring/20 cursor-pointer"
                />
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <CreditCard className="w-4 h-4" />
                  <span>Debit / Card</span>
                </div>
              </label>
            </div>
          </div>

          {/* CLQ-28: bill items at sign-off (procedures, medicines, other). Off: reception adds them on the invoice. */}
          <div data-doctor-bill-items-setting="">
            <Checkbox
              id="doctor_bill_items_enabled"
              label="Doctors can add bill items when they finish a visit"
              checked={doctorBillItems}
              onCheckedChange={(next) => setDoctorBillItems(next === true)}
              aria-describedby="doctor_bill_items_help"
            />
            <p id="doctor_bill_items_help" className="text-xs text-fg-muted mt-1 ms-7">
              Procedures, medicines and other charges, added on the Sign &amp; Bill screen. When off, reception adds them on the invoice.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Save: the result is shown here, next to the button (CLQ-15) */}
      <SaveError state={save} />
      <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
        <SavedStatus state={savedShown ? save : { ...save, savedAt: null }} testId="clinic-settings-save-status" />
        <Button
          type="submit"
          disabled={isPending}
          className="h-11 px-6 rounded-xl bg-accent text-fg-on-accent hover:bg-accent-hover font-semibold text-sm shadow-theme-xs cursor-pointer flex items-center gap-2"
        >
          <Save className="w-4 h-4" />
          <span>{isPending ? "Saving Settings..." : "Save Clinic Settings"}</span>
        </Button>
      </div>
    </form>

    {/* Statutory Clinic Registrations & Government Licenses (DPDP / NMC D-16) */}
    <div className="pt-2">
      <StatutoryFieldsCard initialTenant={initialTenant} />
    </div>

    {/* Prescription printing: paper, letterhead and the margins of the pre-printed stationery (V2-09c 09C-04) */}
    <div className="pt-2">
      <RxPrintCard initialTenant={initialTenant} />
    </div>

    {/* Practicing Owner Doctor Weekly Availability & Shifts */}
    {ownerIsPracticing && initialOwnerMembership && (
      <div className="pt-2">
        <DoctorAvailabilityCard membership={initialOwnerMembership} />
      </div>
    )}
  </div>
  );
}

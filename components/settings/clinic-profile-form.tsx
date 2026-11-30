"use client";

import React, { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Tenant, Membership } from "@/lib/db/types";
import { updateClinicSettings } from "@/features/settings/actions";
import { ALLOWED_SPECIALTIES } from "@/features/clinics/constants";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { DoctorAvailabilityCard } from "@/components/profile/doctor-availability-card";
import { StatutoryFieldsCard } from "@/components/settings/statutory-fields-card";
import { RxPrintCard } from "@/components/settings/rx-print-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PhoneInput } from "@/components/ui/phone-input";
import { Field } from "@/components/ui/field";
import {
  Building2,
  Stethoscope,
  IndianRupee,
  Save,
  CheckCircle2,
  AlertCircle,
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
}

export function ClinicProfileForm({ initialTenant, initialOwnerMembership }: ClinicProfileFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(initialTenant.name || "");
  const [address, setAddress] = useState(initialTenant.address || "");
  const [timezone, setTimezone] = useState(initialTenant.timezone || "Asia/Kolkata");
  const [specialties, setSpecialties] = useState<string[]>(initialTenant.specialties || []);
  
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
  const [defaultSpecialty, setDefaultSpecialty] = useState(
    initialOwnerMembership?.default_specialty || "general_physician"
  );

  const [consultationFee, setConsultationFee] = useState<number>(
    initialTenant.default_consultation_fee ?? 500
  );
  const [followupFee, setFollowupFee] = useState<number>(
    initialTenant.default_followup_fee ?? 300
  );
  const [paymentMethods, setPaymentMethods] = useState<string[]>(
    initialTenant.accepted_payment_methods ?? ["cash", "upi", "card"]
  );

  const [statusMessage, setStatusMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const handleSpecialtyToggle = (spec: string) => {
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
    setStatusMessage(null);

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
        doctor_name: ownerIsPracticing ? doctorName : undefined,
        doctor_phone: ownerIsPracticing ? doctorPhone : undefined,
        medical_council_reg_no: ownerIsPracticing ? medicalCouncilRegNo : undefined,
        qualifications: ownerIsPracticing ? qualifications : undefined,
        default_specialty: defaultSpecialty,
      });

      if (res.success) {
        setStatusMessage({
          type: "success",
          text: "Clinic profile, doctor credentials, and OPD fee settings saved successfully.",
        });
        router.refresh();
      } else {
        setStatusMessage({
          type: "error",
          text: res.error || "Failed to update settings.",
        });
      }
    });
  };

  return (
    <div className="space-y-6">
      <form onSubmit={handleSubmit} className="space-y-6">
      {statusMessage && (
        <div
          className={`p-4 rounded-xl flex items-center gap-2.5 text-sm font-medium border ${
            statusMessage.type === "success"
              ? "bg-success-bg text-success-fg border-success-border/30"
              : "bg-danger-bg text-danger-fg border-danger-border/30"
          }`}
        >
          {statusMessage.type === "success" ? (
            <CheckCircle2 className="w-4 h-4 text-success-fg shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-danger-fg shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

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

          <Field
            label="Practice Specialties"
            htmlFor="specialties"
            help="Select all medical disciplines offered at this clinic."
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2 p-3 bg-surface-soft/70 rounded-xl border border-border">
              {ALLOWED_SPECIALTIES.map((spec) => {
                const checked = specialties.includes(spec);
                return (
                  <label
                    key={spec}
                    className="flex items-center gap-2 text-sm text-fg cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleSpecialtyToggle(spec)}
                      className="w-4 h-4 rounded border-border-strong text-accent focus:ring-ring/20 cursor-pointer"
                    />
                    <span>{spec}</span>
                  </label>
                );
              })}
            </div>
          </Field>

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
                    <option value="general_physician">General Physician</option>
                    <option value="dental">Dental</option>
                    <option value="pediatrics">Pediatrics</option>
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
        </CardContent>
      </Card>

      {/* Save Button */}
      <div className="flex justify-end pt-2">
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

"use client";

import React, { useState } from "react";
import {
  X,
  Share2,
  AlertCircle,
  Loader2,
  FileText,
  Building2,
  User,
  Printer,
  CheckCircle2,
} from "lucide-react";
import { createReferral, getReferralSignedUrl } from "@/features/referrals/actions";
import { Referral, ReferralType, ReferralUrgency, LetterheadMode } from "@/lib/db/types";
import { reportClientError } from "@/lib/log/client";
import { isViewLinkFresh } from "@/lib/storage/view-link";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

export interface CreateReferralModalProps {
  patientId: string;
  patientName: string;
  patientPhone?: string | null;
  visitId?: string | null;
  currentDiagnoses?: string[];
  currentMedications?: {
    medicine_name: string;
    dosage: string;
    timing?: string | null;
    duration: string;
  }[];
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (referral: Referral, signedUrl?: string) => void;
}

const COMMON_SPECIALTIES = [
  "Cardiology",
  "Dermatology",
  "Endocrinology",
  "ENT (Otolaryngology)",
  "Gastroenterology",
  "General Surgery",
  "Gynecology & Obstetrics",
  "Neurology",
  "Oncology",
  "Ophthalmology",
  "Orthopedics",
  "Pediatrics",
  "Psychiatry",
  "Pulmonology",
  "Radiology",
  "Urology",
  "Other Specialist",
];

export function CreateReferralModal({
  patientId,
  patientName,
  patientPhone,
  visitId,
  currentDiagnoses = [],
  currentMedications = [],
  isOpen,
  onClose,
  onSuccess,
}: CreateReferralModalProps) {
  const [referralType, setReferralType] = useState<ReferralType>("out_of_network");
  const [referredToName, setReferredToName] = useState<string>("Dr. ");
  const [referredToFacility, setReferredToFacility] = useState<string>("");
  const [referredToSpecialty, setReferredToSpecialty] = useState<string>("Cardiology");
  const [referredToContact, setReferredToContact] = useState<string>("");
  const [targetTenantId, setTargetTenantId] = useState<string>("");
  const [urgency, setUrgency] = useState<ReferralUrgency>("routine");
  const [reasonForReferral, setReasonForReferral] = useState<string>("");
  const [provisionalDiagnosis, setProvisionalDiagnosis] = useState<string>(
    currentDiagnoses.join(", ")
  );
  const [clinicalSummary, setClinicalSummary] = useState<string>("");
  const [patientConsentsHistory, setPatientConsentsHistory] = useState<boolean>(false);
  const [letterheadMode, setLetterheadMode] = useState<LetterheadMode>("blank_paper");

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isOpeningPdf, setIsOpeningPdf] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [createdResult, setCreatedResult] = useState<{
    referral: Referral;
    signedUrl?: string;
    /** When `signedUrl` was signed: it lives 5 minutes (06-09b N-1), so an older one is re-signed before use. */
    signedAt?: number;
  } | null>(null);

  if (!isOpen) return null;

  const handleClose = () => {
    setCreatedResult(null);
    setError(null);
    onClose();
  };

  const handlePrintLetter = async () => {
    if (!createdResult) return;
    const held = createdResult;
    let url = held.signedUrl && held.signedAt && isViewLinkFresh(held.signedAt) ? held.signedUrl : undefined;
    if (!url) {
      setIsOpeningPdf(true);
      try {
        const res = await getReferralSignedUrl(createdResult.referral.id);
        if (res.success && res.signedUrl) {
          url = res.signedUrl;
          setCreatedResult((prev) => (prev ? { ...prev, signedUrl: res.signedUrl, signedAt: Date.now() } : null));
        } else {
          setError(res.error || "Failed to retrieve referral letter PDF.");
          setIsOpeningPdf(false);
          return;
        }
      } catch {
        setError("Failed to generate referral letter download link.");
        setIsOpeningPdf(false);
        return;
      }
      setIsOpeningPdf(false);
    }

    if (url) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!referredToName.trim() || referredToName.trim() === "Dr.") {
      setError("Please provide the specialist or recipient doctor name.");
      return;
    }

    if (!reasonForReferral.trim() || reasonForReferral.trim().length < 3) {
      setError("Please specify the clinical reason for this referral (at least 3 characters).");
      return;
    }

    if (referralType === "in_network" && !targetTenantId.trim()) {
      setError("Please provide the Target Partner Clinic ID for in-network referrals.");
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const res = await createReferral({
        patient_id: patientId,
        visit_id: visitId || null,
        referral_type: referralType,
        referred_to_name: referredToName.trim(),
        referred_to_facility: referredToFacility.trim() || null,
        referred_to_specialty: referredToSpecialty || null,
        referred_to_contact: referredToContact.trim() || null,
        target_tenant_id: referralType === "in_network" ? targetTenantId.trim() : null,
        reason_for_referral: reasonForReferral.trim(),
        provisional_diagnosis: provisionalDiagnosis.trim() || null,
        urgency,
        clinical_summary: clinicalSummary.trim() || null,
        active_medications_snapshot: currentMedications,
        patient_consents_history_sharing: referralType === "in_network" && patientConsentsHistory,
        letterhead_mode: letterheadMode,
      });

      if (!res.success || !res.referral) {
        setError(res.error || "Failed to create referral.");
        setIsSubmitting(false);
        return;
      }

      // Automatically open the referral note in a new tab immediately
      if (res.signedUrl) {
        try {
          window.open(res.signedUrl, "_blank", "noopener,noreferrer");
        } catch (e) {
          reportClientError("referrals.letter_popup.failed", e);
        }
      }

      onSuccess(res.referral, res.signedUrl);
      setCreatedResult({
        referral: res.referral,
        signedUrl: res.signedUrl,
        signedAt: Date.now(),
      });
      setIsSubmitting(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create referral.");
      setIsSubmitting(false);
    }
  };

  // 1. Success confirmation screen with direct PDF print action on same screen
  if (createdResult) {
    return (
      <Dialog open onOpenChange={(open) => (open ? undefined : handleClose())}>
        <DialogContent size="lg" showClose={false} aria-describedby={undefined} className="gap-0 overflow-x-hidden p-0">
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-border-subtle bg-accent-subtle/60">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-accent text-fg-on-accent flex items-center justify-center flex-shrink-0 shadow-xs">
                <CheckCircle2 className="h-5 w-5" />
              </div>
              <div>
                <DialogTitle className="font-sans text-base font-bold text-fg">Referral Issued Successfully</DialogTitle>
                <p className="text-xs text-fg-muted mt-0.5">
                  Patient: <span className="font-semibold text-fg">{patientName}</span>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close dialog"
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-fg-subtle hover:text-fg-secondary hover:bg-surface-muted transition-colors cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Content */}
          <div className="p-6 space-y-4">
            <div className="p-4 rounded-xl border border-border bg-sunken space-y-2.5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-fg-muted uppercase tracking-wider">
                    Referred To
                  </div>
                  <div className="text-sm font-bold text-fg">
                    {createdResult.referral.referred_to_name.startsWith("Dr.")
                      ? createdResult.referral.referred_to_name
                      : `Dr. ${createdResult.referral.referred_to_name}`}
                  </div>
                  <div className="text-xs text-fg-secondary mt-0.5">
                    {createdResult.referral.referred_to_specialty
                      ? `${createdResult.referral.referred_to_specialty} • `
                      : ""}
                    {createdResult.referral.referred_to_facility ||
                      (createdResult.referral.referral_type === "in_network"
                        ? "Partner Clinic"
                        : "External Specialist")}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-caption font-semibold bg-warning-bg text-warning-fg border border-warning-border">
                    {createdResult.referral.status}
                  </span>
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md text-caption font-bold bg-danger-bg text-danger-fg">
                    {createdResult.referral.urgency.toUpperCase()}
                  </span>
                </div>
              </div>

              <div className="text-xs text-fg-secondary pt-2 border-t border-border/60">
                <span className="font-semibold text-fg">Reason: </span>
                {createdResult.referral.reason_for_referral}
              </div>
            </div>

            <div className="rounded-xl border border-accent-border bg-accent-subtle p-3.5 text-xs text-accent-fg flex items-start gap-2.5">
              <Printer className="h-4 w-4 text-accent flex-shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold text-accent-fg">
                  Referral Note & Letter Ready for Printing
                </p>
                <p className="text-accent-fg leading-relaxed text-caption">
                  A new window was opened automatically with the printable referral note. You can also print or re-open it at any time using the button below.
                </p>
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-danger-border/30 bg-danger-bg p-3 text-xs text-danger-fg flex items-center gap-2">
                <AlertCircle className="h-4 w-4 text-danger-fg flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          {/* Footer Actions */}
          <div className="flex flex-col-reverse sm:flex-row items-center justify-end gap-2.5 px-6 py-4 border-t border-border-subtle bg-sunken">
            <button
              type="button"
              onClick={handleClose}
              className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl border border-border-strong bg-surface hover:bg-surface-muted text-fg-secondary text-xs font-semibold flex items-center justify-center transition-colors cursor-pointer"
            >
              Done / Close
            </button>

            <button
              type="button"
              onClick={handlePrintLetter}
              disabled={isOpeningPdf}
              className="w-full sm:w-auto min-h-[44px] px-5 rounded-xl bg-accent hover:bg-accent-hover text-fg-on-accent text-xs font-semibold flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer"
            >
              {isOpeningPdf ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Loading PDF...</span>
                </>
              ) : (
                <>
                  <Printer className="h-4 w-4" />
                  <span>Print Referral Note (PDF)</span>
                </>
              )}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => (open || isSubmitting ? undefined : handleClose())}>
      <DialogContent size="lg" showClose={false} aria-describedby={undefined} className="gap-0 overflow-x-hidden p-0">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border-subtle bg-sunken">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-accent-subtle text-accent flex items-center justify-center flex-shrink-0">
              <Share2 className="h-5 w-5" />
            </div>
            <div>
              <DialogTitle className="font-sans text-base font-bold text-fg">Issue Clinical Referral</DialogTitle>
              <p className="text-xs text-fg-muted mt-0.5">
                Patient: <span className="font-semibold text-fg">{patientName}</span>
                {patientPhone ? ` • ${patientPhone}` : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close dialog"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-fg-subtle hover:text-fg-secondary hover:bg-surface-muted transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          {error && (
            <div className="rounded-xl border border-danger-border/30 bg-danger-bg p-3.5 text-xs text-danger-fg flex items-center gap-2">
              <AlertCircle className="h-4 w-4 text-danger-fg flex-shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* 1. Referral Type Tabs */}
          <div>
            <p className="block text-xs font-semibold text-fg-secondary mb-1.5">
              Referral Destination
            </p>
            <div className="grid grid-cols-2 gap-2 bg-surface-muted p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setReferralType("out_of_network")}
                className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                  referralType === "out_of_network"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                <User className="h-3.5 w-3.5 text-accent" />
                <span>Out-of-Network Specialist</span>
              </button>
              <button
                type="button"
                onClick={() => setReferralType("in_network")}
                className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all ${
                  referralType === "in_network"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                <Building2 className="h-3.5 w-3.5 text-success-fg" />
                <span>In-Network Partner Clinic</span>
              </button>
            </div>
          </div>

          {/* 2. Recipient Specialist Details */}
          <div className="space-y-3 p-4 rounded-xl border border-border bg-sunken">
            <h4 className="text-xs font-bold uppercase tracking-wider text-fg-secondary">
              Recipient Specialist Information
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="referral-to-name" className="block text-xs font-semibold text-fg-secondary mb-1">
                  Doctor / Specialist Name <span className="text-danger-fg">*</span>
                </label>
                <input id="referral-to-name"
                  type="text"
                  required
                  placeholder="e.g. Dr. Rajesh Verma"
                  value={referredToName}
                  onChange={(e) => setReferredToName(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                />
              </div>

              <div>
                <label htmlFor="referral-specialty" className="block text-xs font-semibold text-fg-secondary mb-1">
                  Specialty
                </label>
                <select id="referral-specialty"
                  value={referredToSpecialty}
                  onChange={(e) => setReferredToSpecialty(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                >
                  {COMMON_SPECIALTIES.map((spec) => (
                    <option key={spec} value={spec}>
                      {spec}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="referral-facility" className="block text-xs font-semibold text-fg-secondary mb-1">
                  Hospital / Facility Name
                </label>
                <input id="referral-facility"
                  type="text"
                  placeholder="e.g. Max Super Speciality Hospital"
                  value={referredToFacility}
                  onChange={(e) => setReferredToFacility(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                />
              </div>

              <div>
                <label htmlFor="referral-contact" className="block text-xs font-semibold text-fg-secondary mb-1">
                  Contact Phone / Email
                </label>
                <input id="referral-contact"
                  type="text"
                  placeholder="e.g. +91 98112 23344"
                  value={referredToContact}
                  onChange={(e) => setReferredToContact(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                />
              </div>
            </div>

            {/* In-Network Target Clinic ID */}
            {referralType === "in_network" && (
              <div className="pt-2 border-t border-border">
                <label htmlFor="referral-target-clinic" className="block text-xs font-semibold text-fg-secondary mb-1">
                  Target Clinic ID (UUID) <span className="text-danger-fg">*</span>
                </label>
                <input id="referral-target-clinic"
                  type="text"
                  required
                  placeholder="Paste destination clinic UUID..."
                  value={targetTenantId}
                  onChange={(e) => setTargetTenantId(e.target.value)}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface tabular-nums focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
                />
                <p className="text-caption text-fg-muted mt-1">
                  The target partner clinic will securely receive this referral in their Inbound Referrals register.
                </p>
              </div>
            )}
          </div>

          {/* 3. Clinical Reason & Urgency */}
          <div className="space-y-3">
            {/* Urgency Picker */}
            <div>
              <p className="block text-xs font-semibold text-fg-secondary mb-1.5">
                Clinical Urgency Level
              </p>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: "routine", label: "Routine (Regular OPD)" },
                  { id: "priority", label: "Priority (1–3 Days)" },
                  { id: "urgent", label: "Urgent (Same Day / Fast Track)" },
                ].map(({ id, label }) => {
                  const isSelected = urgency === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setUrgency(id as ReferralUrgency)}
                      className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-semibold border transition-all text-center ${
                        isSelected
                          ? id === "urgent"
                            ? "bg-danger-bg border-danger-border text-danger-fg shadow-xs"
                            : id === "priority"
                            ? "bg-warning-bg border-warning-border text-warning-fg shadow-xs"
                            : "bg-accent-subtle border-accent-border text-accent shadow-xs"
                          : "bg-surface border-border text-fg-secondary hover:bg-hover"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Reason for Referral */}
            <div>
              <label htmlFor="referral-reason" className="block text-xs font-semibold text-fg-secondary mb-1">
                Reason for Referral <span className="text-danger-fg">*</span>
              </label>
              <textarea id="referral-reason"
                rows={2}
                required
                placeholder="e.g. Suspected CAD with atypical angina; advice coronary angiogram and secondary evaluation"
                value={reasonForReferral}
                onChange={(e) => setReasonForReferral(e.target.value)}
                className="w-full p-3 rounded-xl border border-border-strong text-xs text-fg bg-surface placeholder:text-fg-placeholder focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
              />
            </div>

            {/* Provisional Diagnosis */}
            <div>
              <label htmlFor="referral-diagnosis" className="block text-xs font-semibold text-fg-secondary mb-1">
                Provisional Diagnosis
              </label>
              <input id="referral-diagnosis"
                type="text"
                placeholder="e.g. Unstable Angina / Atypical CAD"
                value={provisionalDiagnosis}
                onChange={(e) => setProvisionalDiagnosis(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl border border-border-strong text-xs text-fg bg-surface focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
              />
            </div>

            {/* Clinical Summary & Notes */}
            <div>
              <label htmlFor="referral-summary" className="block text-xs font-semibold text-fg-secondary mb-1">
                Clinical Summary & Presenting History
              </label>
              <textarea id="referral-summary"
                rows={3}
                placeholder="Brief clinical context, physical findings, ECG/vitals highlights, or specific questions for the specialist..."
                value={clinicalSummary}
                onChange={(e) => setClinicalSummary(e.target.value)}
                className="w-full p-3 rounded-xl border border-border-strong text-xs text-fg bg-surface placeholder:text-fg-placeholder focus:outline-none focus:border-accent focus:ring-1 focus:ring-ring"
              />
            </div>
          </div>

          {/* 4. DPDP Consent Toggle (In-Network only) */}
          {referralType === "in_network" && (
            <div className="p-3.5 rounded-xl border border-accent-border bg-accent-subtle space-y-2">
              <label htmlFor="referral-history-consent" className="flex items-start gap-2.5 cursor-pointer">
                <input id="referral-history-consent"
                  type="checkbox"
                  checked={patientConsentsHistory}
                  onChange={(e) => setPatientConsentsHistory(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-border-strong text-accent focus:ring-ring"
                />
                <span className="text-xs">
                  <span className="block font-bold text-accent-fg">DPDP Consent: Share Clinical History Summary</span>
                  <span className="block text-accent-fg text-caption mt-0.5">
                    Patient has provided explicit consent to securely bundle their past encounter diagnoses, vitals, and current medication snapshots for the receiving clinician.
                  </span>
                </span>
              </label>
            </div>
          )}

          {/* 5. Letterhead Stationery Mode */}
          <div className="pt-3 border-t border-border-subtle">
            <p className="block text-xs font-semibold text-fg-secondary mb-1.5">
              Letterhead Paper Mode
            </p>
            <div className="grid grid-cols-2 gap-2">
              <label htmlFor="referral-letterhead-blank" className="flex items-center gap-2 p-3 rounded-xl border border-border bg-sunken cursor-pointer hover:bg-surface-muted transition-colors">
                <input id="referral-letterhead-blank"
                  type="radio"
                  name="letterhead_mode"
                  value="blank_paper"
                  checked={letterheadMode === "blank_paper"}
                  onChange={() => setLetterheadMode("blank_paper")}
                  className="text-accent focus:ring-ring"
                />
                <span className="text-xs">
                  <span className="block font-semibold text-fg">Blank Paper</span>
                  <span className="block text-caption text-fg-muted">Prints clinic logo & header</span>
                </span>
              </label>

              <label htmlFor="referral-letterhead-preprinted" className="flex items-center gap-2 p-3 rounded-xl border border-border bg-sunken cursor-pointer hover:bg-surface-muted transition-colors">
                <input id="referral-letterhead-preprinted"
                  type="radio"
                  name="letterhead_mode"
                  value="preprinted_letterhead"
                  checked={letterheadMode === "preprinted_letterhead"}
                  onChange={() => setLetterheadMode("preprinted_letterhead")}
                  className="text-accent focus:ring-ring"
                />
                <span className="text-xs">
                  <span className="block font-semibold text-fg">Pre-printed Pad</span>
                  <span className="block text-caption text-fg-muted">Leaves top letterhead margin</span>
                </span>
              </label>
            </div>
          </div>

          {/* Footer CTAs */}
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-border-subtle">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleClose}
              className="min-h-[44px] px-4 rounded-xl border border-border-strong bg-surface hover:bg-hover text-fg-secondary text-xs font-semibold transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !referredToName.trim() || !reasonForReferral.trim()}
              className="min-h-[44px] px-5 rounded-xl bg-accent hover:bg-accent-hover text-fg-on-accent text-xs font-semibold flex items-center gap-2 shadow-theme-xs transition-colors disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Generating letter PDF...</span>
                </>
              ) : (
                <>
                  <FileText className="h-4 w-4" />
                  <span>Issue Referral & Generate Letter</span>
                </>
              )}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

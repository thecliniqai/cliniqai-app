"use client";

import React, { Suspense, use, useState } from "react";
import Link from "next/link";
import {
  Calendar,
  Clock,
  Pencil,
  Phone,
  User,
  ShieldCheck,
  MapPin,
  HeartPulse,
  AlertCircle,
  FileText,
  Shield,
  Activity,
  PlusCircle,
  FlaskConical,
  Share2,
  Printer,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Patient, type UserRole } from "@/lib/db/types";
import { hasPerm } from "@/lib/permissions";
import { PatientVisitHistoryItem } from "@/features/patients/schema";
import { CurrentConsentState } from "@/features/patients/consent";
import { PatientVisitHistory } from "./patient-visit-history";
import { EditPatientModal } from "./edit-patient-modal";
import { PatientLabDocuments } from "./patient-lab-documents";
import { CreateReferralModal } from "@/components/referrals/create-referral-modal";
import { getReferralSignedUrl } from "@/features/referrals/actions";
import { isViewLinkFresh } from "@/lib/storage/view-link";
import { ConsentSection } from "@/app/(dashboard)/patients/[id]/consent-section";
import { ReminderConsentControl } from "@/components/patients/reminder-consent";
import { DpdpExportActions } from "./dpdp-export-actions";
import { cn } from "@/lib/utils";
import { useClinicTimeZone } from "@/lib/datetime/client";

interface PatientDetailViewProps {
  patient: Patient;
  /** The history, streamed by the page (09E-06): a promise the view reads under `Suspense`; an array (a test, a caller that has it) is used as is. */
  visits: PatientVisitHistoryItem[] | Promise<PatientVisitHistoryItem[]>;
  userRole: string;
  treatmentConsent: CurrentConsentState;
  dataSharingConsent: CurrentConsentState;
  /** V2-13 13-02: the patient's privacy requests card (privacy:request holders), first on the Consent & Privacy tab; rendered by the page. */
  privacySection?: React.ReactNode;
}

/** The history as an array: a promise (the page streams it) is read here, under the nearest `Suspense`. */
function useVisits(visits: PatientDetailViewProps["visits"]): PatientVisitHistoryItem[] {
  return Array.isArray(visits) ? visits : use(visits);
}

function VisitCount({ visits }: { visits: PatientDetailViewProps["visits"] }) {
  return <>{useVisits(visits).length}</>;
}

function VisitHistoryPanel({ visits, userRole, patientId }: { visits: PatientDetailViewProps["visits"]; userRole: string; patientId: string }) {
  return <PatientVisitHistory visits={useVisits(visits)} userRole={userRole} patientId={patientId} />;
}

/** Stands in for the encounter list while the history is read (DESIGN §6.9: static blocks, one announcement). */
function VisitHistorySkeleton() {
  return (
    <SkeletonRegion label="Loading visit history" className="space-y-3">
      {[0, 1, 2].map((row) => (
        <Skeleton key={row} className="h-20 w-full" />
      ))}
    </SkeletonRegion>
  );
}

export function PatientDetailView({
  patient: initialPatient,
  visits,
  userRole,
  treatmentConsent,
  dataSharingConsent,
  privacySection,
}: PatientDetailViewProps) {
  // Dates and times in the clinic's zone (ADR-016, P1-21): the server render and hydration then agree whatever zones
  // they run in (CI 43712054628: without it a UTC server and an IST browser differed, React error #418).
  const timeZone = useClinicTimeZone();
  const [patient, setPatient] = useState<Patient>(initialPatient);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isReferralModalOpen, setIsReferralModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"visits" | "profile" | "consent" | "labs">("visits");
  const [recentReferralNotice, setRecentReferralNotice] = useState<{
    id: string;
    doctorName: string;
    signedUrl?: string;
    /** When `signedUrl` was signed: it lives 5 minutes (06-09b N-1), so an older one is re-signed before use. */
    signedAt?: number;
  } | null>(null);
  const [isOpeningNoticePdf, setIsOpeningNoticePdf] = useState(false);

  const initials = patient.full_name
    .split(" ")
    .filter(Boolean)
    .map((n: string) => n[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const addressObj = (patient.address as Record<string, string>) || {};
  const formattedAddress = [
    addressObj.line1,
    addressObj.city,
    addressObj.state,
    addressObj.pincode,
  ]
    .filter(Boolean)
    .join(", ");

  const emergencyObj = (patient.emergency_contact as Record<string, string>) || {};
  const hasEmergency = emergencyObj.name || emergencyObj.phone;

  return (
    <div className="w-full space-y-6">
      {/* Top Patient Hero Identity Card */}
      <div className="rounded-2xl border border-gray-200 bg-white shadow-xs p-5 sm:p-6 space-y-5">
        {/* Header Action Bar & Avatar */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-gray-100">
          <div className="flex items-start sm:items-center gap-4">
            {/* V2-06 06-09e (design review M1): no in-page back link. The shell's top-bar Back (below 1280 px) and the
                Sidebar's Patients item (1280 px and up) are the only ways back, so the record has one Back control. */}
            <div className="flex items-center gap-3.5">
              <div className="w-14 h-14 rounded-2xl bg-accent-subtle text-accent flex items-center justify-center font-bold text-lg shadow-theme-xs shrink-0 border border-accent/15">
                {initials || "PT"}
              </div>

              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-gray-900">
                    {patient.full_name}
                  </h1>

                  {patient.abha_id ? (
                    <Badge color="success" size="sm" startIcon={<ShieldCheck className="w-3.5 h-3.5" />}>
                      ABHA: {patient.abha_id}
                    </Badge>
                  ) : (
                    <Badge color="gray" size="sm">
                      No ABHA Linked
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-gray-500">
                  <span className="tabular-nums text-fg-subtle">ID: {patient.id.slice(0, 13)}...</span>
                  <span>•</span>
                  <span>Registered: {new Date(patient.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone })}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Action Buttons: Edit Details, Book Slot, Add to Queue */}
          <div className="flex flex-wrap items-center gap-2.5 self-start max-w-full lg:self-center">
            {/* DPDP full-record export: exports:create only (owner today; ruling 01-09). No dead button for others. */}
            {hasPerm(userRole as UserRole, "exports:create") && <DpdpExportActions patientId={patient.id} />}

            <Button
              variant="secondary"
              size="sm"
              startIcon={<Pencil className="w-3.5 h-3.5 text-gray-600" />}
              onClick={() => setIsEditModalOpen(true)}
              className="h-9 font-medium"
            >
              Edit Details
            </Button>

            <Link href={`/schedule?book=1&patient=${patient.id}`}>
              <Button
                variant="secondary"
                size="sm"
                startIcon={<Calendar className="w-3.5 h-3.5 text-accent" />}
                className="h-9 font-medium"
              >
                Book Slot
              </Button>
            </Link>

            <Button
              variant="secondary"
              size="sm"
              startIcon={<Share2 className="w-3.5 h-3.5 text-accent" />}
              onClick={() => setIsReferralModalOpen(true)}
              className="h-9 font-medium"
            >
              Refer Patient
            </Button>

            <Link href="/today?walkin=1">
              <Button
                variant="primary"
                size="sm"
                startIcon={<Clock className="w-3.5 h-3.5" />}
                className="h-9 font-medium"
              >
                Add to Queue
              </Button>
            </Link>
          </div>
        </div>

        {/* Quick Glance Info Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
          <div className="p-3 rounded-xl bg-gray-50/80 border border-gray-100 space-y-0.5">
            <span className="text-[11px] text-gray-500 flex items-center gap-1 font-medium">
              <Phone className="w-3.5 h-3.5 text-fg-subtle" />
              Phone Number
            </span>
            <p className="font-semibold text-gray-900 tabular-nums text-sm pt-0.5">
              {patient.phone || "Not recorded"}
            </p>
          </div>

          <div className="p-3 rounded-xl bg-gray-50/80 border border-gray-100 space-y-0.5">
            <span className="text-[11px] text-gray-500 flex items-center gap-1 font-medium">
              <User className="w-3.5 h-3.5 text-fg-subtle" />
              Sex & Age
            </span>
            <p className="font-semibold text-gray-900 capitalize text-sm pt-0.5">
              {patient.sex || "Unknown"}{" "}
              {patient.age !== null && (
                <span className="text-gray-500 font-normal">({patient.age} yrs)</span>
              )}
            </p>
          </div>

          <div className="p-3 rounded-xl bg-gray-50/80 border border-gray-100 space-y-0.5">
            <span className="text-[11px] text-gray-500 flex items-center gap-1 font-medium">
              <HeartPulse className="w-3.5 h-3.5 text-rose-500" />
              Allergies
            </span>
            <p className="font-semibold text-gray-900 text-sm pt-0.5 truncate">
              {patient.allergies && patient.allergies.length > 0 ? (
                <span className="text-rose-700">{patient.allergies.join(", ")}</span>
              ) : (
                <span className="text-fg-subtle font-normal italic">None recorded</span>
              )}
            </p>
          </div>

          <div className="p-3 rounded-xl bg-gray-50/80 border border-gray-100 space-y-0.5">
            <span className="text-[11px] text-gray-500 flex items-center gap-1 font-medium">
              <MapPin className="w-3.5 h-3.5 text-fg-subtle" />
              Location / City
            </span>
            <p className="font-semibold text-gray-900 text-sm pt-0.5 truncate">
              {addressObj.city || addressObj.line1 ? (
                [addressObj.city, addressObj.state].filter(Boolean).join(", ")
              ) : (
                <span className="text-fg-subtle font-normal italic">Not recorded</span>
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Referral Note Print Banner */}
      {recentReferralNotice && (
        <div className="rounded-2xl border border-blue-200 bg-accent-subtle p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 animate-in fade-in">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-accent text-white flex items-center justify-center flex-shrink-0 shadow-xs">
              <Share2 className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-900">
                Referral Note Issued for Dr. {recentReferralNotice.doctorName}
              </p>
              <p className="text-[11px] text-gray-600 mt-0.5">
                Branded referral letter has been generated and is ready for printing or download.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-center">
            <button
              type="button"
              disabled={isOpeningNoticePdf}
              onClick={async () => {
                const held = recentReferralNotice;
                let url = held.signedUrl && held.signedAt && isViewLinkFresh(held.signedAt) ? held.signedUrl : undefined;
                if (!url) {
                  setIsOpeningNoticePdf(true);
                  try {
                    const res = await getReferralSignedUrl(recentReferralNotice.id);
                    if (res.success && res.signedUrl) {
                      url = res.signedUrl;
                      setRecentReferralNotice((prev) =>
                        prev ? { ...prev, signedUrl: res.signedUrl, signedAt: Date.now() } : null
                      );
                    }
                  } catch {
                    // Ignore
                  } finally {
                    setIsOpeningNoticePdf(false);
                  }
                }
                if (url) window.open(url, "_blank", "noopener,noreferrer");
              }}
              className="min-h-[36px] px-3.5 rounded-lg bg-accent hover:bg-accent-hover text-white text-xs font-semibold inline-flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>{isOpeningNoticePdf ? "Loading..." : "Print Referral Note"}</span>
            </button>
            <button
              type="button"
              onClick={() => setRecentReferralNotice(null)}
              className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center text-fg-subtle hover:text-gray-700 hover:bg-white/60 rounded-lg transition-colors cursor-pointer"
              aria-label="Dismiss banner"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main Tabbed Navigation Bar */}
      <div className="border-b border-gray-200 overflow-x-auto">
        <nav className="flex space-x-6" aria-label="Patient Tabs">
          <button
            type="button"
            onClick={() => setActiveTab("visits")}
            className={cn(
              "py-3 px-1 border-b-2 text-sm font-semibold flex items-center gap-2 transition-all cursor-pointer",
              activeTab === "visits"
                ? "border-accent text-accent"
                : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
            )}
          >
            <FileText className="w-4 h-4" />
            <span>Clinical Encounters</span>
            <span
              className={cn(
                "px-2 py-0.5 rounded-full text-xs font-bold",
                activeTab === "visits"
                  ? "bg-blue-50 text-accent"
                  : "bg-gray-100 text-gray-600"
              )}
            >
              <Suspense fallback={<span aria-hidden="true">…</span>}>
                <VisitCount visits={visits} />
              </Suspense>
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("profile")}
            className={cn(
              "py-3 px-1 border-b-2 text-sm font-semibold flex items-center gap-2 transition-all cursor-pointer",
              activeTab === "profile"
                ? "border-accent text-accent"
                : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
            )}
          >
            <User className="w-4 h-4" />
            <span>Demographics & Contact</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("consent")}
            className={cn(
              "py-3 px-1 border-b-2 text-sm font-semibold flex items-center gap-2 transition-all cursor-pointer",
              activeTab === "consent"
                ? "border-accent text-accent"
                : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
            )}
          >
            <Shield className="w-4 h-4" />
            <span>Consent & Privacy</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("labs")}
            className={cn(
              "py-3 px-1 border-b-2 text-sm font-semibold flex items-center gap-2 transition-all cursor-pointer",
              activeTab === "labs"
                ? "border-accent text-accent"
                : "border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300"
            )}
          >
            <FlaskConical className="w-4 h-4" />
            <span>Lab Reports & Records</span>
          </button>
        </nav>
      </div>

      {/* Tab 1: Clinical Visit History (Full Width) */}
      {activeTab === "visits" && (
        <div className="space-y-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-3">
              <div>
                <CardTitle className="text-base flex items-center gap-2">
                  <FileText className="w-4 h-4 text-accent" />
                  <span>Clinical Visit History</span>
                </CardTitle>
                <p className="text-xs text-gray-500 mt-0.5">
                  Chronological record of consultations, diagnoses, prescriptions, and billing.
                </p>
              </div>

              <Link href={`/schedule?book=1&patient=${patient.id}`}>
                <Button variant="outline" size="sm" startIcon={<Calendar className="w-3.5 h-3.5" />}>
                  Schedule Visit
                </Button>
              </Link>
            </CardHeader>
            <CardContent>
              <Suspense fallback={<VisitHistorySkeleton />}>
                <VisitHistoryPanel visits={visits} userRole={userRole} patientId={patient.id} />
              </Suspense>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Tab 2: Demographics & Profile (Full Width) */}
      {activeTab === "profile" && (
        <div className="space-y-6">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-3">
              <div>
                <CardTitle className="text-base flex items-center gap-2">
                  <User className="w-4 h-4 text-accent" />
                  <span>Comprehensive Demographics</span>
                </CardTitle>
                <p className="text-xs text-gray-500 mt-0.5">
                  Complete intake details, contact information, and medical background.
                </p>
              </div>

              <Button
                variant="primary"
                size="sm"
                startIcon={<Pencil className="w-3.5 h-3.5" />}
                onClick={() => setIsEditModalOpen(true)}
              >
                Edit Details
              </Button>
            </CardHeader>

            <CardContent className="space-y-6">
              {/* Primary Personal Info */}
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-3">
                  Personal Information
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">Full Name</span>
                    <p className="font-semibold text-gray-900 text-sm mt-0.5">{patient.full_name}</p>
                  </div>

                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">Phone Number</span>
                    <p className="font-semibold text-gray-900 text-sm mt-0.5 tabular-nums">{patient.phone}</p>
                  </div>

                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">Sex / Gender</span>
                    <p className="font-semibold text-gray-900 text-sm mt-0.5 capitalize">
                      {patient.sex || "Not recorded"}
                    </p>
                  </div>

                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">Date of Birth & Age</span>
                    <p className="font-semibold text-gray-900 text-sm mt-0.5">
                      {patient.date_of_birth || "Unknown"}
                      {patient.age !== null && (
                        <span className="text-gray-500 font-normal"> ({patient.age} years)</span>
                      )}
                    </p>
                  </div>
                </div>
              </div>

              {/* ABDM & Identifiers */}
              <div className="pt-4 border-t border-gray-100">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-3 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  Health Identifiers (ABDM)
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">ABHA Number / Address</span>
                    <p className="font-semibold text-emerald-800 text-sm mt-0.5 tabular-nums">
                      {patient.abha_id ? patient.abha_id : "Not linked to ABHA"}
                    </p>
                  </div>
                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100">
                    <span className="text-[11px] text-gray-500 block">Internal Record ID (UHID)</span>
                    <p className="tabular-nums text-gray-700 text-xs mt-0.5">{patient.id}</p>
                  </div>
                </div>
              </div>

              {/* Medical Background: Allergies & Chronic Conditions */}
              <div className="pt-4 border-t border-gray-100">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-3 flex items-center gap-1.5">
                  <HeartPulse className="w-3.5 h-3.5 text-rose-600" />
                  Medical Background
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100 space-y-1.5">
                    <span className="text-[11px] text-gray-500 font-medium block">Known Allergies</span>
                    {patient.allergies && patient.allergies.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {patient.allergies.map((allergy, i) => (
                          <span
                            key={i}
                            className="px-2.5 py-1 rounded-md bg-rose-50 text-rose-800 border border-rose-200 font-medium text-xs"
                          >
                            {allergy}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-fg-subtle italic">No allergies recorded.</p>
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100 space-y-1.5">
                    <span className="text-[11px] text-gray-500 font-medium block">Chronic Conditions</span>
                    {patient.chronic_conditions && patient.chronic_conditions.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {patient.chronic_conditions.map((cond, i) => (
                          <span
                            key={i}
                            className="px-2.5 py-1 rounded-md bg-amber-50 text-amber-800 border border-amber-200 font-medium text-xs"
                          >
                            {cond}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-fg-subtle italic">No chronic conditions recorded.</p>
                    )}
                  </div>
                </div>
              </div>

              {/* Residential Address */}
              <div className="pt-4 border-t border-gray-100">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-3 flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-gray-500" />
                  Residential Address
                </h3>
                <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100 text-xs">
                  {formattedAddress ? (
                    <p className="text-gray-900 font-medium leading-relaxed">{formattedAddress}</p>
                  ) : (
                    <p className="text-fg-subtle italic">No residential address recorded.</p>
                  )}
                </div>
              </div>

              {/* Emergency Contact */}
              <div className="pt-4 border-t border-gray-100">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 mb-3 flex items-center gap-1.5">
                  <Phone className="w-3.5 h-3.5 text-amber-600" />
                  Emergency Contact
                </h3>
                <div className="p-3.5 rounded-xl bg-gray-50/70 border border-gray-100 text-xs">
                  {hasEmergency ? (
                    <p className="text-gray-900 font-medium">
                      {emergencyObj.name}{" "}
                      {emergencyObj.relation && (
                        <span className="text-gray-500">({emergencyObj.relation})</span>
                      )}
                      {emergencyObj.phone && (
                        <span className="tabular-nums text-gray-700 ml-2">• {emergencyObj.phone}</span>
                      )}
                    </p>
                  ) : (
                    <p className="text-fg-subtle italic">No emergency contact provided.</p>
                  )}
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Tab 3: Consent & Privacy (Full Width) */}
      {activeTab === "consent" && (
        <div className="space-y-6">
          {privacySection}
          <ConsentSection
            patientId={patient.id}
            treatmentConsent={treatmentConsent}
            dataSharingConsent={dataSharingConsent}
          />

          {/* V2-12A 12A-03 (D-5): the WhatsApp reminder opt-in, a standalone component (keep it when this page is rebuilt). */}
          <Card data-patient-reminder-consent="">
            <CardHeader>
              <CardTitle className="text-sm">Appointment reminders</CardTitle>
            </CardHeader>
            <CardContent>
              <ReminderConsentControl patientId={patient.id} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm flex items-center gap-2">
                <Shield className="w-4 h-4 text-emerald-600" />
                <span>Security & Multi-Tenant Audit Compliance</span>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-xs text-gray-500 leading-relaxed">
              <p>
                This clinical record is cryptographically scoped to your clinic tenant and enforced by
                PostgreSQL Row Level Security (RLS). Every access, edit, and prescription generation is
                logged into the immutable compliance audit log.
              </p>
              <div className="p-3 rounded-xl bg-gray-50 space-y-1 text-gray-700 tabular-nums text-[11px] border border-gray-100">
                <div>Patient Record ID: {patient.id}</div>
                <div>Tenant ID: {patient.tenant_id}</div>
                <div>Created At: {new Date(patient.created_at).toLocaleString("en-IN", { timeZone })}</div>
                <div>Last Modified: {new Date(patient.updated_at || patient.created_at).toLocaleString("en-IN", { timeZone })}</div>
                <div>Status: Active Verified Clinic Record</div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Tab 4: Lab Reports & Diagnostic Documents */}
      {activeTab === "labs" && (
        <PatientLabDocuments patientId={patient.id} userRole={userRole} />
      )}

      {/* Edit Patient Demographics Modal */}
      <EditPatientModal
        patient={patient}
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        onSuccess={(updated) => setPatient(updated)}
      />

      {/* Create Referral Modal */}
      <CreateReferralModal
        isOpen={isReferralModalOpen}
        onClose={() => setIsReferralModalOpen(false)}
        patientId={patient.id}
        patientName={patient.full_name}
        patientPhone={patient.phone}
        onSuccess={(ref, signedUrl) => {
          setRecentReferralNotice({
            id: ref.id,
            doctorName: ref.referred_to_name,
            signedUrl,
            signedAt: Date.now(),
          });
        }}
      />
    </div>
  );
}

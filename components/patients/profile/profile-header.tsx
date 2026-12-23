"use client";

import React, { useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CalendarPlus, Clock, Pencil, Share2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClassName } from "@/components/ui/button";
import { TabLinks } from "@/components/ui/tabs";
import { notify } from "@/components/ui/toast";
import { AllergyChip } from "@/components/clinical/allergy-banner";
import { hasPerm } from "@/lib/permissions";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { patientAgeText } from "@/lib/ui/age";
import { formatTenDigitsDisplay } from "@/lib/utils/phone";
import { useProfile } from "./profile-context";
import { EditPatientSheet } from "./edit-patient-sheet";

// The v1 referral form is loaded only when it is opened (it is not part of the record's first paint).
const CreateReferralModal = dynamic(() => import("@/components/referrals/create-referral-modal").then((m) => m.CreateReferralModal), { ssr: false });

function countText(n: number | null, capped = false): string {
  if (n === null) return "";
  return ` (${capped ? "1,000+" : n})`;
}

/**
 * The record's header and tab bar (V2-11 11-02, D-3): identity, the allergy chip for clinical roles, the actions, and the tabs as links (deep-linkable
 * sub-routes; never prefetched: each tab's page reads on its own and only when opened). The counts come from the one profile read of the opening.
 */
export function ProfileHeader() {
  const { profile, roles } = useProfile();
  const pathname = usePathname();
  const timeZone = useClinicTimeZone();
  const p = profile.patient;
  const base = `/patients/${p.id}`;
  const [editOpen, setEditOpen] = useState(false);
  const [referOpen, setReferOpen] = useState(false);
  const canEdit = hasPerm(roles, "patients:edit") && !p.erased;
  const canRefer = hasPerm(roles, "consultations:edit") && !p.erased;

  const facts = [
    patientAgeText(p.dateOfBirth, p.age, timeZone),
    p.sex ? p.sex.charAt(0).toUpperCase() + p.sex.slice(1) : null,
    p.phone ? formatTenDigitsDisplay(p.phone) || p.phone : null,
  ].filter(Boolean);

  const tabs = [
    { href: base, current: pathname === base, label: "Overview", prefetch: false },
    { href: `${base}/visits`, current: pathname.startsWith(`${base}/visits`), label: `Visits${countText(profile.counts.visits, profile.counts.visitsCapped)}`, prefetch: false },
    ...(hasPerm(roles, "labs:view")
      ? [{ href: `${base}/documents`, current: pathname.startsWith(`${base}/documents`), label: `Documents${countText(profile.counts.documents)}`, prefetch: false }]
      : []),
    ...(hasPerm(roles, "billing:view")
      ? [{ href: `${base}/billing`, current: pathname.startsWith(`${base}/billing`), label: `Billing${countText(profile.counts.invoices)}`, prefetch: false }]
      : []),
    { href: `${base}/consent`, current: pathname.startsWith(`${base}/consent`), label: "Consent", prefetch: false },
  ];

  return (
    <div className="flex flex-col gap-4" data-profile-header="">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-title-2 font-semibold text-fg">{p.fullName}</h1>
            {p.erased && <Badge color="gray">Erased</Badge>}
            {p.abhaId ? (
              <Badge color="success" size="sm">
                ABHA {p.abhaId}
              </Badge>
            ) : null}
          </div>
          <p className="mt-1 text-body-sm text-fg-muted tabular-nums">{facts.join(" · ") || "No details recorded"}</p>
          {p.clinical && (
            <div className="mt-2">
              <AllergyChip allergies={p.allergies} />
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <Button variant="secondary" size="sm" startIcon={<Pencil aria-hidden="true" />} onClick={() => setEditOpen(true)}>
              Edit details
            </Button>
          )}
          {hasPerm(roles, "appointments:edit") && !p.erased && (
            <>
              <Link href={`/schedule?book=1&patient=${p.id}`} className={buttonClassName({ variant: "secondary", size: "sm" })}>
                <CalendarPlus aria-hidden="true" className="size-4" />
                <span>Book visit</span>
              </Link>
              <Link href="/today?walkin=1" className={buttonClassName({ variant: "primary", size: "sm" })}>
                <Clock aria-hidden="true" className="size-4" />
                <span>Add to queue</span>
              </Link>
            </>
          )}
          {canRefer && (
            <Button variant="secondary" size="sm" startIcon={<Share2 aria-hidden="true" />} onClick={() => setReferOpen(true)}>
              Refer
            </Button>
          )}
        </div>
      </div>

      <TabLinks label="Patient record" items={tabs} />

      {canEdit && <EditPatientSheet open={editOpen} onOpenChange={setEditOpen} />}
      {canRefer && referOpen && (
        <CreateReferralModal
          isOpen={referOpen}
          onClose={() => setReferOpen(false)}
          patientId={p.id}
          patientName={p.fullName}
          patientPhone={p.phone}
          onSuccess={(ref) => {
            setReferOpen(false);
            notify.success(`Referral to ${ref.referred_to_name} created. It is in Referrals.`);
          }}
        />
      )}
    </div>
  );
}

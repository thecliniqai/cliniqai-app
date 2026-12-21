"use client";

import React, { createContext, useContext, useState } from "react";
import type { RoleSet } from "@/lib/permissions";
import type { PatientProfile, ProfilePatient } from "@/features/patients/profile-schema";

/**
 * The open record (V2-11 11-02, D-3): the layout reads `public.patient_profile` once per opening and hands the answer to this provider; the header, the
 * tab bar and the Overview and Consent tabs read it from here, so moving between tabs reads nothing again and writes no second `patient.view` row. A save
 * applies its answer here (`update`), never by re-rendering the layout.
 */
interface ProfileContextValue {
  profile: PatientProfile;
  /** CLQ-19: every role the member holds (display gates only; the server and the database decide every read and write). */
  roles: RoleSet;
  tenantId: string;
  update: (change: (current: PatientProfile) => PatientProfile) => void;
  setPatient: (patch: Partial<ProfilePatient>) => void;
}

const ProfileContext = createContext<ProfileContextValue | null>(null);

export function ProfileProvider({ profile: initial, roles, tenantId, children }: { profile: PatientProfile; roles: RoleSet; tenantId: string; children: React.ReactNode }) {
  const [profile, setProfile] = useState(initial);
  const value: ProfileContextValue = {
    profile,
    roles,
    tenantId,
    update: (change) => setProfile((current) => change(current)),
    setPatient: (patch) => setProfile((current) => ({ ...current, patient: { ...current.patient, ...patch } })),
  };
  return <ProfileContext.Provider value={value}>{children}</ProfileContext.Provider>;
}

export function useProfile(): ProfileContextValue {
  const value = useContext(ProfileContext);
  if (!value) throw new Error("useProfile outside the patient record");
  return value;
}

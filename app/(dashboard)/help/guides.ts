import type { UserRole } from "@/lib/db/types";
import { ROLE_ORDER, type RoleSet } from "@/lib/permissions";

/**
 * The /help quick guides (V2-15 15-06, D-10): one short guide per kind of user, in the app's own screen names (the navigation's
 * labels: Today, Schedule, Patients, Collections, Team, Clinic, Plan & billing). Static text: no clinic or patient data.
 * Owner and admin share one guide; a member with several roles (CLQ-19) sees each of their guides, in the canonical role order.
 */
export type GuideId = "owner" | "doctor" | "receptionist" | "nurse";

export interface Guide {
  id: GuideId;
  title: string;
  summary: string;
  steps: readonly string[];
}

export const GUIDES: Readonly<Record<GuideId, Guide>> = {
  owner: {
    id: "owner",
    title: "Owner and admin",
    summary: "Set up the clinic, invite your team and keep an eye on billing.",
    steps: [
      "Check your clinic's name, address and registration details under Clinic.",
      "Invite each doctor, receptionist and nurse from Team. They get an e-mail invite and set their own password.",
      "Set clinic hours and each doctor's slots under Schedules.",
      "See your trial end, AutoPay and invoices under Plan & billing. Nothing is charged before the date shown there.",
      "Use Billing & Reports and Collections to see what was billed and collected each day.",
    ],
  },
  doctor: {
    id: "doctor",
    title: "Doctor",
    summary: "See your queue, run the consult and share the prescription.",
    steps: [
      "Open Today to see the patients waiting for you, in order.",
      "Open a patient to start the consult: vitals and history are on the same screen.",
      "Search diagnoses and medicines; the consult is saved as you type.",
      "Sign the consult, then print the prescription or share it on WhatsApp.",
      "Find past visits under Visits and earlier patients under Patients.",
    ],
  },
  receptionist: {
    id: "receptionist",
    title: "Receptionist",
    summary: "Register patients, book or add walk-ins, check them in and take payment.",
    steps: [
      "On Today, search for the patient first; register them only if they are new.",
      "Book an appointment from Schedule, or add a walk-in from Today.",
      "Check the patient in when they arrive so the doctor sees them in the queue.",
      "Take payment when the patient pays, then print or share the receipt. Collections shows the day's total.",
      "If the network drops, wait for the banner to clear and press Retry. Do not press the main button twice.",
    ],
  },
  nurse: {
    id: "nurse",
    title: "Nurse",
    summary: "Record vitals so the doctor has them before the consult.",
    steps: [
      "Open Today to see who has checked in.",
      "Open the patient and record their vitals.",
      "Look up a patient under Patients, or see the day's bookings under Schedule.",
      "Billing is not shown to nurses; ask the front desk for payment questions.",
    ],
  },
};

const GUIDE_OF_ROLE: Readonly<Record<UserRole, GuideId>> = {
  owner: "owner",
  admin: "owner",
  doctor: "doctor",
  receptionist: "receptionist",
  nurse: "nurse",
};

/** The guides for a member's roles: canonical role order, each guide once. */
export function guidesForRoles(roles: RoleSet): Guide[] {
  const ids: GuideId[] = [];
  for (const role of ROLE_ORDER) {
    if (!roles.includes(role)) continue;
    const id = GUIDE_OF_ROLE[role];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.map((id) => GUIDES[id]);
}

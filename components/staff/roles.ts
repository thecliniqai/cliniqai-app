import type { UserRole } from "@/lib/db/types";
import { sortRoles } from "@/lib/permissions";

/**
 * CLQ-19 (multi-role staff): the screen-only role helpers. The role order, the assignable roles and `sortRoles` come from `lib/permissions`
 * (ROLE_ORDER: Owner, Admin, Doctor, Nurse, Receptionist, PO D10), the role names and lists from `features/staff/formatters` (ROLE_LABELS,
 * formatRoleList). Client-safe and pure.
 */

/** The one-line help under each checkbox (what the role adds). Plain words, no permission keys. */
export const ROLE_HINT: Record<UserRole, string> = {
  owner: "Full control of the clinic.",
  admin: "Staff, settings, billing and reports.",
  doctor: "Consultations, prescriptions and their own schedule.",
  nurse: "Triage and vitals.",
  receptionist: "Front desk: patients, bookings, check-in and payments.",
};

/** The same role set, whatever the order or duplicates. */
export function sameRoles(a: readonly UserRole[], b: readonly UserRole[]): boolean {
  const x = sortRoles(a);
  const y = sortRoles(b);
  return x.length === y.length && x.every((r, i) => r === y[i]);
}

/** The roles added and removed between two sets, each in display order. */
export function roleDiff(from: readonly UserRole[], to: readonly UserRole[]): { added: UserRole[]; removed: UserRole[] } {
  return { added: sortRoles(to.filter((r) => !from.includes(r))), removed: sortRoles(from.filter((r) => !to.includes(r))) };
}

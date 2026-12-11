import type { UserRole } from "@/lib/db/types";

/**
 * CLQ-19 (multi-role staff): how roles are shown and offered on screen. Client-safe and pure, so the Team page, the shell, `/join` and their unit
 * specs share one definition.
 *
 * PO D10 (2026-12-11): a member's roles always show in this fixed order: Owner, Admin, Doctor, Nurse, Receptionist.
 * PO D3 / D4 point 3: owner is never offered in an invitation or in the role editor; ownership moves only through "Make owner".
 */
export const ROLE_ORDER: readonly UserRole[] = ["owner", "admin", "doctor", "nurse", "receptionist"];

/** The roles the invite form and the role editor may offer (never owner). */
export const ASSIGNABLE_ROLES: readonly UserRole[] = ["admin", "doctor", "nurse", "receptionist"];

export const ROLE_LABEL: Record<UserRole, string> = {
  owner: "Owner",
  admin: "Admin",
  doctor: "Doctor",
  nurse: "Nurse",
  receptionist: "Receptionist",
};

/** The one-line help under each checkbox (what the role adds). Plain words, no permission keys. */
export const ROLE_HINT: Record<UserRole, string> = {
  owner: "Full control of the clinic.",
  admin: "Staff, settings, billing and reports.",
  doctor: "Consultations, prescriptions and their own schedule.",
  nurse: "Triage and vitals.",
  receptionist: "Front desk: patients, bookings, check-in and payments.",
};

function isRole(value: unknown): value is UserRole {
  return typeof value === "string" && (ROLE_ORDER as readonly string[]).includes(value);
}

/** The roles, known values only, without duplicates, in the fixed display order (D10). */
export function sortRoles(roles: readonly unknown[]): UserRole[] {
  const held = new Set(roles.filter(isRole));
  return ROLE_ORDER.filter((r) => held.has(r));
}

/** "Doctor", "Nurse and Receptionist", "Admin, Doctor and Nurse" (fixed order). Empty for no role. */
export function rolesText(roles: readonly unknown[], labels: Record<UserRole, string> = ROLE_LABEL): string {
  const names = sortRoles(roles).map((r) => labels[r]);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The same role set, whatever the order or duplicates. */
export function sameRoles(a: readonly unknown[], b: readonly unknown[]): boolean {
  const x = sortRoles(a);
  const y = sortRoles(b);
  return x.length === y.length && x.every((r, i) => r === y[i]);
}

/** Whether the set holds any of `wanted`. */
export function holdsAny(roles: readonly UserRole[], ...wanted: UserRole[]): boolean {
  return wanted.some((r) => roles.includes(r));
}

/** The roles added and removed between two sets, each in display order. */
export function roleDiff(from: readonly UserRole[], to: readonly UserRole[]): { added: UserRole[]; removed: UserRole[] } {
  return { added: sortRoles(to.filter((r) => !from.includes(r))), removed: sortRoles(from.filter((r) => !to.includes(r))) };
}

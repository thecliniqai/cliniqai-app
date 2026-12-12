/**
 * Doctor and staff display name resolution utilities.
 * Pure formatting functions safe for both client and server components.
 */

const ROLE_LABEL_ORDER = ["owner", "admin", "doctor", "nurse", "receptionist"] as const;

/** CLQ-19 (D10): the role names as shown, in the fixed order. */
export const ROLE_LABELS: Readonly<Record<(typeof ROLE_LABEL_ORDER)[number], string>> = {
  owner: "Owner",
  admin: "Admin",
  doctor: "Doctor",
  nurse: "Nurse",
  receptionist: "Receptionist",
};

/**
 * CLQ-19 (D9, D10): the roles as words in the fixed order (owner, admin, doctor, nurse, receptionist): "Receptionist",
 * "Nurse and Receptionist", "Admin, Doctor and Nurse". Unknown values are left out; an empty list gives "".
 */
export function formatRoleList(roles: readonly string[]): string {
  const words = ROLE_LABEL_ORDER.filter((r) => roles.includes(r)).map((r) => ROLE_LABELS[r]);
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

export function formatDoctorDisplayName(
  fullName?: string | null,
  fallbackIndex?: number,
  email?: string | null
): string {
  if (fullName && fullName.trim().length > 0) {
    const trimmed = fullName.trim();
    if (trimmed.toLowerCase().startsWith("dr.") || trimmed.toLowerCase().startsWith("dr ")) {
      return trimmed;
    }
    return `Dr. ${trimmed}`;
  }
  if (email && email.includes("@")) {
    const prefix = email.split("@")[0];
    const capitalized = prefix.charAt(0).toUpperCase() + prefix.slice(1);
    return `Dr. ${capitalized}`;
  }
  return fallbackIndex !== undefined ? `Doctor (${fallbackIndex})` : "Doctor";
}

/**
 * A staff member's display name. CLQ-19 (D10): "Dr." is added when the member holds the doctor role among theirs; `roles`
 * may be one role (a legacy caller) or the member's set (the label then names the highest role).
 */
export function formatStaffDisplayName(
  fullName?: string | null,
  roles?: string | readonly string[],
  fallbackIndex?: number
): string {
  const set: readonly string[] = typeof roles === "string" ? [roles] : (roles ?? []);
  const role = ROLE_LABEL_ORDER.find((r) => set.includes(r)) ?? set[0];
  if (fullName && fullName.trim().length > 0) {
    const trimmed = fullName.trim();
    if (set.includes("doctor")) {
      return trimmed.toLowerCase().startsWith("dr.") || trimmed.toLowerCase().startsWith("dr ")
        ? trimmed
        : `Dr. ${trimmed}`;
    }
    return trimmed;
  }
  const roleLabel = role ? role.charAt(0).toUpperCase() + role.slice(1) : "Staff";
  return fallbackIndex !== undefined ? `${roleLabel} (${fallbackIndex})` : roleLabel;
}

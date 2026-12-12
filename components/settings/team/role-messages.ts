/** The refusals of `set_member_roles` (000199) the role editor explains in its own words. */
export type SetMemberRolesCode =
  | "LAST_ADMIN"
  | "STALE_ROLES"
  | "OWNER_VIA_TRANSFER"
  | "FORBIDDEN"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_NOT_ACTIVE"
  | "INPUT_INVALID"
  | "RATE_LIMITED"
  | "INTERNAL";

/**
 * CLQ-19: the role editor's fixed texts (never database text). One place, so the dialog and its unit spec read the same words.
 */
const MESSAGES: Record<SetMemberRolesCode, string> = {
  LAST_ADMIN: "You are the clinic's last admin, so you can't remove your own Admin role. Give someone else the Admin role first.",
  STALE_ROLES: "Someone changed these roles on another device. The current roles are shown now; check them and save again.",
  OWNER_VIA_TRANSFER: "The owner's role can't be changed here. Ownership moves only with Make owner.",
  FORBIDDEN: "Only an owner or an admin can change roles.",
  MEMBER_NOT_FOUND: "This staff member is no longer in the clinic. Reload the page.",
  MEMBER_NOT_ACTIVE: "This staff member is suspended. Reactivate them before changing their roles.",
  INPUT_INVALID: "Choose at least one role.",
  RATE_LIMITED: "Too many changes in a short time. Wait a minute and try again.",
  INTERNAL: "The roles could not be saved. Try again.",
};

/** The text for a refused role change: ours for every known code, else the action's own fixed message, else the generic one. */
export function roleChangeError(code: string, message?: string): string {
  return (MESSAGES as Record<string, string>)[code] ?? message ?? MESSAGES.INTERNAL;
}

/** At least one role (the ticket's rule; the database refuses an empty set too). */
export const ROLES_REQUIRED = "Choose at least one role.";

/** PO D7: when a change reaches the person's screens. */
export const ROLES_TAKE_EFFECT = "Changes apply within a few minutes, or straight away after they sign out and in again.";

/** PO D6: shown before saving when Doctor is being removed. */
export const DOCTOR_REMOVAL_NOTE = "Their upcoming appointments stay booked. You'll see how many after saving.";

/** PO D6: after saving, when Doctor was removed from someone with future bookings. */
export function futureVisitsWarning(count: number, name: string): string {
  const what = count === 1 ? "1 upcoming appointment stays" : `${count} upcoming appointments stay`;
  return `${what} booked with ${name}. Reassign ${count === 1 ? "it" : "them"} from the Schedule.`;
}

/** Why Save is off in the role editor: the name needs at least two characters (shown under the field, tied to it). */
export const NAME_TOO_SHORT = "Enter a name of at least 2 characters to save.";

/**
 * Make owner (CLQ-19): an owner holds only the Owner role, so a doctor who becomes owner leaves the doctor list while the clinic's
 * "owner is a practising doctor" setting is off. Their open work stays booked (the D6 count).
 */
export function transferDoctorWarning(name: string, openVisits: number): string {
  const base = `${name} holds the Doctor role, and an owner holds only the Owner role. They stop being listed as a doctor because the clinic's "owner is a practising doctor" setting is off.`;
  if (openVisits <= 0) return `${base} They have no upcoming appointments.`;
  const what = openVisits === 1 ? "1 upcoming or open appointment stays" : `${openVisits} upcoming or open appointments stay`;
  return `${base} ${what} booked with them; reassign ${openVisits === 1 ? "it" : "them"} from the Schedule, or turn the setting on.`;
}

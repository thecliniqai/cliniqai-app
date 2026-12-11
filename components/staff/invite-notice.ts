import type { UserRole } from "@/lib/db/types";
import { rolesText } from "./roles";

const LOWER: Record<UserRole, string> = {
  owner: "owner",
  admin: "admin",
  doctor: "doctor",
  receptionist: "receptionist",
  nurse: "nurse",
};

/**
 * The invitation answer the notice reads. `roles` / `previousRoles` (CLQ-19, a role set) win over the single `role` / `previousRole` of the
 * one-role answer, which stays accepted until the contract step.
 */
export interface InviteNoticeInput {
  outcome: "sent" | "replaced" | "already_pending";
  role?: UserRole;
  previousRole?: UserRole;
  roles?: readonly UserRole[];
  previousRoles?: readonly UserRole[];
}

function setText(roles: readonly UserRole[] | undefined, role: UserRole | undefined): string | undefined {
  const text = rolesText(roles && roles.length > 0 ? roles : role ? [role] : [], LOWER);
  return text || undefined;
}

/**
 * What the owner is told after an invitation (V2-05 05-12, M-REINVITE): a new invitation, a replaced one, or one
 * already pending. The roles named are the ones the invitation in the database carries (`result.roles`, or `result.role`, 000094 / N-2),
 * never the roles picked in the form: when two invitations to one address race, the pending one may carry other roles.
 * CLQ-19: a set reads "nurse and receptionist" (fixed order, D10).
 */
export function inviteNotice(email: string, result: InviteNoticeInput): string {
  const asRoles = setText(result.roles, result.role);
  if (result.outcome === "replaced") {
    const previous = setText(result.previousRoles, result.previousRole) ?? "earlier";
    return asRoles
      ? `The pending ${previous} invitation for ${email} was cancelled. A new ${asRoles} invitation was sent.`
      : `The pending ${previous} invitation for ${email} was cancelled. A new invitation was sent.`;
  }
  if (result.outcome === "already_pending") {
    return asRoles
      ? `An invitation for ${email} as ${asRoles} is already pending. No new email was sent; resend it from the list if needed.`
      : `An invitation for ${email} is already pending. No new email was sent; resend it from the list if needed.`;
  }
  return `Invitation created for ${email}.`;
}

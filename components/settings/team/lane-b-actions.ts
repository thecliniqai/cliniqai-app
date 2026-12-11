/**
 * CLQ-19 lane B contract (UI lane, server actions). The server lane (v2/clq-19-server) adds `inviteStaff({ email, roles })` and
 * `setMemberRoles({ membershipId, roles, expectedRoles })` to `features/staff/actions.ts`. These wrappers carry those exact names and shapes so the
 * Team page compiles and works for a single role today; at integration each body becomes a direct call of the lane B action and this file is deleted.
 * No role set is ever sent through a single-role path: before integration a multi-role request is refused (NOT_INTEGRATED), never narrowed.
 */
import { inviteStaff as legacyInviteStaff, type InviteStaffOutcome } from "@/features/staff/actions";
import type { UserRole } from "@/lib/db/types";
import { sortRoles } from "@/components/staff/roles";

export type InviteRolesResult =
  | { success: true; inviteId: string; outcome: InviteStaffOutcome; roles?: UserRole[]; previousRoles?: UserRole[] }
  | { success: false; error: string };

// CLQ-19 lane B contract: inviteStaff({ email, roles: Role[] }) answering the stored role set (`roles`) and, on a replace, the previous set.
export async function inviteStaffRoles(input: { email: string; roles: UserRole[] }): Promise<InviteRolesResult> {
  const roles = sortRoles(input.roles);
  if (roles.length !== 1) return { success: false, error: NOT_INTEGRATED_MESSAGE };
  const res = await legacyInviteStaff({ email: input.email, role: roles[0]! });
  if (!res.success) return res;
  return {
    success: true,
    inviteId: res.inviteId,
    outcome: res.outcome,
    ...(res.role ? { roles: [res.role] } : {}),
    ...(res.previousRole ? { previousRoles: [res.previousRole] } : {}),
  };
}

/** The refusals of `set_member_roles` the role editor explains (000199), plus the lane-only NOT_INTEGRATED. */
export type SetMemberRolesCode =
  | "LAST_ADMIN"
  | "STALE_ROLES"
  | "OWNER_VIA_TRANSFER"
  | "FORBIDDEN"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_NOT_ACTIVE"
  | "INPUT_INVALID"
  | "RATE_LIMITED"
  | "NOT_INTEGRATED"
  | "INTERNAL";

export type SetMemberRolesResult =
  | { ok: true; roles: UserRole[]; added: UserRole[]; removed: UserRole[]; futureVisits: number }
  | { ok: false; code: SetMemberRolesCode | (string & {}); message?: string };

const NOT_INTEGRATED_MESSAGE = "Choosing more than one role is not available yet.";

// CLQ-19 lane B contract: setMemberRoles({ membershipId, roles, expectedRoles }) → { ok, roles, added, removed, futureVisits } | { ok: false, code }.
// The server lane's action calls `set_member_roles` (000199). Until it lands, nothing is sent.
export async function setMemberRoles(input: { membershipId: string; roles: UserRole[]; expectedRoles: UserRole[] }): Promise<SetMemberRolesResult> {
  void input;
  return { ok: false, code: "NOT_INTEGRATED", message: NOT_INTEGRATED_MESSAGE };
}

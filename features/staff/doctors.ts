import { hasRole, type RoleSet } from "@/lib/permissions";

/**
 * CLQ-19 (D1; D5 rejected): whether a member is offered as a visit's doctor: holding the doctor role (alone or with any other
 * role), or holding owner while the clinic's "owner is a practising doctor" setting is on. The admin role alone never is
 * (V2-08 R-2). The database applies the same rule (`today_board`, `schedule_range`, `session_bootstrap`, 000199). Client-safe.
 */
export function isDirectoryDoctor(roles: RoleSet, ownerPracticing: boolean): boolean {
  return hasRole(roles, "doctor") || (hasRole(roles, "owner") && ownerPracticing);
}

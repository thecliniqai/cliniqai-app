import { UserRole } from "@/lib/db/types";
import { Permission, PERMISSION_KEYS, ROLE_PERMISSIONS } from "./matrix";

export * from "./matrix";

export class PermissionDeniedError extends Error {
  constructor(message = "You do not have permission to perform this action.") {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

/**
 * CLQ-19 (D11, PO 2026-12-11): a member holds a SET of roles and their permissions are the UNION of those roles. Every
 * permission decision in the app takes the whole set; the single `role` the database still derives (the highest role,
 * D12) is for display and audit only and must never decide a permission (`tests/security/single-role-guard.spec.ts`).
 */
export type RoleSet = readonly UserRole[];

/** The five roles in their fixed order (D10): owner, admin, doctor, nurse, receptionist. */
export const ROLE_ORDER: readonly UserRole[] = ["owner", "admin", "doctor", "nurse", "receptionist"];

/** The roles a member may hold together through the invite form and the role editor (owner moves only by transfer, D3). */
export const ASSIGNABLE_ROLES = ["admin", "doctor", "nurse", "receptionist"] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * One role's permission, the per-role CASE (the TS mirror of `authz.role_has_permission`). Only the union below, the
 * role-audience tables and the parity/guard tests use it: a permission decision about a person goes through {@link hasPerm}.
 */
export function roleHasPerm(role: UserRole, perm: Permission): boolean {
  const perms = ROLE_PERMISSIONS[role];
  if (!perms) return false;
  if (perms.includes("*")) return true;
  return perms.includes(perm);
}

/**
 * A role set, or ONE role as a one-element set. The single-role form exists only for the client components that still
 * receive a `role` prop until the CLQ-19 UI lane moves them to `roles`; server code always has the set (contexts carry
 * no single role), and `tests/security/single-role-guard.spec.ts` refuses the single form in `app/`, `features/` and `lib/`.
 */
export type RoleInput = RoleSet | UserRole;

function asSet(roles: RoleInput): RoleSet {
  if (typeof roles === "string") return [roles];
  return Array.isArray(roles) ? roles : [];
}

/**
 * Whether a member holding `roles` has `perm`: true when any of the roles has it (the TS mirror of
 * `authz.roles_have_permission`). An empty or missing set has nothing (fail closed).
 */
export function hasPerm(roles: RoleInput, perm: Permission): boolean {
  return asSet(roles).some((role) => roleHasPerm(role, perm));
}

/** Asserts that a member holding `roles` has a permission, throwing PermissionDeniedError if not. */
export function assertPerm(roles: RoleInput, perm: Permission): void {
  if (!hasPerm(roles, perm)) {
    throw new PermissionDeniedError();
  }
}

/** Whether the set holds `role` (owner-only gates, the doctor directory, display). */
export function hasRole(roles: RoleSet, role: UserRole): boolean {
  return Array.isArray(roles) && roles.includes(role);
}

/** Whether the set holds any of `wanted`. */
export function hasAnyRole(roles: RoleSet, wanted: readonly UserRole[]): boolean {
  return Array.isArray(roles) && roles.some((r) => wanted.includes(r));
}

/** Every permission key the set holds (the union; owner's wildcard expands to every key). */
export function permissionsOf(roles: RoleSet): ReadonlySet<Exclude<Permission, "*">> {
  return new Set(PERMISSION_KEYS.filter((key) => hasPerm(roles, key)));
}

/**
 * The highest role of the set (owner > admin > doctor > nurse > receptionist): the database's derived `role` (D12). For
 * display and audit only, never for a permission decision. Undefined for an empty set.
 */
export function primaryRole(roles: RoleSet): UserRole | undefined {
  return ROLE_ORDER.find((r) => hasRole(roles, r));
}

/**
 * A role list from outside the type system (a database row, a cookie, an RPC answer) as a valid set in canonical order,
 * or null: at least one role, only the five roles, no duplicate, and owner only on its own (`private.roles_valid`, 000199).
 */
export function parseRoleSet(value: unknown): UserRole[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > ROLE_ORDER.length) return null;
  const seen = new Set<UserRole>();
  for (const r of value) {
    if (typeof r !== "string" || !(ROLE_ORDER as readonly string[]).includes(r)) return null;
    if (seen.has(r as UserRole)) return null;
    seen.add(r as UserRole);
  }
  if (seen.has("owner") && seen.size > 1) return null;
  return ROLE_ORDER.filter((r) => seen.has(r));
}

/** The set in canonical order (D10), without duplicates. */
export function sortRoles<R extends UserRole>(roles: readonly R[]): R[] {
  return (ROLE_ORDER as readonly R[]).filter((r) => roles.includes(r));
}

/**
 * @deprecated CLQ-19 transition only: the one role handed to a client component that still takes a single `role` prop
 * until the UI lane moves it to `roles` (the highest role, which under-grants a multi-role member in that component's
 * display; the database decides every read and write). Every call site is listed in
 * `tests/security/single-role-guard.spec.ts` (PENDING_UI_LANE) and disappears with the UI lane.
 */
export function legacySingleRole(roles: RoleSet): UserRole {
  return primaryRole(roles) ?? "receptionist";
}

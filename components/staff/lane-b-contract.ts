/**
 * CLQ-19 lane B contract (UI lane, pure helpers). Every export here stands in for an API the server lane (v2/clq-19-server) adds in `lib/**` or
 * `features/**`; the UI codes against these names and shapes so it compiles before that lane lands. At integration each one is replaced by the
 * lane B import named on it, and this file is deleted. Client- and server-safe (no server-only import).
 */
import type { UserRole } from "@/lib/db/types";
import { hasPerm } from "@/lib/permissions";
import type { Permission } from "@/lib/permissions/matrix";
import { modesOf, type TodayMode } from "@/features/today/schema";
import { navForRole, type NavAction, type NavDestination, type NavModel } from "@/lib/nav/nav-for-role";
import { sortRoles } from "./roles";

// CLQ-19 lane B contract: the member's role set. Lane B puts `roles` on ActiveMembership / ServiceContext / TeamMember / TeamInvitation;
// until then a single `role` is a set of one. Replace with a direct `.roles` read.
export function rolesOf(x: { role: UserRole; roles?: readonly UserRole[] | null }): UserRole[] {
  const roles = x.roles && x.roles.length > 0 ? sortRoles(x.roles) : [];
  return roles.length > 0 ? roles : [x.role];
}

// CLQ-19 lane B contract: `hasPerm(roles, perm)` (lib/permissions, OR over the roles). Replace with the lane B call.
export function hasAnyPerm(roles: readonly UserRole[], perm: Permission): boolean {
  return roles.some((r) => hasPerm(r, perm));
}

/** PO D2: a multi-role user's Today modes in this order; the first is the default. */
const MODE_PRECEDENCE: readonly TodayMode[] = ["doctor", "front", "triage"];

// CLQ-19 lane B contract: `todayModesFor(roles): TodayMode[]` (features/today). A single role keeps its own modes (an owner: front desk first,
// then "My queue", unchanged by PO D5); several roles get the union ordered doctor > front > triage (D2). Replace with the lane B import.
export function todayModesFor(roles: readonly UserRole[]): TodayMode[] {
  if (roles.length <= 1) return [...modesOf(roles[0] ?? "receptionist")];
  const union = new Set(roles.flatMap((r) => modesOf(r)));
  return MODE_PRECEDENCE.filter((m) => union.has(m));
}

/**
 * PO D2: the mode Today opens in: the `?mode=` asked for when this user may use it, else the one remembered on this device (`today_mode`), else
 * the first of their modes. UI-owned (the page and the switch share it); not part of the lane B contract.
 */
export function pickTodayMode(modes: readonly TodayMode[], requested: string | null | undefined, remembered: string | null | undefined): TodayMode {
  return modes.find((m) => m === requested) ?? modes.find((m) => m === remembered) ?? modes[0] ?? "front";
}

/** The device cookie that remembers the last Today mode (D2). Not PHI: one of three fixed words. */
export const TODAY_MODE_COOKIE = "today_mode";

/** The BottomBar's cell cap (IA §3.1, `BOTTOM_BAR_MAX` in lib/nav): the rest of the primary group goes to More. */
const BOTTOM_MAX = 4;

/** Which role's view of a destination wins (its label and its place in the bottom bar): the D2 order. */
const NAV_PRECEDENCE: readonly UserRole[] = ["owner", "doctor", "admin", "receptionist", "nurse"];

// CLQ-19 lane B contract: `navForRoles(roles): NavModel` (lib/nav). The union of each role's destinations: a destination is primary when any role
// has it primary; labels come from the role first in the D2 order (a doctor's "My Schedule"); the bottom bar keeps at most four, the rest goes to
// More. Replace with the lane B import.
export function navForRoles(roles: readonly UserRole[]): NavModel {
  if (roles.length <= 1) return navForRole(roles[0] ?? "receptionist");
  const ordered = NAV_PRECEDENCE.filter((r) => roles.includes(r));
  const models = ordered.map((r) => navForRole(r));
  const byId = new Map<string, NavDestination>();
  for (const model of models) {
    for (const d of [...model.primary, ...model.secondary]) {
      const seen = byId.get(d.id);
      if (!seen) byId.set(d.id, { ...d });
      else if (d.group === "primary") seen.group = "primary";
    }
  }
  const all = [...byId.values()];
  const primary = all.filter((d) => d.group === "primary");
  const secondary = all.filter((d) => d.group === "secondary");
  const bottomSeen = new Set<string>();
  const bottom: string[] = [];
  // Round-robin over the roles' own bottom bars, so each role keeps its first destinations before any role's fourth.
  const longest = Math.max(...models.map((m) => m.bottom.length));
  for (let i = 0; i < longest && bottom.length < BOTTOM_MAX; i++) {
    for (const m of models) {
      const id = m.bottom[i];
      if (id && !bottomSeen.has(id) && bottom.length < BOTTOM_MAX) {
        bottomSeen.add(id);
        bottom.push(id);
      }
    }
  }
  const unionActions = (pick: (m: NavModel) => NavAction[]): NavAction[] => {
    const out = new Map<string, NavAction>();
    for (const m of models) for (const a of pick(m)) if (!out.has(a.id)) out.set(a.id, a);
    return [...out.values()];
  };
  return {
    primary,
    secondary,
    bottom: primary.filter((d) => bottomSeen.has(d.id)).map((d) => d.id),
    newActions: unionActions((m) => m.newActions),
    actions: unionActions((m) => m.actions),
    home: models[0]?.home ?? "/today",
  };
}

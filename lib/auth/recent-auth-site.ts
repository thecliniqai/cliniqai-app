import "server-only";

/**
 * V2-11 11-03 -> 11-04: the ONE place where the recent-authentication guard (D-11, AUTH_REDESIGN §3.5) is added for the staff actions that need it.
 * 11-03 builds the actions and routes them through {@link recentAuthCheckpoint}; plan 11-04 builds `requireRecentAuth(level)` in
 * `lib/auth/recent-auth.ts` and replaces this body with that call (aal2 when the owner has a verified TOTP factor, else a password within 10
 * minutes; `most-sensitive` also re-checks `session_is_live`). Until then the checkpoint passes: the actions are still guarded by their
 * session, permission and fresh-membership checks (`sensitive` in `lib/auth/sensitive-actions.ts`) and by the database commands' own rules.
 *
 * Call sites (each awaits it after the context guard and before the write):
 *   - `features/staff/actions.ts#transferOwnershipAction`: "most-sensitive" (D-7);
 *   - `features/settings/actions.ts#updateStaffMember` when the requested role is owner or admin: "sensitive" (role grants, D-11).
 */
export type RecentAuthLevel = "sensitive" | "most-sensitive";
export type RecentAuthSite = "staff.owner_transfer" | "staff.role_grant";

export type RecentAuthOutcome = { ok: true } | { ok: false; error: string; reason: "RECENT_AUTH_REQUIRED" };

export async function recentAuthCheckpoint(site: RecentAuthSite, level: RecentAuthLevel): Promise<RecentAuthOutcome> {
  void site;
  void level;
  return { ok: true };
}

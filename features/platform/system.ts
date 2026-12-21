import "server-only";

import { getSystemDb } from "@/lib/supabase/system";
import { errorTag, log } from "@/lib/log";

/**
 * V2-13c 13C-02 (D-14, AUTH_REDESIGN §4.6 recovery; proposed ADR-0005 A6): the assisted TOTP reset's Auth admin call. Its one
 * caller is `resetMemberMfaAction` in ./actions.ts (ESLint zone A6), AFTER the platform admin check and AFTER
 * `platform.reset_member_mfa_record` (actor rule: admin row + aal2) recorded the audit row and answered the factor ids. That RPC
 * refuses a platform admin and a user with no clinic membership, so this never touches an admin's own factors; the ids are the
 * RPC's answer, never caller input.
 */
const db = () => getSystemDb("platform.member_mfa_reset");

/** Deletes the given TOTP factors of `userId`; a factor already gone (404) counts as deleted. */
export async function deleteMemberTotpFactors(userId: string, factorIds: readonly string[]): Promise<{ ok: boolean }> {
  const admin = db().auth.admin.mfa;
  for (const id of factorIds) {
    const { error } = await admin.deleteFactor({ id, userId });
    if (error && error.status !== 404) {
      log.warn({ event: "platform.member_mfa_reset.delete_failed", code: errorTag(error) });
      return { ok: false };
    }
  }
  return { ok: true };
}

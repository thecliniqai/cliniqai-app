import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, DocumentShareResourceType, ShareTokenResourceType } from "@/lib/db/types";
import { hasPerm, type Permission, type RoleSet } from "@/lib/permissions";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * App permissions that allow minting (or revoking) a public link of each type: any one of the listed permissions.
 * Each entry is the read permission of the shared resource (its RLS key since V2-05 05-02b/05-02c). The database
 * enforces the same rule in `share_type_roles` (000061), used by `create_share_token` and `revoke_share_token` together
 * with the active clinic (R-42); keep the two in sync (tests/security/review-fixes-db.spec.ts compares them for every
 * role and type). For an invoice the database also requires, without billing:view, that the invoice's visit is the
 * caller's own (a doctor's Sign & Bill message, R-7).
 */
export const SHARE_LINK_PERMISSIONS: Record<ShareTokenResourceType, readonly Permission[]> = {
  // sharePrescriptionViaWhatsApp, sendConsolidatedConsultationWhatsApp
  prescription: ["prescriptions:view"],
  // shareReceiptViaWhatsApp (billing:view); sendConsolidatedConsultationWhatsApp links the doctor's own visit's receipt
  invoice: ["billing:view", "consultations:edit"],
  // generateDocumentShareToken, shareLabReportViaWhatsApp
  patient_document: ["labs:view"],
  // shareReferralLetterViaWhatsApp
  referral: ["consultations:view"],
  // system-issued reschedule links; revocation only
  appointment: ["appointments:edit"],
};

export function canManageShareLink(roles: RoleSet, type: ShareTokenResourceType): boolean {
  return SHARE_LINK_PERMISSIONS[type].some((perm) => hasPerm(roles, perm));
}

/**
 * Revokes a share link of the caller's tenant through `revoke_share_token` (000021): the tenant comes from the token
 * row, the role rule is the one for creation, and the revocation is audited in the database. Returns false on any
 * refusal (missing token, other tenant, role not allowed).
 */
export async function revokeShareToken(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: SupabaseClient<Database, any, any>,
  tokenId: string
): Promise<boolean> {
  const { error } = await db.rpc("revoke_share_token", { p_token_id: tokenId });
  if (error) {
    log.error({ event: "sharing.token_revoke.failed", code: errorTag(error), requestId: await getRequestId() });
    return false;
  }
  return true;
}

/**
 * Creates a 7-day public share token through `create_share_token` (000020/000021, P0-04). The tenant is derived inside
 * the database from the resource row, the caller must be a member of that tenant with a role allowed for the type
 * (SHARE_LINK_PERMISSIONS), and the creation is audited there; members cannot insert tokens directly. Only the token's
 * SHA-256 hash is stored (000022, AR2-L1): the token returned here is the only copy, so callers hand it to the
 * recipient and never persist it. `db` is the acting user's JWT client (`ctx.db`). Returns null on any refusal (missing resource, other
 * tenant's resource, no session): callers map that to their own "could not create link" error.
 */
export async function createShareToken(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: SupabaseClient<Database, any, any>,
  resourceType: DocumentShareResourceType,
  resourceId: string
): Promise<{ token: string; expiresAt: string } | null> {
  const { data, error } = await db.rpc("create_share_token", {
    p_resource_type: resourceType,
    p_resource_id: resourceId,
  });

  const row = Array.isArray(data) ? data[0] : null;
  if (error || !row?.token) {
    if (error) {
      log.error({ event: "sharing.token_create.failed", code: errorTag(error), requestId: await getRequestId() });
    }
    return null;
  }

  return { token: row.token, expiresAt: row.expires_at };
}

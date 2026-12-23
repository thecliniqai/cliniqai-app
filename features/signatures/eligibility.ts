import "server-only";

import type { ServiceContext } from "@/lib/auth/context";
import { isDirectoryDoctor } from "@/features/staff/doctors";
import { hasRole } from "@/lib/permissions";
import { errorTag, log } from "@/lib/log";

/**
 * CLQ-37: whether the signed-in member may keep their own signature in the session's clinic: the directory's doctor rule
 * (`isDirectoryDoctor`): the doctor role, or the owner while the clinic's "owner is a practising doctor" setting is on. The database
 * applies the same rule (`private.signature_doctor_context`, the storage INSERT policy, 000215); this check only decides what the app
 * offers and refuses early. Only an owner without the doctor role costs a read (their own clinic's flag, under RLS); a failed read
 * offers nothing (fail closed).
 */
export async function isSignatureDoctor(ctx: ServiceContext): Promise<boolean> {
  if (hasRole(ctx.roles, "doctor")) return true;
  if (!hasRole(ctx.roles, "owner")) return false;
  const { data, error } = await ctx.db.from("tenants").select("owner_is_practicing_doctor").eq("id", ctx.tenantId).maybeSingle();
  if (error || !data) {
    if (error) log.warn({ event: "signature.owner_practising_read_failed", code: errorTag(error) });
    return false;
  }
  return isDirectoryDoctor(ctx.roles, (data as { owner_is_practicing_doctor: boolean | null }).owner_is_practicing_doctor ?? true);
}

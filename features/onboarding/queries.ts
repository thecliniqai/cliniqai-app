import "server-only";

import type { ServiceContext } from "@/lib/auth/context";
import { hasPerm } from "@/lib/permissions";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * CLQ-13 B1 (plan §2.6, PO D8): the Today "Finish setup" list. One read-only, tenant-scoped read of existing tables under the
 * caller's own session (RLS; no service-role client, no new table, no write). The tenant and role come from the session's
 * `ServiceContext` (`requireServiceContext`), never from input; only roles with `clinic:manage` (owner, admin) get a list.
 *
 * "Done" rules (an item whose completion cannot be read cheaply is dropped, not guessed):
 * - plan: always done here (Today needs full access); the label says "Free trial started" while `trialing`, else "Plan active";
 * - address: `tenants.address` is set (Settings → Clinic; the clinic has no phone field there, so phone is not an item);
 * - doctor: an active member has a medical council registration number (Settings → Clinic, doctor details);
 * - team: the clinic has another active member, or an open invitation (not accepted, revoked or expired) (Settings → Team).
 * Working hours are not an item: every doctor membership starts with a default weekly schedule (migration 000012), so "set"
 * cannot be told apart from "never touched".
 * Counts use `head: true` (no row data leaves the database: only whether something exists).
 */
export type SetupItemKey = "plan" | "address" | "doctor" | "team";

export interface SetupChecklist {
  clinicName: string | null;
  trialing: boolean;
  items: Array<{ key: SetupItemKey; done: boolean; href: string | null }>;
}

export const SETUP_ITEM_HREFS: Record<Exclude<SetupItemKey, "plan">, string> = {
  address: "/settings/clinic",
  doctor: "/settings/clinic",
  team: "/settings/team",
};

export async function readSetupChecklist(ctx: ServiceContext): Promise<SetupChecklist | null> {
  if (!hasPerm(ctx.roles, "clinic:manage")) return null;
  const db = ctx.db;
  const [tenant, subscription, doctors, members, invitations] = await Promise.all([
    db.from("tenants").select("name, address").eq("id", ctx.tenantId).maybeSingle(),
    db.from("tenant_subscriptions").select("status").eq("tenant_id", ctx.tenantId).maybeSingle(),
    db
      .from("memberships")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantId)
      .eq("status", "active")
      .not("medical_council_reg_no", "is", null)
      .neq("medical_council_reg_no", ""),
    db.from("memberships").select("id", { count: "exact", head: true }).eq("tenant_id", ctx.tenantId).eq("status", "active"),
    // Only an invitation still open counts: not accepted (an accepted one is a member above), not revoked, not expired.
    db
      .from("invitations")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantId)
      .is("consumed_at", null)
      .is("revoked_at", null)
      .gt("expires_at", new Date().toISOString()),
  ]);
  const failed = [tenant, subscription, doctors, members, invitations].find((r) => r.error);
  if (failed) {
    // The list is a convenience: a failed read leaves it out (Today itself is unaffected).
    log.warn({ event: "onboarding.setup_checklist.failed", code: errorTag(failed.error), requestId: await getRequestId() });
    return null;
  }
  if (!tenant.data) return null;
  const row = tenant.data as { name: string | null; address: string | null };
  const status = (subscription.data as { status?: string } | null)?.status ?? null;
  return {
    clinicName: row.name,
    trialing: status === "trialing",
    items: [
      { key: "plan", done: true, href: null },
      { key: "address", done: Boolean(row.address?.trim()), href: SETUP_ITEM_HREFS.address },
      { key: "doctor", done: (doctors.count ?? 0) > 0, href: SETUP_ITEM_HREFS.doctor },
      { key: "team", done: (members.count ?? 0) > 1 || (invitations.count ?? 0) > 0, href: SETUP_ITEM_HREFS.team },
    ],
  };
}

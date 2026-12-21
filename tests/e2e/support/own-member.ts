/**
 * V2-11 11-03: a staff member of the run's clinic A made for one test (Team page specs and the `save.O.suspend` lane row), so a suspension, a role
 * change or a removal never touches the run's shared users. Removed afterwards ({@link retireOwnMember}); the run's teardown deletes the user.
 * Synthetic data only; the password is the run's and is never printed.
 */
import { getAdminClient } from "../../helpers/supabase-admin";
import { run, testTag } from "./m0-data";
import { runPassword, type RunUser } from "./run-data";

export type OwnMember = RunUser & { name: string; membershipId: string };

export async function seedOwnMember(role: "admin" | "doctor" | "nurse" | "receptionist", label: string): Promise<OwnMember> {
  const { tenantA } = run();
  const admin = getAdminClient();
  const tag = testTag();
  const email = `e2e-own-${role}-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${tag}@example.com`;
  const created = await admin.auth.admin.createUser({ email, password: runPassword(), email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`own member: user creation failed: ${created.error?.message}`);
  const name = `E2E Synthetic ${label} ${tag}`;
  const member = await admin
    .from("memberships")
    .insert({ user_id: created.data.user.id, tenant_id: tenantA.id, role, full_name: name })
    .select("id")
    .single();
  if (member.error || !member.data) throw new Error(`own member: membership failed: ${member.error?.message}`);
  return { id: created.data.user.id, email, name, membershipId: (member.data as { id: string }).id };
}

/** Marks the member removed (if not already): later specs see the clinic's usual staff. */
export async function retireOwnMember(member: OwnMember): Promise<void> {
  const { error } = await getAdminClient()
    .from("memberships")
    .update({ status: "removed", removed_at: new Date().toISOString() })
    .eq("id", member.membershipId)
    .neq("status", "removed");
  if (error) throw new Error(`own member: retiring failed: ${error.message}`);
}

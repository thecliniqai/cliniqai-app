/**
 * CLQ-43 (bug 5): `create_clinic_with_owner` (000216) saves the owner's own signup name (`user_metadata.full_name`, else an OAuth `name`) on the owner's
 * membership, which the shell's bootstrap profile reads; without one the name stays NULL (the shell shows the email). Synthetic users only.
 */
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { publicEnv } from "@/lib/env";
import { getAdminClient } from "../helpers/supabase-admin";

async function ownerCreatesClinic(metadata: Record<string, unknown> | undefined): Promise<{ userId: string; fullName: string | null }> {
  const admin = getAdminClient();
  const email = `clq43-owner-${randomBytes(5).toString("hex")}@example.com`;
  const password = `T-${randomBytes(18).toString("base64url")}!9a`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: metadata });
  expect(created.error).toBeNull();
  const userId = created.data.user!.id;
  const client = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const signedIn = await client.auth.signInWithPassword({ email, password });
  expect(signedIn.error).toBeNull();

  const { data: tenantId, error } = await client.rpc("create_clinic_with_owner", { p_name: "CLQ-43 Synthetic Clinic" });
  expect(error).toBeNull();

  // Read back as the owner (RLS: the caller's own membership), the row the bootstrap's profile reads.
  const { data: member, error: readErr } = await client
    .from("memberships")
    .select("role, full_name")
    .eq("tenant_id", tenantId as string)
    .eq("user_id", userId)
    .single();
  expect(readErr).toBeNull();
  expect(member?.role).toBe("owner");
  return { userId, fullName: (member?.full_name as string | null) ?? null };
}

describe("create_clinic_with_owner saves the owner's name (CLQ-43)", () => {
  it("stores the name typed at signup, trimmed", async () => {
    const { fullName } = await ownerCreatesClinic({ full_name: "  Synthetic Owner Asha  " });
    expect(fullName).toBe("Synthetic Owner Asha");
  });

  it("falls back to an OAuth provider's name", async () => {
    const { fullName } = await ownerCreatesClinic({ name: "Synthetic Oauth Owner" });
    expect(fullName).toBe("Synthetic Oauth Owner");
  });

  it("caps the name at 120 characters, as the signup form does", async () => {
    const { fullName } = await ownerCreatesClinic({ full_name: "A".repeat(200) });
    expect(fullName).toBe("A".repeat(120));
  });

  it("drops control and bidi characters a caller can put in their own metadata, keeping word breaks", async () => {
    const { fullName } = await ownerCreatesClinic({ full_name: "Synthetic\u202E Owner\nMehta\u200B\u0007\t" });
    expect(fullName).toBe("Synthetic Owner Mehta");
  });

  it("leaves the name empty without one (the shell then shows the email)", async () => {
    expect((await ownerCreatesClinic(undefined)).fullName).toBeNull();
    expect((await ownerCreatesClinic({ full_name: "   " })).fullName).toBeNull();
  });
});

/**
 * V2-14 security world (plan 14-02 step 2, 14-04; 14-NOTES F-2): two clinics, each with every clinic role (owner, admin, doctor, nurse,
 * receptionist) and one synthetic patient, built from the shared seed helpers (tests/helpers/tenants.ts: per-run random password, trialing
 * Standard subscription, synthetic emails on example.com). Used by the authenticated ZAP baseline (scripts/security/zap-auth.ts) and
 * available to the abuse specs. Local stack only (the helpers' clients point at the loopback stack the test env guard allows).
 *
 * Synthetic data only. Removal is the run teardown's (tests/setup/teardown.ts `teardownRun`: everything created since the run marker, after
 * its cross-tenant leak check): Vitest's global teardown for specs, and scripts/security/zap-auth.ts `cleanup` for the ZAP run.
 */
import { randomBytes } from "node:crypto";
import type { UserRole } from "@/lib/db/types";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../helpers/tenants";

export const SECURITY_ROLES = ["owner", "admin", "doctor", "nurse", "receptionist"] as const satisfies readonly UserRole[];
export type SecurityRole = (typeof SECURITY_ROLES)[number];

export interface SecurityClinic {
  tenantId: string;
  tenantName: string;
  patientId: string;
  users: Record<SecurityRole, SeededTenant>;
}

export interface SecurityWorld {
  tag: string;
  clinics: [SecurityClinic, SecurityClinic];
  /** The per-run password of every user (tests/helpers/tenants.ts); never print it. */
  password: string;
}

/** A synthetic +91 9000000xxx number (messaging stays offline in every local lane; see scripts/seed-local-dev.ts on the range). */
function syntheticPhone(): string {
  return `+91900000${String(randomBytes(2).readUInt16BE(0) % 10000).padStart(4, "0")}`;
}

async function seedClinic(label: string, tag: string): Promise<SecurityClinic> {
  const owner = await seedTenantWithOwner(`Synthetic Security ${label} ${tag}`);
  const users = { owner } as Record<SecurityRole, SeededTenant>;
  for (const role of SECURITY_ROLES) {
    if (role !== "owner") users[role] = await addMemberToTenant(owner.tenantId, role);
  }
  const { data, error } = await getAdminClient()
    .from("patients")
    .insert({ tenant_id: owner.tenantId, full_name: `Synthetic Patient ${label} ${tag}`, phone: syntheticPhone(), date_of_birth: "1980-01-01", sex: "female", created_by: owner.userId })
    .select("id")
    .single();
  if (error || !data) throw new Error(`security seed: patient failed (${error?.code})`);
  return { tenantId: owner.tenantId, tenantName: owner.tenantName, patientId: data.id, users };
}

export async function seedSecurityWorld(): Promise<SecurityWorld> {
  const tag = randomBytes(3).toString("hex");
  const a = await seedClinic("A", tag);
  const b = await seedClinic("B", tag);
  return { tag, clinics: [a, b], password: seededUserPassword() };
}

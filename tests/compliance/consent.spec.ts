import { describe, it, expect, beforeAll } from "vitest";
import { seedTenantWithOwner } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";

describe("Immutable Append-Only Consent Records (REQ-compliance-data-layer)", () => {
  let tenantA: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let tenantB: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let patientId: string;
  const admin = getAdminClient();

  beforeAll(async () => {
    tenantA = await seedTenantWithOwner("Narayana Clinic");
    tenantB = await seedTenantWithOwner("Max Healthcare");

    // Seed patient in Tenant A
    const { data: p } = await (getAdminClient().from("patients") as any)
      .insert({
        tenant_id: tenantA.tenantId,
        full_name: "Pooja Hegde",
        phone: "+919876543210",
        created_by: tenantA.userId,
      })
      .select("id")
      .single();

    patientId = p.id;
  });

  // V2-12A 12A-06a (L-6): `public.record_consent` is the only member writer (record + audit in one transaction); a direct INSERT is refused.
  const recordConsent = (status: "granted" | "withdrawn") =>
    tenantA.client.rpc("record_consent", {
      p_tenant_id: tenantA.tenantId,
      p_patient_id: patientId,
      p_purpose: "treatment",
      p_status: status,
      p_notice_version: null as unknown as string,
      p_evidence: "staff_attestation",
      p_client_request_id: crypto.randomUUID(),
    });

  it("appends a consent grant record and ensures it cannot be updated in-place", async () => {
    // 1. Grant consent through the command; a direct insert is refused.
    const { data: granted, error: gError } = await recordConsent("granted");
    expect(gError).toBeNull();
    const grantId = (granted as { consent_id: string }).consent_id;
    const { error: directError } = await (tenantA.client.from("consent_records") as any).insert({
      tenant_id: tenantA.tenantId,
      patient_id: patientId,
      consent_type: "treatment",
      status: "granted",
      recorded_by: tenantA.userId,
    });
    expect(directError?.code).toBe("42501");

    // 2. Attempt in-place UPDATE on the granted row
    const { data: updatedData, error: updateError } = await (tenantA.client.from("consent_records") as any)
      .update({ status: "withdrawn" })
      .eq("id", grantId)
      .select();

    // Blocked by RLS (no UPDATE policy on consent_records)
    const updateFailed = updateError !== null || (updatedData && updatedData.length === 0);
    expect(updateFailed).toBe(true);

    // 3. Verify the original row is unchanged and attributed to the session's user
    const { data: refetched } = await (tenantA.client.from("consent_records") as any)
      .select("*")
      .eq("id", grantId)
      .single();

    expect(refetched.status).toBe("granted");
    expect(refetched.recorded_by).toBe(tenantA.userId);
    expect(refetched.evidence).toBe("staff_attestation");
  });

  it("records withdrawal as an immutable append leaving original grant intact", async () => {
    const { data: withdrawn, error: wError } = await recordConsent("withdrawn");
    expect(wError).toBeNull();
    expect((withdrawn as { status: string }).status).toBe("withdrawn");

    // Assert there are now exactly two rows in the consent history
    const { data: history } = await (tenantA.client.from("consent_records") as any)
      .select("*")
      .eq("patient_id", patientId)
      .eq("consent_type", "treatment")
      .order("recorded_at", { ascending: false })
      .order("id", { ascending: false });

    expect(history.length).toBe(2);
    expect(history[0].status).toBe("withdrawn"); // Latest
    expect(history[1].status).toBe("granted");   // Previous intact
  });

  it("blocks Tenant B from recording or reading Tenant A consent records", async () => {
    // Cross-tenant read
    const { data: foreignConsents } = await (tenantB.client.from("consent_records") as any)
      .select("*")
      .eq("patient_id", patientId);

    expect(foreignConsents.length).toBe(0);

    // Cross-tenant write
    const { error: foreignWriteError } = await (tenantB.client.from("consent_records") as any)
      .insert({
        tenant_id: tenantA.tenantId,
        patient_id: patientId,
        consent_type: "treatment",
        status: "withdrawn",
        recorded_by: tenantB.userId,
      });

    expect(foreignWriteError).not.toBeNull();
  });
});

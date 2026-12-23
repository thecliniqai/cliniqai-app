/**
 * CLQ-43 (bug 1): the referral letter compiles end to end for a patient registered the V2 way. `patients.address` is structured JSON and the stored
 * `age` may be empty when the date of birth is set; the letter was handed the address object, React-PDF refused it (TypeError,
 * `referrals.pdf_compile.failed`) and the referral kept no letter ("Referral letter PDF not found."). Through `createReferral` against the local stack:
 * the letter is archived, the stored object is a PDF, and its text shows the doctors, the patient's address as one line and the age from the date of
 * birth. Synthetic data only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createReferral, getReferralSignedUrl } from "@/features/referrals/service";
import { seedTenantWithOwner } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { pdfText } from "../helpers/pdf-text";
import { ageInYears, todayInTz } from "@/lib/datetime";

describe("referral letter PDF (CLQ-43)", () => {
  let owner: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let patientId: string;
  const dob = "1975-11-20";

  beforeAll(async () => {
    owner = await seedTenantWithOwner("CLQ-43 Synthetic Referral Clinic");
    const admin = getAdminClient();
    // The referring doctor's name as the demo clinics store it (titled without a dot).
    await (admin.from("memberships") as any)
      .update({ full_name: "Dr Synthetic Sameer", qualifications: "MBBS, MD" })
      .eq("tenant_id", owner.tenantId)
      .eq("user_id", owner.userId)
      .throwOnError();
    const { data: patient } = await (admin.from("patients") as any)
      .insert({
        tenant_id: owner.tenantId,
        full_name: "Synthetic Gaurav Patient",
        phone: "+919000000009",
        age: null,
        date_of_birth: dob,
        sex: "male",
        address: { line1: "40, Synthetic Park", city: "Pune", state: "Maharashtra", pincode: "411004" },
        created_by: owner.userId,
      })
      .select("id")
      .single()
      .throwOnError();
    patientId = patient.id;
  });

  it("archives a letter whose text names both doctors, the reason, the address line and the age from the date of birth", async () => {
    const res = await createReferral(ctxFor(owner), {
      patient_id: patientId,
      referral_type: "out_of_network",
      referred_to_name: "Dr Synthetic Anita",
      referred_to_facility: "Synthetic ENT Centre, Pune",
      referred_to_specialty: "ENT (Otolaryngology)",
      reason_for_referral: "Recurrent sore throat, for ENT opinion",
      provisional_diagnosis: "Acute upper respiratory tract infection",
      urgency: "routine",
      active_medications_snapshot: [{ medicine_name: "Synthetic Paracetamol 500", dosage: "1 tab", timing: null, duration: "3 days" }],
      investigations_advised: ["Throat swab"],
      letterhead_mode: "blank_paper",
    });
    expect(res.success).toBe(true);
    const referral = res.referral!;
    expect(referral.pdf_storage_path).toBe(`tenants/${owner.tenantId}/referrals/${referral.id}/referral_letter.pdf`);
    expect(res.signedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/storage\/v1\/object\/sign\//);

    // The row keeps the path, so "Letter" in the register signs it again.
    const { data: row } = await (getAdminClient().from("referrals") as any).select("pdf_storage_path").eq("id", referral.id).single().throwOnError();
    expect(row.pdf_storage_path).toBe(referral.pdf_storage_path);
    const again = await getReferralSignedUrl(ctxFor(owner), referral.id);
    expect(again.success).toBe(true);

    const { data: blob, error } = await getAdminClient().storage.from("clinic-records").download(referral.pdf_storage_path!);
    expect(error).toBeNull();
    const bytes = Buffer.from(await blob!.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    // One space for any run of whitespace: React-PDF draws a label and its value as separate runs.
    const text = pdfText(bytes).replace(/\s+/g, " ");
    const age = ageInYears(dob, todayInTz("Asia/Kolkata"));
    expect(text).toContain("CLINICAL REFERRAL LETTER");
    expect(text).toContain("From: Dr Synthetic Sameer");
    expect(text).not.toContain("Dr. Dr");
    expect(text).toContain("Dr Synthetic Anita");
    expect(text).toContain("Recurrent sore throat, for ENT opinion");
    expect(text).toContain(`Patient: Synthetic Gaurav Patient (${age} y MALE)`);
    expect(text).toContain("Address: 40, Synthetic Park, Pune, Maharashtra, 411004");
    expect(text).toContain("Synthetic Paracetamol 500");
    expect(text).toContain("Throat swab");
    expect(text).not.toContain("[object Object]");
  });
});

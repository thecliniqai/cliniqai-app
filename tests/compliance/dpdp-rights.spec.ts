import { describe, it, expect, beforeAll } from "vitest";
import { NextRequest } from "next/server";
import { exportPatientDpdpArchive } from "@/features/dpdp/export";
import { generateDpdpMedicalSummaryPdf } from "@/features/dpdp/pdf/generator";
import { erasePatientRecord } from "@/features/dpdp/erasure";
import { getPatient, searchPatients, getPatients } from "@/features/patients/service";
import { toggleGlobalConsent } from "@/features/patients/consent-service";
import { updateStatutorySettings } from "@/features/settings/service";
import { renderPrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { buildPrescriptionPdfPayload } from "@/features/prescriptions/pdf/payload";
import { GET as exportRoute } from "@/app/api/v1/patients/[id]/export/route";
import { DELETE as deletePatientRoute } from "@/app/api/v1/patients/[id]/route";
import { seedTenantWithOwner, addMemberToTenant } from "../helpers/tenants";
import { createApiKeySecret } from "@/lib/api/auth";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { enableApiV1ForFile } from "../helpers/api-v1";
import { jsonObject } from "../helpers/db";
import { seedClinicalNotes } from "../helpers/clinical-notes";

enableApiV1ForFile();

describe("DPDP Act 2023 Compliance & Patient Privacy Rights (D-13, D-14, D-15, D-16)", () => {
  let tenantA: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let tenantB: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let doctorA: Awaited<ReturnType<typeof addMemberToTenant>>;
  let keyA: { rawToken: string; id: string };
  let keyB: { rawToken: string; id: string };

  let patientId: string;
  let visitId: string;
  let prescriptionId: string;
  let invoiceId: string;

  beforeAll(async () => {
    const admin = getAdminClient();

    // 1. Seed two tenants
    tenantA = await seedTenantWithOwner("DPDP Rights Clinic Alpha");
    tenantB = await seedTenantWithOwner("DPDP Rights Clinic Beta");

    // Add statutory columns to tenantA
    await admin
      .from("tenants")
      .update({
        clinical_establishment_reg_no: "CEA-MH-2024-9988",
        state_medical_council_reg_no: "MMC/2021/00492",
        gstin: "27AAPCU5050M1ZV",
        drug_license_no: "MH-DL-20B-184920",
      })
      .eq("id", tenantA.tenantId);

    // 2. Add doctor
    doctorA = await addMemberToTenant(tenantA.tenantId, "doctor");

    // 3. Create API keys
    const secretA = createApiKeySecret();
    const { data: recA } = await admin
      .from("api_keys")
      .insert({
        tenant_id: tenantA.tenantId,
        name: "DPDP Test Key Alpha",
        key_prefix: secretA.keyPrefix,
        key_hash: secretA.keyHash,
        created_by: tenantA.userId,
        scopes: ["exports:create"], // the /api/v1 export requires the scope (05-06; tests/api/export-scope.spec.ts)
      })
      .select("id")
      .single();
    keyA = { rawToken: secretA.rawToken, id: recA!.id };

    const secretB = createApiKeySecret();
    const { data: recB } = await admin
      .from("api_keys")
      .insert({
        tenant_id: tenantB.tenantId,
        name: "DPDP Test Key Beta",
        key_prefix: secretB.keyPrefix,
        key_hash: secretB.keyHash,
        created_by: tenantB.userId,
        scopes: ["exports:create"], // the /api/v1 export requires the scope (05-06; tests/api/export-scope.spec.ts)
      })
      .select("id")
      .single();
    keyB = { rawToken: secretB.rawToken, id: recB!.id };

    // 4. Seed full patient history in Tenant A
    const { data: patient } = await admin
      .from("patients")
      .insert({
        tenant_id: tenantA.tenantId,
        full_name: "Aarav Sharma",
        phone: "+919876543210",
        date_of_birth: "1990-05-15",
        age: 36,
        sex: "male",
        address: { line1: "42 Shivaji Park", city: "Mumbai", state: "Maharashtra", pincode: "400028" },
        allergies: ["Penicillin", "Sulfa drugs"],
        chronic_conditions: ["Hypertension", "Type 2 Diabetes"],
        emergency_contact: { name: "Priya Sharma", relation: "Spouse", phone: "+919876543211" },
        abha_id: "91-1234-5678-9012",
        created_by: tenantA.userId,
      })
      .select("id")
      .single();
    patientId = patient!.id;

    // 5. Seed clinical encounter
    const { data: visit } = await admin
      .from("visits")
      .insert({
        tenant_id: tenantA.tenantId,
        patient_id: patientId,
        doctor_id: doctorA.userId,
        origin_type: "scheduled",
        // Completed below, after the report is attached (000116, 09B-06a S-2: no document on a completed visit).
        status: "in_consultation",
        scheduled_at: new Date().toISOString(),
        reason_for_visit: "Quarterly diabetes follow-up",
        created_by: tenantA.userId,
      })
      .select("id")
      .single();
    visitId = visit!.id;
    // The clinical content lives in the visit's clinical_notes row (V2-05 05-02a).
    await seedClinicalNotes(visitId, {
      chief_complaints: [{ symptom: "Mild dizziness", duration_val: 3, duration_unit: "days" }],
      vitals: { systolic: 128, diastolic: 82, pulse: 74, temperature: 98.4, spo2: 99, weight: 72 },
      clinical_notes: "Blood glucose moderately controlled. Maintain current dosage.",
    });

    // 6. Seed prescription with items
    const { data: rx } = await admin
      .from("prescriptions")
      .insert({
        tenant_id: tenantA.tenantId,
        visit_id: visitId,
        patient_id: patientId,
        doctor_id: doctorA.userId,
        version: 1,
        status: "active",
        letterhead_mode: "blank_paper",
        signed_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    prescriptionId = rx!.id;

    await admin.from("prescription_items").insert([
      {
        tenant_id: tenantA.tenantId,
        prescription_id: prescriptionId,
        medicine_name: "Metformin",
        generic_name: "Metformin Hydrochloride",
        dose_form: "Tablet",
        dosage: "500 mg",
        timing: "Twice daily after meals",
        duration: "30 days",
        special_instructions: "Take with water",
      },
      {
        tenant_id: tenantA.tenantId,
        prescription_id: prescriptionId,
        medicine_name: "Telmisartan",
        generic_name: "Telmisartan",
        dose_form: "Tablet",
        dosage: "40 mg",
        timing: "Once daily morning",
        duration: "30 days",
      },
    ]);

    // 7. Seed patient document (while the visit is open), then complete the visit
    const { error: docErr } = await admin.from("patient_documents").insert({
      tenant_id: tenantA.tenantId,
      patient_id: patientId,
      visit_id: visitId,
      title: "HbA1c & Fasting Glucose Report",
      document_type: "lab_report",
      original_filename: "hba1c_oct2026.pdf",
      // tenants/<tenant>/patients/<patient>/... (patient_documents_storage_path_shape, 000022)
      storage_path: `tenants/${tenantA.tenantId}/patients/${patientId}/labs/hba1c_oct2026.pdf`,
      file_size_bytes: 142850,
      mime_type: "application/pdf",
      report_date: "2026-10-15",
      is_abnormal: false,
      uploaded_by: tenantA.userId,
    });
    expect(docErr).toBeNull();
    const { error: doneErr } = await admin.from("visits").update({ status: "completed" }).eq("id", visitId);
    expect(doneErr).toBeNull();

    // 8. Seed billing records: Invoice and Payment
    const { data: inv } = await admin
      .from("invoices")
      .insert({
        tenant_id: tenantA.tenantId,
        patient_id: patientId,
        visit_id: visitId,
        invoice_number: "INV-2026-0001",
        subtotal: 800,
        discount: 0,
        tax: 0,
        total_amount: 800,
        status: "paid",
      })
      .select("id")
      .single();
    invoiceId = inv!.id;

    await admin.from("invoice_items").insert({
      tenant_id: tenantA.tenantId,
      invoice_id: invoiceId,
      item_type: "consultation",
      description: "Specialist Follow-up Consultation",
      unit_price: 800,
      quantity: 1,
      total_price: 800,
    });

    await admin.from("payments").insert({
      tenant_id: tenantA.tenantId,
      invoice_id: invoiceId,
      amount: 800,
      payment_method: "upi",
      reference_number: "UPI/2026/8912409",
      recorded_by: tenantA.userId,
      recorded_at: new Date().toISOString(),
    });

    // 9. Seed consent records
    await admin.from("consent_records").insert([
      {
        tenant_id: tenantA.tenantId,
        patient_id: patientId,
        consent_type: "treatment",
        status: "granted",
        recorded_by: tenantA.userId,
        recorded_at: new Date().toISOString(),
        note: "Initial informed consent for clinical care",
      },
      {
        tenant_id: tenantA.tenantId,
        patient_id: patientId,
        consent_type: "data_sharing",
        status: "granted",
        recorded_by: tenantA.userId,
        recorded_at: new Date().toISOString(),
        note: "Consent for lab diagnostics and reporting",
      },
    ]);
  });

  describe("Task 1: DPDP Right to Access Dual-Format Data Export", () => {
    it("exportPatientDpdpArchive compiles demographics, visits, prescriptions, documents, billing, and consent", async () => {
      const bundle = await exportPatientDpdpArchive(ctxFor(tenantA), patientId);

      expect(bundle).toBeDefined();
      expect(bundle.export_metadata.standard).toBe("DPDP_ACT_2023_RIGHT_TO_ACCESS");
      expect(bundle.export_metadata.tenant_id).toBe(tenantA.tenantId);
      expect(bundle.export_metadata.patient_id).toBe(patientId);
      expect(bundle.export_metadata.statutory_registrations?.clinical_establishment_reg_no).toBe("CEA-MH-2024-9988");
      expect(bundle.export_metadata.statutory_registrations?.gstin).toBe("27AAPCU5050M1ZV");

      expect(bundle.patient.full_name).toBe("Aarav Sharma");
      expect(bundle.patient.phone).toBe("+919876543210");

      expect(bundle.encounters.length).toBeGreaterThanOrEqual(1);
      expect(bundle.encounters[0].reason_for_visit).toBe("Quarterly diabetes follow-up");
      // The encounter's clinical content is exported from clinical_notes under the same field names (05-02a).
      expect(bundle.encounters[0].clinical_notes).toBe("Blood glucose moderately controlled. Maintain current dosage.");
      expect(bundle.encounters[0].vitals).toMatchObject({ systolic: 128, pulse: 74 });
      expect(bundle.encounters[0]).not.toHaveProperty("notes");

      expect(bundle.prescriptions.length).toBeGreaterThanOrEqual(1);
      const items = (bundle.prescriptions[0] as any).prescription_items;
      expect(items.length).toBe(2);
      expect(items.some((i: any) => i.medicine_name === "Metformin")).toBe(true);

      expect(bundle.documents.length).toBeGreaterThanOrEqual(1);
      expect(bundle.documents[0].title).toBe("HbA1c & Fasting Glucose Report");

      // Verify billing inclusion per OpenCode review
      expect(bundle.billing.invoices.length).toBeGreaterThanOrEqual(1);
      expect(bundle.billing.invoices[0].invoice_number).toBe("INV-2026-0001");
      expect(bundle.billing.payments.length).toBeGreaterThanOrEqual(1);
      expect(bundle.billing.payments[0].payment_method).toBe("upi");

      // Verify consent inclusion
      expect(bundle.consent_records.length).toBeGreaterThanOrEqual(2);
    });

    it("generateDpdpMedicalSummaryPdf compiles a valid PDF binary buffer", async () => {
      const bundle = await exportPatientDpdpArchive(ctxFor(tenantA), patientId, { skipAudit: true });
      const pdfBuffer = await generateDpdpMedicalSummaryPdf(bundle);

      expect(pdfBuffer).toBeDefined();
      expect(Buffer.isBuffer(pdfBuffer)).toBe(true);
      expect(pdfBuffer.length).toBeGreaterThan(1000);
      // PDF binary starts with %PDF-
      const header = pdfBuffer.subarray(0, 5).toString("utf-8");
      expect(header).toBe("%PDF-");
    });

    it("export and erasure take the tenant from the context: tenant B cannot reach tenant A's patient", async () => {
      await expect(exportPatientDpdpArchive(ctxFor(tenantB), patientId, { skipAudit: true })).rejects.toThrow(
        /not found or unauthorized/i
      );
      await expect(erasePatientRecord(ctxFor(tenantB), patientId, "Cross-tenant attempt")).rejects.toThrow(
        /not found or unauthorized/i
      );

      const { data: p } = await getAdminClient().from("patients").select("is_deleted").eq("id", patientId).single();
      expect(p?.is_deleted).toBe(false);
    });

    it("GET /api/v1/patients/[id]/export with format=json returns application/json archive", async () => {
      const req = new NextRequest(`http://localhost:3000/api/v1/patients/${patientId}/export?format=json`, {
        headers: {
          authorization: `Bearer ${keyA.rawToken}`,
        },
      });

      const res = await exportRoute(req, { params: Promise.resolve({ id: patientId }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-disposition")).toContain(`patient-dpdp-export-${patientId}.json`);

      const json = await res.json();
      expect(json.export_metadata.standard).toBe("DPDP_ACT_2023_RIGHT_TO_ACCESS");
      expect(json.patient.full_name).toBe("Aarav Sharma");
      expect(json.billing.invoices.length).toBeGreaterThanOrEqual(1);
    });

    it("GET /api/v1/patients/[id]/export with format=pdf returns application/pdf binary", async () => {
      const req = new NextRequest(`http://localhost:3000/api/v1/patients/${patientId}/export?format=pdf`, {
        headers: {
          authorization: `Bearer ${keyA.rawToken}`,
        },
      });

      const res = await exportRoute(req, { params: Promise.resolve({ id: patientId }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/pdf");
      expect(res.headers.get("content-disposition")).toContain(`medical-summary-${patientId}.pdf`);

      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      expect(buffer.length).toBeGreaterThan(1000);
      expect(buffer.subarray(0, 5).toString("utf-8")).toBe("%PDF-");
    });

    it("GET /api/v1/patients/[id]/export enforces tenant isolation (404 for cross-tenant)", async () => {
      const req = new NextRequest(`http://localhost:3000/api/v1/patients/${patientId}/export?format=json`, {
        headers: {
          authorization: `Bearer ${keyB.rawToken}`,
        },
      });

      const res = await exportRoute(req, { params: Promise.resolve({ id: patientId }) });
      expect(res.status).toBe(404);
      const json = await res.json();
      expect(json.error.code).toBe("NOT_FOUND");
    });

    it("GET /api/v1/patients/[id]/export returns 401 when unauthorized", async () => {
      const req = new NextRequest(`http://localhost:3000/api/v1/patients/${patientId}/export?format=json`);
      const res = await exportRoute(req, { params: Promise.resolve({ id: patientId }) });
      expect(res.status).toBe(401);
    });
  });

  describe("Task 2: DPDP Soft-Delete Erasure Workflow & Search Suppression", () => {
    let secondPatientId: string;

    beforeAll(async () => {
      const admin = getAdminClient();
      // Seed a second patient in tenant A specifically to test erasure via DELETE route
      const { data: p2 } = await admin
        .from("patients")
        .insert({
          tenant_id: tenantA.tenantId,
          full_name: "Rohan Varma",
          phone: "+919123456789",
          age: 42,
          sex: "male",
          created_by: tenantA.userId,
        })
        .select("id")
        .single();
      secondPatientId = p2!.id;
    });

    it("erasePatientRecord marks is_deleted = true, status = 'erased', and populates erased_at", async () => {
      const reason = "Patient submitted DPDP formal erasure notice";
      const result = await erasePatientRecord(ctxFor(tenantA), patientId, reason);

      expect(result.success).toBe(true);
      expect(result.retentionPolicy).toBe("NMC_REGULATION_1.3.1_3_YEAR_MANDATE");
      expect(result.erasedAt).toBeDefined();

      const admin = getAdminClient();
      const { data: p, error } = await admin
        .from("patients")
        .select("*")
        .eq("id", patientId)
        .single();
      if (error || !p) throw new Error(`read erased patient: ${error?.message}`);

      expect(p.is_deleted).toBe(true);
      expect(p.status).toBe("erased");
      expect(p.erased_at).toBeDefined();
      expect(p.erasure_reason).toBe(reason);
    });

    it("underlying clinical records (visits, prescriptions, invoices) are preserved (NO HARD DELETE)", async () => {
      const admin = getAdminClient();

      const { data: visits } = await admin
        .from("visits")
        .select("id")
        .eq("patient_id", patientId);
      expect(visits!.length).toBeGreaterThanOrEqual(1);

      const { data: prescriptions } = await admin
        .from("prescriptions")
        .select("id")
        .eq("patient_id", patientId);
      expect(prescriptions!.length).toBeGreaterThanOrEqual(1);

      const { data: invoices } = await admin
        .from("invoices")
        .select("id")
        .eq("patient_id", patientId);
      expect(invoices!.length).toBeGreaterThanOrEqual(1);
    });

    it("searchPatients, getPatient, and getPatients suppress erased patients from active queries", async () => {
      const ctx = ctxFor(tenantA);

      // 1. searchPatients by name: should NOT return erased Aarav Sharma
      const searchResults = await searchPatients(ctx, "Aarav");
      expect(searchResults.ok).toBe(true);
      expect(searchResults.ok && searchResults.patients.some((p) => p.id === patientId)).toBe(false);

      // 2. getPatient: returns null for erased patient
      const patient = await getPatient(ctx, patientId, false);
      expect(patient).toBeNull();

      // 3. getPatient with includeErased=true returns the record for compliance audit
      const complianceRecord = await getPatient(ctx, patientId, true);
      expect(complianceRecord).not.toBeNull();
      expect(complianceRecord?.id).toBe(patientId);
      expect(complianceRecord?.is_deleted).toBe(true);

      // 4. getPatients list helper excludes erased patients
      const list = await getPatients(ctx);
      expect(list.some((p) => p.id === patientId)).toBe(false);
    });

    it("audit log records compliance entry with retention policy NMC_REGULATION_1.3.1_3_YEAR_MANDATE", async () => {
      const admin = getAdminClient();
      const { data: logs } = await admin
        .from("audit_logs")
        .select("*")
        .eq("entity_id", patientId)
        .eq("action", "dpdp.patient_erasure")
        .order("occurred_at", { ascending: false });

      expect(logs).toBeDefined();
      expect(logs!.length).toBeGreaterThanOrEqual(1);
      const log = logs![0];
      expect(jsonObject(log.metadata).retention_policy).toBe("NMC_REGULATION_1.3.1_3_YEAR_MANDATE");
      expect(jsonObject(log.metadata).status).toBe("erased");
    });

    it("DELETE /api/v1/patients/[id] delegates to erasePatientRecord and returns success envelope", async () => {
      const req = new NextRequest(`http://localhost:3000/api/v1/patients/${secondPatientId}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${keyA.rawToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "Patient DPDP erasure request via external portal" }),
      });

      const res = await deletePatientRoute(req, { params: Promise.resolve({ id: secondPatientId }) });
      expect(res.status).toBe(200);

      const json = await res.json();
      expect(json.data.success).toBe(true);
      expect(json.data.message).toContain("NMC statutory retention policy");
      expect(json.data.retention_policy).toBe("NMC_REGULATION_1.3.1_3_YEAR_MANDATE");

      // Verify patient is erased in database
      const admin = getAdminClient();
      const { data: p } = await admin
        .from("patients")
        .select("is_deleted, status, erasure_reason")
        .eq("id", secondPatientId)
        .single();
      expect(p).toMatchObject({
        is_deleted: true,
        status: "erased",
        erasure_reason: "Patient DPDP erasure request via external portal",
      });
    });
  });

  describe("Task 3: Single Global Consent Toggle & Statutory Registrations Persistence", () => {
    let consentPatientId: string;

    beforeAll(async () => {
      const admin = getAdminClient();
      const { data: cp } = await admin
        .from("patients")
        .insert({
          tenant_id: tenantA.tenantId,
          full_name: "Meera Nair",
          phone: "+919445566778",
          age: 29,
          sex: "female",
          created_by: tenantA.userId,
        })
        .select("id")
        .single();
      consentPatientId = cp!.id;
    });

    // V2-12A 12A-03 (000161): the switch writes v2 purposes through record_consent (legacy global/data_sharing rows stay readable as
    // treatment/referral_history_sharing); a withdrawal also stops outbound messages; free text is no longer stored.
    it("toggleGlobalConsent records the v2 purposes through record_consent (withdrawal also stops messages)", async () => {
      const ctx = ctxFor(tenantA);

      // 1. Withdraw consent globally
      const withdrawRes = await toggleGlobalConsent(
        ctx,
        consentPatientId,
        "withdrawn",
        "Patient withdrew all processing consent"
      );
      expect(withdrawRes.success).toBe(true);

      const admin = getAdminClient();
      const { data: withdrawnRecords } = await admin
        .from("consent_records")
        .select("*")
        .eq("patient_id", consentPatientId)
        .order("recorded_at", { ascending: false })
        .limit(4);

      expect(withdrawnRecords).toBeDefined();
      expect(withdrawnRecords!.length).toBe(4);
      expect(withdrawnRecords!.every((r) => r.status === "withdrawn" && r.evidence === "staff_attestation")).toBe(true);
      expect(withdrawnRecords!.map((r) => r.consent_type).sort()).toEqual(
        ["appointment_communications", "document_sharing_via_link", "referral_history_sharing", "treatment"]
      );

      // Verify audit log: written by record_consent in the same transaction, fixed metadata only.
      const { data: withdrawLogs } = await admin
        .from("audit_logs")
        .select("*")
        .eq("entity_id", withdrawnRecords![0].id)
        .eq("action", "patient.consent.withdrawn");
      expect(withdrawLogs!.length).toBe(1);
      expect(withdrawnRecords![0].note).toBeNull();
      expect(jsonObject(withdrawLogs![0].metadata)).toMatchObject({ status: "withdrawn", reason: "staff_attestation" });
      expect(JSON.stringify(withdrawLogs![0].metadata)).not.toContain("Patient withdrew");
      expect(withdrawLogs![0].actor_id).toBe(tenantA.userId);

      // 2. Grant consent globally
      const grantRes = await toggleGlobalConsent(
        ctx,
        consentPatientId,
        "granted",
        "Patient re-consented to clinical treatment & records"
      );
      expect(grantRes.success).toBe(true);

      const { data: grantedRecords } = await admin
        .from("consent_records")
        .select("*")
        .eq("patient_id", consentPatientId)
        .order("recorded_at", { ascending: false })
        .limit(2);

      expect(grantedRecords!.every((r) => r.status === "granted")).toBe(true);
      // The reminder opt-in is never granted by the switch (D-5: the patient's own agreement, the reminder box).
      expect(grantedRecords!.map((r) => r.consent_type).sort()).toEqual(["referral_history_sharing", "treatment"]);
    });

    it("updateStatutorySettings persists registration numbers and audits changes", async () => {
      const result = await updateStatutorySettings(ctxFor(tenantB), {
        clinical_establishment_reg_no: "CEA-KA-2023-1122",
        state_medical_council_reg_no: "KMC/REG/44910",
        gstin: "29AAAAA0000A1Z5",
        drug_license_no: "KA-DL-20B-9988",
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.tenant.clinical_establishment_reg_no).toBe("CEA-KA-2023-1122");
        expect(result.tenant.state_medical_council_reg_no).toBe("KMC/REG/44910");
        expect(result.tenant.gstin).toBe("29AAAAA0000A1Z5");
        expect(result.tenant.drug_license_no).toBe("KA-DL-20B-9988");
      }

      // Verify audit log
      const admin = getAdminClient();
      const { data: logs } = await admin
        .from("audit_logs")
        .select("*")
        .eq("entity_id", tenantB.tenantId)
        .eq("action", "clinic.settings.update")
        .order("occurred_at", { ascending: false });

      expect(logs).toBeDefined();
      expect(logs!.length).toBeGreaterThanOrEqual(1);
    });

    it("updateStatutorySettings validates GSTIN format and rejects invalid GSTIN", async () => {
      const result = await updateStatutorySettings(ctxFor(tenantB), {
        gstin: "INVALID_GSTIN_123",
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("15-character Indian GSTIN");
      }
    });

    it("the shared Rx PDF payload carries the clinic's statutory registration fields from public.tenants, and renders to a PDF (V2-09a: the builder enriches, the render is pure)", async () => {
      const { data: tenantRow, error } = await getAdminClient()
        .from("tenants")
        .select("clinical_establishment_reg_no, state_medical_council_reg_no, gstin, drug_license_no")
        .eq("id", tenantA.tenantId)
        .single();
      expect(error).toBeNull();
      expect(tenantRow?.gstin).toBeTruthy();

      const payload = await buildPrescriptionPdfPayload(ctxFor(tenantA), visitId);
      expect(payload?.prescription_id).toBe(prescriptionId);
      expect(payload?.clinic.clinical_establishment_reg_no).toBe(tenantRow?.clinical_establishment_reg_no);
      expect(payload?.clinic.state_medical_council_reg_no).toBe(tenantRow?.state_medical_council_reg_no);
      expect(payload?.clinic.gstin).toBe(tenantRow?.gstin);
      expect(payload?.clinic.drug_license_no).toBe(tenantRow?.drug_license_no);

      const bytes = await renderPrescriptionPdf(payload!);
      expect(Buffer.isBuffer(bytes)).toBe(true);
      expect(bytes.subarray(0, 5).toString("utf-8")).toBe("%PDF-");
    });
  });
});

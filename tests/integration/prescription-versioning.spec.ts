import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { seedTenantWithOwner } from "../helpers/tenants";
import { createVisit } from "../helpers/seed-visit";
import { startConsultation } from "@/features/queue/service";
import {
  completeAndSignConsultation,
  reopenVisitForAmendment,
  finalizeVisitAmendment,
} from "@/features/consultation/service";
import { saveLegacyDraft as saveConsultationDraft } from "../helpers/consult-draft";
import { addConsultationDiagnosis } from "@/features/terminology/service";
import { isArchivable, resolvePrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { loadPrescriptionPdfSource } from "@/features/prescriptions/pdf/payload";
import { changeRxAs } from "../helpers/rx-lines";
import { renderPrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { PrescriptionPdfPayload } from "@/features/prescriptions/pdf/prescription-document";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { pdfText } from "../helpers/pdf-text";

describe("Prescription Archival, Server-Side React-PDF, & Post-Sign-Off Amendment Lifecycle (REQ-e-prescriptions, REQ-diagnosis-visit-management, REQ-multi-tenancy)", () => {
  let tenantA: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let tenantB: Awaited<ReturnType<typeof seedTenantWithOwner>>;
  let sessionA: { userId: string; tenantId: string };
  let sessionB: { userId: string; tenantId: string };

  let patientAId: string;
  let visitAId: string;
  let prescriptionAId: string;
  let med1ItemId: string;

  beforeAll(async () => {
    // 1. Seed test tenants
    tenantA = await seedTenantWithOwner("Apex Medical Center");
    tenantB = await seedTenantWithOwner("Beacon Diagnostics & Clinic");

    sessionA = { userId: tenantA.userId, tenantId: tenantA.tenantId };
    sessionB = { userId: tenantB.userId, tenantId: tenantB.tenantId };

    // 2. Create test patient for Tenant A
    const { data: patient, error: pErr } = await getAdminClient()
      .from("patients")
      .insert({
        tenant_id: tenantA.tenantId,
        full_name: "Sunita Rao",
        phone: "+919876543222",
        age: 38,
        sex: "female",
        allergies: ["Aspirin"],
        created_by: tenantA.userId,
      })
      .select("id")
      .single();

    if (pErr || !patient) {
      throw new Error(`Failed to seed patient Sunita Rao: ${pErr?.message}`);
    }
    patientAId = patient.id;
  });

  it("1. Create visit encounter, add clinical notes, diagnoses, and prescription items", async () => {
    // 1. Create walk-in visit
    const visitRes = await createVisit(ctxFor(tenantA), {
      patient_id: patientAId,
      doctor_id: tenantA.userId,
      origin_type: "walk_in",
      estimated_duration_minutes: 15,
      reason_for_visit: "High grade fever with body ache",
      is_overbooked: false,
    });
    expect(visitRes.success).toBe(true);
    if (!visitRes.success) return;
    visitAId = visitRes.visitId;

    // 2. Transition status to in_consultation
    const queueRes = await startConsultation(ctxFor(tenantA), visitAId, randomUUID());
    expect(queueRes.ok).toBe(true);

    // 3. Save consultation SOAP clinical documentation
    const draftRes = await saveConsultationDraft(
      ctxFor(tenantA),
      {
        visit_id: visitAId,
        specialty: "general_physician",
        vitals: {
          systolic: 120,
          diastolic: 80,
          pulse: 76,
          temperature: 100.4,
          spo2: 98,
          weight: 62,
          height: 165,
        },
        chief_complaints: [
          { symptom: "High grade fever", duration_val: 2, duration_unit: "days" },
        ],
        clinical_notes: "Patient presents with chills and rigors. Chest clear, throat mildly congested.",
        advice: ["Strict bed rest", "Maintain oral fluid intake > 2.5L/day"],
        investigations_advised: ["Complete Blood Count (CBC)"],
      }
    );
    expect(draftRes.success).toBe(true);

    // 4. Add diagnosis
    const diagRes = await addConsultationDiagnosis(
      ctxFor(tenantA),
      {
        visit_id: visitAId,
        patient_id: patientAId,
        diagnosis_name: "Acute Upper Respiratory Tract Infection",
        icd11_code: "CA40",
        is_chronic: false,
        is_custom: false,
      },
    );
    expect(diagRes.success).toBe(true);

    // 5. Prescribe 2 medications (Paracetamol 650mg & Cetirizine 10mg)
    const med1Res = await changeRxAs(ctxFor(tenantA), visitAId, { add: [{
        medicine_name: "Paracetamol 650mg",
        generic_name: "Paracetamol",
        dose_form: "Tablet",
        dosage: "1-0-1",
        timing: "After food",
        duration: "3 days",
        special_instructions: "Take SOS if temp > 100°F",
      }] });
    expect(med1Res.success).toBe(true);
    if (!med1Res.success) return;
    prescriptionAId = med1Res.prescriptionId;
    med1ItemId = med1Res.addedItemIds[0];

    const med2Res = await changeRxAs(ctxFor(tenantA), visitAId, { add: [{
        medicine_name: "Cetirizine 10mg",
        generic_name: "Cetirizine Hydrochloride",
        dose_form: "Tablet",
        dosage: "0-0-1",
        timing: "After food",
        duration: "5 days",
        special_instructions: "Take at bedtime",
      }] });
    expect(med2Res.success).toBe(true);
  });

  it("2. Call completeAndSignConsultation: transitions visit to 'completed' and seals prescription v1", async () => {
    const signRes = await completeAndSignConsultation(ctxFor(tenantA), visitAId, randomUUID());
    expect(signRes.success).toBe(true);

    // Verify visit status is completed and signed_at is recorded
    const { data: visitRow } = await tenantA.client
      .from("visits")
      .select("status, signed_at, signed_by")
      .eq("id", visitAId)
      .single();

    expect(visitRow?.status).toBe("completed");
    expect(visitRow?.signed_at).not.toBeNull();
    expect(visitRow?.signed_by).toBe(tenantA.userId);

    // Verify prescription status is active, version is 1, and signed_at is stamped
    const { data: rxRow } = await tenantA.client
      .from("prescriptions")
      .select("version, status, signed_at")
      .eq("id", prescriptionAId)
      .single();

    expect(rxRow?.version).toBe(1);
    expect(rxRow?.status).toBe("active");
    expect(rxRow?.signed_at).not.toBeNull();
  });

  it("3. Server-side PDF Compilation produces valid binary buffer with %PDF- header", async () => {
    const payload: PrescriptionPdfPayload = {
      tenant_id: tenantA.tenantId,
      visit_id: visitAId,
      prescription_id: prescriptionAId,
      version: 1,
      letterhead_mode: "blank_paper",
      clinic: {
        name: "Apex Medical Center",
        address: "123 Medical Road, Bengaluru",
        phone: "+91 80 2345 6789",
      },
      doctor: {
        name: "Dr. Apex Doctor",
        qualifications: "MBBS, MD",
        medical_council_reg_no: "KMC/12345",
      },
      patient: {
        full_name: "Sunita Rao",
        age: 38,
        sex: "female",
        phone: "+919876543222",
      },
      visit: {
        visit_date: "2026-10-15",
        vitals: { systolic: 120, diastolic: 80, pulse: 76, temperature: 100.4, weight: 62 },
        chief_complaints: [{ symptom: "High grade fever", duration_val: 2, duration_unit: "days" }],
        clinical_notes: "Patient presents with chills and rigors.",
      },
      diagnoses: [{ diagnosis_name: "Acute Upper Respiratory Tract Infection", icd11_code: "CA40" }],
      medications: [
        {
          medicine_name: "Paracetamol 650mg",
          dosage: "1-0-1",
          timing: "After food",
          duration: "3 days",
        },
      ],
      investigations_advised: ["Complete Blood Count (CBC)"],
      advice: ["Strict bed rest"],
    };

    const buffer = await renderPrescriptionPdf(payload);

    expect(buffer.length).toBeGreaterThan(1000);
    // Verifies PDF magic bytes %PDF-
    expect(buffer.subarray(0, 5).toString()).toBe("%PDF-");

    // The sign-off in test 2 archived version 1 once, at its canonical key, with the SHA-256 of the stored bytes (V2-09a R-12; the archive's own
    // behaviour is tested in tests/prescriptions/rx-pdf-archive.spec.ts).
    const { data: rxRow } = await tenantA.client
      .from("prescriptions")
      .select("pdf_storage_path, pdf_sha256")
      .eq("id", prescriptionAId)
      .single();
    expect(rxRow?.pdf_storage_path).toBe(`${tenantA.tenantId}/${visitAId}/rx_v1.pdf`);
    expect(rxRow?.pdf_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("4. the archived Rx at its own letterhead is read from the archive; a print variant (another letterhead or paper) is an on-demand render that is never stored (06-09b N-1, V2-09a R-12, V2-09c R-11)", async () => {
    // 1. Blank paper mode: the signed version's archived object (verified against its hash), no signed URL of the object ever leaves the server
    const blank = await loadPrescriptionPdfSource(ctxFor(tenantA), visitAId, { prescriptionId: prescriptionAId });
    expect(blank).not.toBeNull();
    expect(isArchivable(ctxFor(tenantA), blank!)).toBe(true);
    const servedBlank = await resolvePrescriptionPdf(ctxFor(tenantA), blank!);
    expect(servedBlank.storagePath).toBe(`${tenantA.tenantId}/${visitAId}/rx_v1.pdf`);
    expect(servedBlank.verified).toBe(true);
    expect(servedBlank.version).toBe(1);

    // 2. Pre-printed letterhead mode and another paper: variants, never stored, rendered with no-store by the route
    for (const variant of [{ letterhead: "preprinted_letterhead" as const }, { paper: "A5" as const }]) {
      const source = await loadPrescriptionPdfSource(ctxFor(tenantA), visitAId, { prescriptionId: prescriptionAId, ...variant });
      expect(isArchivable(ctxFor(tenantA), source!)).toBe(false);
      const served = await resolvePrescriptionPdf(ctxFor(tenantA), source!);
      expect(served.storagePath).toBeNull();
      expect(served.buffer.subarray(0, 5).toString()).toBe("%PDF-");
      expect(served.version).toBe(1);
    }
    const { data: rxRow } = await tenantA.client.from("prescriptions").select("letterhead_mode, paper_size").eq("id", prescriptionAId).single();
    expect(rxRow).toEqual({ letterhead_mode: "blank_paper", paper_size: "A4" });
  });

  it("5. Post-sign-off amendment lifecycle: enforces justification, creates immutable revision snapshot, and increments version to v2", async () => {
    // 1. Attempt amendment without valid reason (< 10 chars) -> must fail
    const invalidRes = await reopenVisitForAmendment(
      ctxFor(tenantA),
      visitAId,
      "Too short", randomUUID()
    );
    expect(invalidRes.success).toBe(false);

    // 2. Reopen for amendment with valid mandatory reason
    const validReason = "Adjusted medication dosage after CBC showed viral etiology";
    const reopenRes = await reopenVisitForAmendment(
      ctxFor(tenantA),
      visitAId,
      validReason, randomUUID()
    );

    expect(reopenRes.success).toBe(true);
    if (reopenRes.success) {
      expect(reopenRes.revisionNumber).toBe(1);
    }

    // 3. Verify snapshot is permanently stored in visit_revisions table
    const { data: revisionRow, error: revErr } = await tenantA.client
      .from("visit_revisions")
      .select("*")
      .eq("visit_id", visitAId)
      .eq("revision_number", 1)
      .single();

    expect(revErr).toBeNull();
    expect(revisionRow).not.toBeNull();
    expect(revisionRow?.amendment_reason).toBe(validReason);
    expect(revisionRow?.snapshot).toBeDefined();

    // Verify snapshot captured frozen v1 state
    const snap = revisionRow?.snapshot as Record<string, unknown>;
    expect((snap.visit as Record<string, unknown>).status).toBe("completed");
    expect((snap.prescription as Record<string, unknown>).version).toBe(1);
    expect(((snap.prescription as Record<string, unknown>).items as unknown[]).length).toBe(2);
    // V2-05 05-11e (NF-2): the snapshot holds every prescription of the visit with its items, not only the latest.
    const allRx = snap.prescriptions as Array<{ version: number; items: Array<{ medicine_name: string }> }>;
    expect(allRx.map((rx) => rx.version)).toEqual([1]);
    expect(allRx[0].items.map((i) => i.medicine_name).sort()).toEqual(
      ((snap.prescription as { items: Array<{ medicine_name: string }> }).items.map((i) => i.medicine_name)).sort()
    );

    // 4. Verify visit status has returned to 'in_consultation' to allow doctor edits
    const { data: reopenedVisit } = await tenantA.client
      .from("visits")
      .select("status")
      .eq("id", visitAId)
      .single();

    expect(reopenedVisit?.status).toBe("in_consultation");

    // 5. Doctor edits medication: Remove 650mg and add 500mg
    const removeRes = await changeRxAs(ctxFor(tenantA), visitAId, { remove: [med1ItemId] });
    expect(removeRes.success).toBe(true);

    const addRes = await changeRxAs(ctxFor(tenantA), visitAId, { add: [{
        medicine_name: "Paracetamol 500mg",
        generic_name: "Paracetamol",
        dose_form: "Tablet",
        dosage: "1-0-1",
        timing: "After food",
        duration: "3 days",
        special_instructions: "Reduced dose to 500mg",
      }] });
    expect(addRes.success).toBe(true);

    // CLQ-33 (review HIGH-1): while amending, the Rx still carries v1's signed_at, but the on-demand render is DRAFT, never signed.
    const amending = await loadPrescriptionPdfSource(ctxFor(tenantA), visitAId, { prescriptionId: prescriptionAId });
    expect(amending?.header?.signed_at).toBeTruthy();
    expect(amending?.payload.signature_state).toBe("draft");
    expect(amending?.payload.doctor.signature_image ?? null).toBeNull();
    const amendingText = pdfText(await renderPrescriptionPdf(amending!.payload)).replace(/\s+/g, " ");
    expect(amendingText).toMatch(/DRAFT/);
    expect(amendingText).not.toMatch(/Electronically signed by/);

    // 6. Doctor finalizes amendment
    const finalizeRes = await finalizeVisitAmendment(ctxFor(tenantA), visitAId, randomUUID());
    expect(finalizeRes.success).toBe(true);
    if (finalizeRes.success) {
      expect(finalizeRes.version).toBe(2);
    }

    // 7. Verify prescription version counter is incremented to 2 and stamped with amendment reason
    const { data: amendedRx } = await tenantA.client
      .from("prescriptions")
      .select("version, amendment_reason, status")
      .eq("id", prescriptionAId)
      .single();

    expect(amendedRx?.version).toBe(2);
    expect(amendedRx?.amendment_reason).toBe(validReason);

    // 8. Verify visit status is sealed back to 'completed'
    const { data: finalizedVisit } = await tenantA.client
      .from("visits")
      .select("status")
      .eq("id", visitAId)
      .single();

    expect(finalizedVisit?.status).toBe("completed");

    // 9. Verify the amended PDF is the v2 rendering
    const v2 = await loadPrescriptionPdfSource(ctxFor(tenantA), visitAId, { prescriptionId: prescriptionAId });
    expect(v2?.payload.version).toBe(2);
  });

  it("6. Multi-tenant RLS isolation prevents Tenant B from reading revision snapshots or PDFs", async () => {
    // 1. Tenant B cannot read Tenant A's revision snapshots
    const { data: bRevisions, error: bRevErr } = await tenantB.client
      .from("visit_revisions")
      .select("*")
      .eq("visit_id", visitAId);

    expect(bRevErr).toBeNull();
    expect(bRevisions).toHaveLength(0);

    // 2. Tenant B cannot reopen Tenant A's visit for amendment
    const maliciousReopen = await reopenVisitForAmendment(
      ctxFor(tenantB),
      visitAId,
      "Malicious unauthorized attempt to reopen Tenant A visit", randomUUID()
    );
    expect(maliciousReopen.success).toBe(false);

    // 3. Tenant B cannot load Tenant A's prescription for a PDF
    expect(await loadPrescriptionPdfSource(ctxFor(tenantB), visitAId, { prescriptionId: prescriptionAId })).toBeNull();
  });
});

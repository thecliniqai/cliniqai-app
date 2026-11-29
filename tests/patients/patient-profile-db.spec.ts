/**
 * V2-11 11-02 (D-3 to D-5; migration 000152): the patient record's service on the real local stack.
 *   - `public.void_patient_document` is a V2-07 command (catalog), refused for a role without labs:edit and for an empty reason, idempotent by request id
 *     (one audit row), and its share links are revoked;
 *   - `readPatientProfile` writes ONE `patient.view` row for an opening and none for a tab (`opening` false); the clinical fields follow the role;
 *   - `readPatientHistory` / `readPatientDocuments` answer null for another clinic's patient;
 *   - `setPatientAiObjection` sets the objection (stamped by the database) and a receptionist cannot clear it (database rule, 000094).
 * Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { UserRole } from "@/lib/db/types";
import { readPatientDocuments, readPatientHistory, readPatientProfile, setPatientAiObjection, voidPatientDocument } from "@/features/patients/profile-service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { expectCommandCatalog } from "../helpers/command-catalog";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedVisit } from "../helpers/billing-commands";

const admin = getAdminClient();
let a: SeededTenant;
let b: SeededTenant;
const members = {} as Record<UserRole, SeededTenant>;

beforeAll(async () => {
  a = await seedTenantWithOwner("CI Profile Clinic A");
  b = await seedTenantWithOwner("CI Profile Clinic B");
  members.owner = a;
  for (const role of ["doctor", "nurse", "receptionist"] as const) members[role] = await addMemberToTenant(a.tenantId, role);
}, 120_000);

async function seedDocument(tenant: SeededTenant, patientId: string): Promise<string> {
  const id = randomUUID();
  await admin
    .from("patient_documents")
    .insert({
      id,
      tenant_id: tenant.tenantId,
      patient_id: patientId,
      title: "Synthetic report",
      original_filename: "r.pdf",
      storage_path: `tenants/${tenant.tenantId}/patients/${patientId}/labs/${id}.pdf`,
      file_size_bytes: 10,
      mime_type: "application/pdf",
      report_date: "2026-06-01",
      uploaded_by: tenant.userId,
    })
    .throwOnError();
  return id;
}

async function viewRows(patientId: string): Promise<number> {
  const { count } = await admin.from("audit_logs").select("id", { count: "exact", head: true }).eq("action", "patient.view").eq("entity_id", patientId);
  return count ?? 0;
}

describe("void_patient_document", () => {
  it("is DEFINER with the pinned settings, EXECUTE for authenticated only, and a required p_client_request_id", () => {
    expectCommandCatalog({ signature: "public.void_patient_document(uuid, uuid, text, uuid)", definer: true });
  });

  it("voids once per request id, revokes the share link, refuses a short reason and a role without labs:edit", async () => {
    const { patientId } = await seedVisit(a);
    const docId = await seedDocument(a, patientId);
    await admin
      .from("document_share_tokens")
      .insert({ tenant_id: a.tenantId, document_id: docId, resource_type: "patient_document", resource_id: docId, token_hash: "a".repeat(63) + "1", created_by: a.userId })
      .throwOnError();

    const short = await voidPatientDocument(ctxFor(members.doctor), { documentId: docId, reason: "x" }, randomUUID());
    expect(short.ok ? null : short.error.code).toBe("VALIDATION_FAILED");
    const refused = await voidPatientDocument(ctxFor(members.receptionist), { documentId: docId, reason: "Synthetic wrong patient" }, randomUUID());
    expect(refused.ok ? null : refused.error.code).toBe("FORBIDDEN");

    const req = randomUUID();
    const first = await voidPatientDocument(ctxFor(members.nurse), { documentId: docId, reason: "Synthetic wrong patient" }, req);
    expect(first).toMatchObject({ ok: true, value: { documentId: docId, reason: "Synthetic wrong patient", linksRevoked: 1 } });
    const replay = await voidPatientDocument(ctxFor(members.nurse), { documentId: docId, reason: "Synthetic wrong patient" }, req);
    expect(replay.ok).toBe(true);
    const again = await voidPatientDocument(ctxFor(members.nurse), { documentId: docId, reason: "Synthetic another reason" }, randomUUID());
    expect(again.ok ? null : again.error.reason).toBe("DOCUMENT_VOIDED");

    const { count } = await admin.from("audit_logs").select("id", { count: "exact", head: true }).eq("action", "patient_document.void").eq("entity_id", docId);
    expect(count, "one audit row for the void (the replay wrote none)").toBe(1);
    const { data: tokens } = await admin.from("document_share_tokens").select("revoked_at").eq("document_id", docId);
    expect(tokens?.map((t) => t.revoked_at !== null)).toEqual([true]);
    const docs = await readPatientDocuments(ctxFor(members.doctor), patientId, null);
    expect(docs.ok && docs.value?.rows.find((r) => r.id === docId)?.voided?.reason).toBe("Synthetic wrong patient");
  });
});

describe("the record's reads", () => {
  it("an opening writes one patient.view row, a tab none; clinical fields follow the role", async () => {
    const { patientId } = await seedVisit(a);
    await admin.from("patients").update({ allergies: ["Synthetic Sulfa"] }).eq("id", patientId).throwOnError();
    const opened = await readPatientProfile(ctxFor(members.receptionist), patientId, true);
    expect(opened.status).toBe("ok");
    expect(await viewRows(patientId)).toBe(1);
    const tab = await readPatientProfile(ctxFor(members.receptionist), patientId, false);
    expect(tab.status).toBe("ok");
    expect(await viewRows(patientId), "a tab writes no view row").toBe(1);
    expect(opened.status === "ok" && opened.profile.patient.allergies).toBeNull();
    const doctor = await readPatientProfile(ctxFor(members.doctor), patientId, false);
    expect(doctor.status === "ok" && doctor.profile.patient.allergies).toEqual(["Synthetic Sulfa"]);
  });

  it("another clinic's patient is missing in the profile and null in the history and documents", async () => {
    const { patientId } = await seedVisit(b);
    expect((await readPatientProfile(ctxFor(a), patientId, true)).status).toBe("missing");
    expect(await viewRows(patientId)).toBe(0);
    expect(await readPatientHistory(ctxFor(a), patientId, {})).toEqual({ ok: true, value: null });
    expect(await readPatientDocuments(ctxFor(a), patientId, null)).toEqual({ ok: true, value: null });
  });

  it("the history of the visit seeded is one row with the doctor; a receptionist reads no diagnoses", async () => {
    const { patientId } = await seedVisit(a);
    const history = await readPatientHistory(ctxFor(members.receptionist), patientId, {});
    expect(history.ok && history.value?.rows.length).toBe(1);
    expect(history.ok && history.value?.rows[0].diagnoses).toBeNull();
    expect(history.ok && history.value?.rows[0].clinical).toBeNull();
  });
});

describe("the AI objection", () => {
  it("is set by a nurse (stamped by the database); a nurse cannot clear it, the front desk can (AI §4.6, 000092 / 000094)", async () => {
    const { patientId } = await seedVisit(a);
    const set = await setPatientAiObjection(ctxFor(members.nurse), patientId, true);
    expect(set).toMatchObject({ ok: true, value: { aiObjected: true } });
    expect(set.ok && set.value.aiObjectedAt).toBeTruthy();
    const clear = await setPatientAiObjection(ctxFor(members.nurse), patientId, false);
    expect(clear.ok ? null : clear.error.code).toBe("FORBIDDEN");
    const cleared = await setPatientAiObjection(ctxFor(members.receptionist), patientId, false);
    expect(cleared).toMatchObject({ ok: true, value: { aiObjected: false, aiObjectedAt: null } });
  });
});

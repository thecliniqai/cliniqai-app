/**
 * What a share button says is what happened. The four single shares: a message that is in the queue is reported queued when only its audit row could not be
 * written (a person told "failed" sends a second one), and the missing row is logged as an error. The consolidated message: a read that failed queues
 * nothing, mints nothing and keeps its one key, so the next try sends the whole message; a visit that has no prescription or no bill goes on as before.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor, mockCtx } from "../helpers/context";
import { interceptDb, READ_FAILED } from "../helpers/intercept-db";
import { messagesOfVisit } from "../helpers/front-desk-commands";
import { seedClinicalVisit } from "../helpers/clinical-commands";
import { psql } from "../helpers/sql";
import {
  completeAndBillConsultation,
  CONSOLIDATED_WHATSAPP_INCOMPLETE_TEXT,
  sendConsolidatedConsultationWhatsApp,
  shareReceiptViaWhatsApp,
} from "@/features/billing/service";
import { shareLabReportViaWhatsApp } from "@/features/labs/service";
import { sharePrescriptionViaWhatsApp } from "@/features/prescriptions/service";
import { shareReferralLetterViaWhatsApp } from "@/features/referrals/service";

let written: string[] = [];
beforeEach(() => {
  written = [];
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((c) => (written.push(String(c)), true));
});
afterEach(() => vi.restoreAllMocks());
const logged = (event: string) =>
  written.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === event);

describe("the single shares: queued stays queued when only the audit failed", () => {
  /** One row for every read, a working queue, and an audit that fails. */
  function world(enqueueFails = false) {
    const rpcs: string[] = [];
    const row = {
      id: randomUUID(), patient_id: randomUUID(), title: "Synthetic", invoice_number: "INV-1", total_amount: 100, referred_to_name: "Dr Synthetic",
      patient: { full_name: "Synthetic Patient", phone: "+919800000001", whatsapp_opt_out: false }, tenant: { name: "Synthetic Clinic" },
    };
    const q: Record<string, unknown> = {};
    for (const k of ["select", "eq", "order", "limit"]) q[k] = () => q;
    for (const k of ["single", "maybeSingle"]) q[k] = async () => ({ data: row, error: null });
    const db = {
      from: () => q,
      rpc: async (fn: string) => {
        rpcs.push(fn);
        if (fn === "create_share_token") return { data: [{ token: "t".repeat(64), expires_at: "2027-01-01" }], error: null };
        if (fn === "enqueue_message") return enqueueFails ? { data: null, error: { code: "57014", message: "x" } } : { data: { id: randomUUID(), status: "pending", deduped: false }, error: null };
        return { data: null, error: { code: "57014", message: "synthetic audit failure" } };
      },
    };
    return { rpcs, ctx: mockCtx(db as never, { userId: randomUUID(), tenantId: randomUUID(), roles: ["owner"] } as never) };
  }
  it.each([
    ["receipt", shareReceiptViaWhatsApp, "invoice.share_whatsapp"],
    ["prescription", sharePrescriptionViaWhatsApp, "prescription.share_whatsapp"],
    ["lab report", shareLabReportViaWhatsApp, "patient_document.share_whatsapp"],
    ["referral letter", shareReferralLetterViaWhatsApp, "referral.share_whatsapp"],
  ] as const)("%s", async (_name, share, action) => {
    const ok = world();
    expect(await share(ok.ctx, randomUUID())).toMatchObject({ success: true });
    expect(ok.rpcs).toEqual(["create_share_token", "enqueue_message", "log_audit"]);
    expect(logged("messaging.queued_audit_missing")).toMatchObject([{ level: "error", action }]);

    // A message that was not queued is still a failure.
    const bad = world(true);
    expect((await share(bad.ctx, randomUUID())).success).toBe(false);
    expect(bad.rpcs).not.toContain("log_audit");
  });
});

describe("the consolidated message: all of it or nothing", () => {
  const admin = getAdminClient();
  let clinic: SeededTenant;
  let doctor: SeededTenant;
  let phone = 9_876_400_000;
  beforeAll(async () => {
    clinic = await seedTenantWithOwner("Synthetic Whole Message Clinic");
    doctor = await addMemberToTenant(clinic.tenantId, "doctor");
  }, 90_000);
  const visit = async (prescriptions = 1) => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, prescriptions, diagnosis: true });
    await admin.from("patients").update({ phone: `+91${phone++}` }).eq("id", v.patientId).throwOnError();
    return v;
  };
  const finish = (v: { visitId: string; patientId: string }, over: Record<string, unknown> = {}) => ({
    visit_id: v.visitId, patient_id: v.patientId, consultation_fee: 500, additional_items: [] as never[], discount: 0, payment_collected: false,
    payment_method: "cash" as const, send_whatsapp: true, client_request_id: randomUUID(), ...over,
  });
  const sent = async (visitId: string) => (await messagesOfVisit(visitId)).filter((m) => m.template_id === "consultation_documents");
  const tokens = () => Number(psql(`select count(*) from public.document_share_tokens where tenant_id = '${clinic.tenantId}'`)[0]);

  it.each(["prescriptions", "invoices", "patients", "tenants", "visits"])(
    "%s could not be read: the visit is signed and billed, the doctor is told nothing was queued, no link is minted, and the next try sends the whole message once",
    async (table) => {
      const v = await visit();
      const req = finish(v);
      const signed = await completeAndBillConsultation(ctxFor(doctor), { ...req, send_whatsapp: false });
      expect(signed).toMatchObject({ success: true });
      const before = tokens();
      const db = interceptDb(doctor.client, (t, r) => (t === table ? READ_FAILED : r));
      const key = { visitId: v.visitId, invoiceId: (signed as { invoiceId: string }).invoiceId, patientId: v.patientId, dedupeKey: `consultation_documents:${v.visitId}` };
      expect(await sendConsolidatedConsultationWhatsApp({ ...ctxFor(doctor), db }, key)).toEqual({ success: false, error: CONSOLIDATED_WHATSAPP_INCOMPLETE_TEXT });
      expect(tokens()).toBe(before);
      expect(await sent(v.visitId)).toHaveLength(0);

      expect(await sendConsolidatedConsultationWhatsApp(ctxFor(doctor), key)).toMatchObject({ success: true });
      const [message, ...more] = await sent(v.visitId);
      expect(more).toEqual([]);
      const params = message.template_params as { prescription_url: string; receipt_url: string };
      expect(params.prescription_url).toContain("/r/");
      expect(params.receipt_url).toContain("/r/");
    },
    60_000,
  );

  it("on Finish visit: saved, `whatsAppQueued` false with that sentence; the same request again queues it", async () => {
    const v = await visit();
    const req = finish(v);
    const db = interceptDb(doctor.client, (t, r) => (t === "tenants" ? READ_FAILED : r));
    expect(await completeAndBillConsultation({ ...ctxFor(doctor), db }, req)).toMatchObject({
      success: true, whatsAppQueued: false, whatsAppError: CONSOLIDATED_WHATSAPP_INCOMPLETE_TEXT,
    });
    expect(await sent(v.visitId)).toHaveLength(0);
    expect(await completeAndBillConsultation(ctxFor(doctor), req)).toMatchObject({ success: true, replayed: true, whatsAppQueued: true });
    expect(await sent(v.visitId)).toHaveLength(1);
  }, 60_000);

  it("a visit that has no prescription sends its bill, and one that has no bill sends its prescription, as before", async () => {
    const noRx = await visit(0);
    expect(await completeAndBillConsultation(ctxFor(doctor), finish(noRx))).toMatchObject({ success: true, whatsAppQueued: true, rxShareUrl: undefined });
    expect((await sent(noRx.visitId))[0].template_params).toMatchObject({ prescription_url: "" });
    const noBill = await visit();
    const res = await sendConsolidatedConsultationWhatsApp(ctxFor(doctor), { visitId: noBill.visitId });
    expect(res).toMatchObject({ success: true, invoiceShareUrl: undefined });
    expect(res.rxShareUrl).toContain("/r/");
    expect(await sendConsolidatedConsultationWhatsApp(ctxFor(doctor), { visitId: randomUUID() })).toEqual({ success: false, error: "Visit not found." });
  }, 60_000);
});

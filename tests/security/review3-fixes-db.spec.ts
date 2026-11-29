import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { seedTenantWithOwner, addMemberToTenant, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { consultationDraftInput } from "../helpers/fixtures";
import { enqueueMessage, enqueueMessageAsSystem, EnqueueError } from "@/lib/jobs/enqueue";
import type { MessagingProvider } from "@/lib/messaging";
import { makeDue, onlyFor, recordingProvider, runMessages, syntheticMobile } from "../jobs/message-helpers";
import { sharePrescriptionViaWhatsApp } from "@/features/prescriptions/service";
import { shareLabReportViaWhatsApp } from "@/features/labs/service";
import { completeAndSignConsultation } from "@/features/consultation/service";
import { saveLegacyDraft as saveConsultationDraft } from "../helpers/consult-draft";
import { completeAndBillConsultation, createVisitInvoice } from "@/features/billing/service";
import { signAndBillReceiptState } from "@/features/billing/sign-and-bill-outcome";
import { seedSlotIso } from "../helpers/seed-slots";

// V2-01 plan 01-10 (review round 3; reviews/review3-adversarial.md = AR3), migration 000024. Local stack, real
// clients; the admin (service-role) client only seeds rows and reads results. Each case fails on the 000023 schema.
// V2-04 04-03a (pitfall 9 rewrite): members enqueue only through public.enqueue_message and can no longer claim or
// finish rows (000035); the message.send job (runner, service role, recording provider: no network) sends them.

const admin = getAdminClient();

type RpcFn = (
  name: string,
  args: Record<string, unknown>
) => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;

function rpc(client: SupabaseClient, name: string, args: Record<string, unknown>) {
  return (client.rpc as unknown as RpcFn).call(client, name, args);
}

async function insertRow(table: string, row: Record<string, unknown>): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin.from(table as never) as any).insert(row).select("id").single();
  if (error || !data) throw new Error(`seed ${table} failed: ${error?.message}`);
  return data.id as string;
}

/** 04-03a: synthetic range only (+91 90000 000xx); a queued message may go only to the patient's own number (R-24). */
function syntheticPhone(): string {
  return syntheticMobile();
}

const WORKER = `spec-review3-${randomUUID().slice(0, 8)}`;

const LINK = "https://clinic.example.test/r/" + "a1".repeat(32);

interface Clinic {
  owner: SeededTenant;
  members: Record<"admin" | "doctor" | "receptionist" | "nurse", SeededTenant>;
  patientId: string;
  phone: string;
}

async function seedClinic(label: string): Promise<Clinic> {
  const owner = await seedTenantWithOwner(`Review3 ${label} ${randomUUID().slice(0, 8)}`);
  const t = owner.tenantId;
  const members = {
    admin: await addMemberToTenant(t, "admin"),
    doctor: await addMemberToTenant(t, "doctor"),
    receptionist: await addMemberToTenant(t, "receptionist"),
    nurse: await addMemberToTenant(t, "nurse"),
  };
  const phone = syntheticPhone();
  const patientId = await insertRow("patients", {
    tenant_id: t,
    full_name: `Synthetic Patient ${label}`,
    phone,
    created_by: owner.userId,
  });
  return { owner, members, patientId, phone };
}

/**
 * 12A-06a M-5: a member may send only a share link they minted for this patient's record. The clinic owner mints one for a synthetic lab
 * document of the patient (the owner may share lab reports: lab_report_uploaded).
 */
async function ownerShareLink(c: Clinic): Promise<string> {
  const documentId = await insertRow("patient_documents", {
    tenant_id: c.owner.tenantId,
    patient_id: c.patientId,
    title: "Synthetic report",
    original_filename: "report.pdf",
    storage_path: `tenants/${c.owner.tenantId}/patients/${c.patientId}/labs/${randomUUID()}.pdf`,
    file_size_bytes: 10,
    mime_type: "application/pdf",
    uploaded_by: c.owner.userId,
  });
  const { data, error } = await c.owner.client.rpc("create_share_token", { p_resource_type: "patient_document", p_resource_id: documentId } as never);
  if (error || !data) throw new Error(`share token failed: ${error?.code}`);
  const token = ((Array.isArray(data) ? data[0] : data) as { token: string }).token;
  return `https://clinic.example.test/r/${token}`;
}

async function queueRow(id: string) {
  const { data, error } = await admin
    .from("communication_queue")
    .select("id, status, template_params, metadata, retry_count")
    .eq("id", id)
    .single();
  if (error || !data) throw new Error(`queue read failed: ${error?.message}`);
  return data as {
    id: string;
    status: string;
    template_params: Record<string, unknown>;
    metadata: Record<string, unknown> | null;
    retry_count: number;
  };
}

describe("01-10 review round 3 fixes (000024)", () => {
  let A: Clinic;
  let everyone: SeededTenant[];

  beforeAll(async () => {
    A = await seedClinic("A");
    everyone = [A.owner, A.members.admin, A.members.doctor, A.members.receptionist, A.members.nurse];
  }, 120_000);

  describe("AR3-N1: message payloads and share links in communication_queue", () => {
    let seededId: string;

    beforeAll(async () => {
      // A due message that carries a link, enqueued on the system path (created_by NULL).
      seededId = await insertRow("communication_queue", {
        tenant_id: A.owner.tenantId,
        patient_id: A.patientId,
        channel: "whatsapp",
        message_type: "prescription_ready",
        template_id: "prescription_ready",
        template_params: { patient_name: "Synthetic", document_url: LINK },
        recipient_phone: syntheticPhone(),
        status: "pending",
        next_retry_at: new Date(Date.now() + 3_600_000).toISOString(),
        metadata: { buttons: [{ id: "btn_view_rx", text: "View", url: LINK }] },
      });
    });

    it("no member role can read payload columns, and every role still sees the row's status", async () => {
      for (const m of everyone) {
        for (const column of ["template_params", "metadata", "recipient_phone", "error_message", "external_message_id", "*"]) {
          const { data, error } = await m.client.from("communication_queue").select(column).eq("id", seededId);
          expect(error?.code, `${m.role} ${column}`).toBe("42501");
          expect(data).toBeNull();
        }
        const { data, error } = await m.client
          .from("communication_queue")
          .select("id, status, message_type")
          .eq("id", seededId);
        expect(error, m.role).toBeNull();
        expect(data).toEqual([{ id: seededId, status: "pending", message_type: "prescription_ready" }]);
      }
    });

    it("no member role can update (e.g. redirect recipient_phone) or delete a queue row", async () => {
      for (const m of everyone) {
        const upd = await m.client
          .from("communication_queue")
          .update({ recipient_phone: syntheticPhone() })
          .eq("id", seededId);
        expect(upd.error?.code, `${m.role} update`).toBe("42501");
        const upd2 = await m.client.from("communication_queue").update({ status: "cancelled" }).eq("id", seededId);
        expect(upd2.error?.code, `${m.role} status update`).toBe("42501");
        const del = await m.client.from("communication_queue").delete().eq("id", seededId);
        expect(del.error?.code, `${m.role} delete`).toBe("42501");
      }
      const row = await queueRow(seededId);
      expect(row.status).toBe("pending");
      expect(row.template_params.document_url).toBe(LINK);
    });

    it("a member cannot claim or finish any row (04-03a: 42501); the runner (service role) sends it", async () => {
      await admin
        .from("communication_queue")
        .update({ next_retry_at: new Date(Date.now() - 1000).toISOString() })
        .eq("id", seededId);
      for (const m of everyone) {
        const { data, error } = await rpc(m.client, "communication_queue_claim", { p_id: seededId });
        expect(error?.code, m.role).toBe("42501");
        expect(data, m.role).toBeNull();
        const fin = await rpc(m.client, "communication_queue_finish", {
          p_id: seededId,
          p_success: true,
          p_external_message_id: "x",
          p_error: null,
        });
        expect(fin.error?.code, m.role).toBe("42501");
      }
      expect((await queueRow(seededId)).status).toBe("pending");

      // The job (service role) sends it, and the sent row keeps no link.
      makeDue(seededId);
      await runMessages(recordingProvider(), `${WORKER}-seeded`);
      const sent = await queueRow(seededId);
      expect(sent.status).toBe("sent");
      expect(JSON.stringify(sent.template_params)).not.toContain("https://");
      expect(JSON.stringify(sent.metadata)).not.toContain("https://");
      expect(sent.template_params.patient_name).toBe("Synthetic");
      expect(sent.template_params.document_url).toBe("[redacted]");
    });

    it("anon has no access at all", async () => {
      const { createClient } = await import("@supabase/supabase-js");
      const { publicEnv } = await import("@/lib/env");
      const anon = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error } = await anon.from("communication_queue").select("id").limit(1);
      expect(error?.code).toBe("42501");
      const claim = await rpc(anon, "communication_queue_claim", { p_id: seededId });
      expect(claim.error).not.toBeNull();
    });

    it("a doctor's prescription share enqueues (pending + one job), the runner sends it, and no token or link stays", async () => {
      const visitId = await insertRow("visits", {
        tenant_id: A.owner.tenantId,
        patient_id: A.patientId,
        doctor_id: A.members.doctor.userId,
        origin_type: "walk_in",
        status: "in_consultation",
        scheduled_at: new Date().toISOString(),
        created_by: A.owner.userId,
      });
      const prescriptionId = await insertRow("prescriptions", {
        tenant_id: A.owner.tenantId,
        visit_id: visitId,
        patient_id: A.patientId,
        doctor_id: A.members.doctor.userId,
      });
      const res = await sharePrescriptionViaWhatsApp(ctxFor(A.members.doctor), prescriptionId);
      expect(res.success).toBe(true);

      const rowsFor = async () =>
        (
          await admin
            .from("communication_queue")
            .select("id, status, template_params, metadata, created_by")
            .eq("tenant_id", A.owner.tenantId)
            .eq("message_type", "prescription_ready")
            .contains("metadata", { prescription_id: prescriptionId })
        ).data ?? [];
      const queued = await rowsFor();
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ status: "pending", created_by: A.members.doctor.userId });

      await runMessages(recordingProvider(), `${WORKER}-rx`);
      const [row] = (await rowsFor()) as Array<{ status: string; template_params: Record<string, unknown>; metadata: Record<string, unknown> }>;
      expect(row.status).toBe("sent");
      expect(row.metadata).not.toHaveProperty("share_token");
      expect(row.metadata).not.toHaveProperty("share_url");
      const stored = JSON.stringify([row.template_params, row.metadata]);
      expect(stored).not.toContain("/r/");
      expect(stored).not.toMatch(/[0-9a-f]{64}/);
    });

    it("a nurse's lab-report share still enqueues, and the runner sends it (receptionists: no labs:view since 05-02c)", async () => {
      const documentId = await insertRow("patient_documents", {
        tenant_id: A.owner.tenantId,
        patient_id: A.patientId,
        title: "Synthetic Report",
        original_filename: "synthetic.pdf",
        storage_path: `tenants/${A.owner.tenantId}/patients/${A.patientId}/labs/syn_${randomUUID().slice(0, 8)}.pdf`,
        file_size_bytes: 12,
        mime_type: "application/pdf",
        uploaded_by: A.owner.userId,
      });
      // The least-privileged lab sharer is the nurse since V2-05 05-02c (labs:view); the receptionist is refused.
      const refused = await shareLabReportViaWhatsApp(ctxFor(A.members.receptionist), documentId);
      expect(refused.success).toBe(false);
      const res = await shareLabReportViaWhatsApp(ctxFor(A.members.nurse), documentId);
      expect(res.success).toBe(true);
      const read = async () =>
        (
          await admin
            .from("communication_queue")
            .select("status, template_params, metadata")
            .eq("tenant_id", A.owner.tenantId)
            .contains("metadata", { document_id: documentId })
        ).data ?? [];
      expect(await read()).toEqual([expect.objectContaining({ status: "pending" })]);
      await runMessages(recordingProvider(), `${WORKER}-lab`);
      const rows = await read();
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("sent");
      expect(JSON.stringify(rows[0])).not.toContain("/r/");
    });

    it("tokens never stay in metadata, even when a caller writes them", async () => {
      const tokenMetadata = { document_id: "doc-1", share_token: "t".repeat(64), invoice_token: "x", share_url: LINK };
      // V2-04 04-07a (M-ROLE): the request path refuses metadata outside its allow-list, a token key included.
      const refused = await enqueueMessage(ctxFor(A.members.receptionist), {
        patientId: A.patientId,
        channel: "whatsapp",
        // 05-11b (IND L4): the receptionist's template (billing:view); lab reports need labs:view.
        messageType: "receipt_issued",
        templateId: "receipt_issued",
        templateParams: { document_url: LINK },
        metadata: tokenMetadata,
      }).catch((e) => e);
      expect(refused).toBeInstanceOf(EnqueueError);
      expect(refused.appError).toMatchObject({ code: "VALIDATION_FAILED", reason: "INPUT_INVALID" });
      // On the system path the 000024 trigger strips the token keys.
      const queued = await enqueueMessageAsSystem(
        admin,
        {
          patientId: A.patientId,
          channel: "whatsapp",
          messageType: "lab_report_uploaded",
          templateId: "lab_report_uploaded",
          templateParams: { document_url: LINK },
          runAt: new Date(Date.now() + 3_600_000),
          metadata: tokenMetadata,
        },
        "system:jobs"
      );
      if (queued.blocked) throw new Error(`blocked: ${queued.reason}`);
      expect(queued.status).toBe("pending");
      const row = await queueRow(queued.id);
      expect(row.metadata).toEqual({ document_id: "doc-1", share_url: LINK, system_actor: "system:jobs" });
      // Not final yet: the link the provider needs is still there for the sender.
      expect(row.template_params.document_url).toBe(LINK);
    });

    it("a final failure scrubs the payload", async () => {
      // 12A-06a M-5: the owner's own share link (an arbitrary link is refused at enqueue).
      const link = await ownerShareLink(A);
      const queued = await enqueueMessage(ctxFor(A.owner), {
        patientId: A.patientId,
        channel: "whatsapp",
        messageType: "lab_report_uploaded",
        templateId: "lab_report_uploaded",
        templateParams: { document_url: link, patient_name: "scrub" },
        metadata: { buttons: [{ id: "b", text: "View", url: link }] },
      });
      if (queued.blocked) throw new Error(`blocked: ${queued.reason}`);
      expect((await queueRow(queued.id)).status).toBe("pending");
      const refusing: MessagingProvider = {
        name: "dev",
        sendSms: async () => ({ success: false, channelUsed: "sms", code: "synthetic_refusal", retryable: false }),
        sendWhatsApp: async () => ({ success: false, channelUsed: "whatsapp", code: "synthetic_refusal", retryable: false }),
      };
      await runMessages(onlyFor(A.phone, refusing), `${WORKER}-scrub`);
      const row = await queueRow(queued.id);
      expect(row.status).toBe("dead_letter");
      expect(JSON.stringify([row.template_params, row.metadata])).not.toContain("https://");
    });

    it("a permanent failure alerts admins without the recipient's phone number", async () => {
      // 12A-06a M-5: the owner's own share link (an arbitrary link is refused at enqueue).
      const queued = await enqueueMessage(ctxFor(A.owner), {
        patientId: A.patientId,
        channel: "whatsapp",
        messageType: "lab_report_uploaded",
        templateId: "lab_report_uploaded",
        templateParams: { document_url: await ownerShareLink(A) },
      });
      if (queued.blocked) throw new Error(`blocked: ${queued.reason}`);
      const refusing: MessagingProvider = {
        name: "dev",
        sendSms: async () => ({ success: false, channelUsed: "sms", code: "synthetic_refusal", retryable: false }),
        sendWhatsApp: async () => ({ success: false, channelUsed: "whatsapp", code: "synthetic_refusal", retryable: false }),
      };
      await runMessages(onlyFor(A.phone, refusing), `${WORKER}-alert`);
      expect((await queueRow(queued.id)).status).toBe("dead_letter");
      const { data: alerts } = await admin
        .from("in_app_notifications")
        .select("message, metadata")
        .eq("tenant_id", A.owner.tenantId)
        .contains("metadata", { queue_id: queued.id });
      expect(alerts).toHaveLength(1);
      const alert = alerts![0] as { message: string; metadata: Record<string, unknown> };
      expect(alert.metadata).toMatchObject({ queue_id: queued.id, message_type: "lab_report_uploaded" });
      expect(JSON.stringify(alert)).not.toContain(A.phone.replace("+91", ""));
    });

    it("the runner (service role) sends due rows, and the audit row carries no phone number", async () => {
      // 12A-06a M-5: the owner's own share link (an arbitrary link is refused at enqueue).
      const queued = await enqueueMessage(ctxFor(A.owner), {
        patientId: A.patientId,
        channel: "whatsapp",
        messageType: "lab_report_uploaded",
        templateId: "lab_report_uploaded",
        templateParams: { document_url: await ownerShareLink(A) },
      });
      if (queued.blocked) throw new Error(`blocked: ${queued.reason}`);
      await runMessages(recordingProvider(), `${WORKER}-audit`);
      const row = await queueRow(queued.id);
      expect(row.status).toBe("sent");
      expect(row.template_params.document_url).toBe("[redacted]");

      const { data: audits } = await admin
        .from("audit_logs")
        .select("metadata")
        .eq("action", "communication_sent")
        .eq("entity_id", queued.id);
      expect(audits).toHaveLength(1);
      const metadata = (audits![0] as { metadata: Record<string, unknown> }).metadata;
      expect(metadata).toMatchObject({ queue_id: queued.id, message_type: "lab_report_uploaded" });
      expect(metadata).not.toHaveProperty("recipient_phone");
      expect(JSON.stringify(metadata)).not.toContain(A.phone.replace("+91", ""));
    });
  });

  describe("AR3-N2: one live invoice per visit", () => {
    // V2-05 05-02b (PO-3): doctors do not collect, so the Sign & Bill that collects is the solo-clinic owner's (who
    // holds billing:collect and is the visit's doctor here); the doctor's routed-to-reception path is covered in
    // tests/billing/collect-permission.spec.ts.
    async function draftedVisit(): Promise<string> {
      const visitId = await insertRow("visits", {
        tenant_id: A.owner.tenantId,
        patient_id: A.patientId,
        doctor_id: A.owner.userId,
        origin_type: "scheduled",
        status: "in_consultation",
        scheduled_at: seedSlotIso(), // 05-08: a slot of its own (no overlapping seeds)
        created_by: A.owner.userId,
      });
      const saved = await saveConsultationDraft(
        ctxFor(A.owner),
        consultationDraftInput({ visit_id: visitId, clinical_notes: "Synthetic note." })
      );
      if (!saved.success) throw new Error("draft seed failed");
      return visitId;
    }

    const bill = (visitId: string) =>
      completeAndBillConsultation(ctxFor(A.owner), {
        visit_id: visitId,
        patient_id: A.patientId,
        consultation_fee: 500,
        discount: 0,
        additional_items: [],
        payment_collected: true,
        payment_method: "cash",
        client_request_id: randomUUID(),
      });

    async function invoices(visitId: string) {
      const { data } = await admin.from("invoices").select("id, status").eq("visit_id", visitId);
      return (data ?? []) as Array<{ id: string; status: string }>;
    }

    async function paymentCount(invoiceIds: string[]): Promise<number> {
      if (invoiceIds.length === 0) return 0;
      const { data } = await admin.from("payments").select("id").in("invoice_id", invoiceIds);
      return (data ?? []).length;
    }

    const invoiceInput = (visitId: string) => ({
      visit_id: visitId,
      patient_id: A.patientId,
      items: [{ item_type: "consultation" as const, description: "OPD Consultation Fee", unit_price: 300, quantity: 1 }],
      discount: 0,
      tax: 0,
      client_request_id: randomUUID(),
    });

    it("the database refuses a second live invoice for the same visit", async () => {
      const visitId = await draftedVisit();
      const row = (n: string) => ({
        tenant_id: A.owner.tenantId,
        visit_id: visitId,
        patient_id: A.patientId,
        invoice_number: `SYN-${n}-${randomUUID().slice(0, 8)}`,
        status: "issued",
      });
      // No API role inserts invoice headers any more (000099); the unique index is proved with the service role, the one
      // writer of this kind left outside the definer step.
      const first = await admin.from("invoices").insert(row("1"));
      expect(first.error).toBeNull();
      const second = await admin.from("invoices").insert(row("2"));
      expect(second.error?.code).toBe("23505");
      expect(await invoices(visitId)).toHaveLength(1);
    });

    it("createVisitInvoice on a visit that already has one returns the existing invoice", async () => {
      const visitId = await draftedVisit();
      const first = await createVisitInvoice(ctxFor(A.owner), invoiceInput(visitId));
      expect(first.success).toBe(true);
      const second = await createVisitInvoice(ctxFor(A.members.receptionist), invoiceInput(visitId));
      expect(second.success).toBe(true);
      if (first.success && second.success) {
        expect(second.existing).toBe(true);
        expect(second.invoice.id).toBe(first.invoice.id);
        expect(second.items).toHaveLength(1);
      }
      expect(await invoices(visitId)).toHaveLength(1);
    });

    it("two concurrent Sign & Bill requests by the same signer create one invoice and at most one payment", async () => {
      const visitId = await draftedVisit();
      const results = await Promise.all([bill(visitId), bill(visitId)]);
      expect(results.some((r) => r.success)).toBe(true);
      const live = (await invoices(visitId)).filter((i) => i.status !== "cancelled");
      expect(live).toHaveLength(1);
      expect(await paymentCount(live.map((i) => i.id))).toBeLessThanOrEqual(1);
    });

    it("two concurrent resumes after the sign-off create one invoice and exactly one payment", async () => {
      const visitId = await draftedVisit();
      expect((await completeAndSignConsultation(ctxFor(A.owner), visitId, randomUUID())).success).toBe(true);

      const results = await Promise.all([bill(visitId), bill(visitId)]);
      expect(results.some((r) => r.success && !r.alreadyBilled)).toBe(true);
      const all = await invoices(visitId);
      expect(all).toHaveLength(1);
      expect(await paymentCount(all.map((i) => i.id))).toBe(1);
      for (const r of results) {
        if (r.success) expect(r.invoiceId).toBe(all[0].id);
      }
    });

    it("a visit whose invoice was made at the desk first: Sign & Bill signs it and returns that invoice as 'already billed' (the shape the modal shows), with no payment", async () => {
      // V2-07 07-03: the sign-off, invoice and payment are one command under the visit lock, so the old race (a stale
      // "no invoice yet" read) cannot happen; the case that remains is a live invoice that already existed (AR3-N2).
      const visitId = await draftedVisit();
      const desk = await createVisitInvoice(ctxFor(A.owner), invoiceInput(visitId));
      expect(desk.success).toBe(true);
      const [invoice] = await invoices(visitId);
      const { data: inv } = await admin.from("invoices").select("invoice_number").eq("id", invoice.id).single();
      const invoiceNumber = (inv as unknown as { invoice_number: string }).invoice_number;
      expect(invoiceNumber).toBeTruthy();

      const res = await bill(visitId);
      expect(res).toMatchObject({
        success: true,
        alreadyBilled: true,
        invoiceId: invoice.id,
        invoiceNumber,
        paymentRecorded: false,
      });
      if (res.success) {
        const state = signAndBillReceiptState(res);
        expect(state.kind).toBe("already_billed");
        expect(state.badge).not.toBe("Pending at Desk");
        if (state.kind === "already_billed") {
          expect(state.message).toContain(invoiceNumber);
        }
      }
      const { data: signed } = await admin.from("visits").select("status, signed_by").eq("id", visitId).single();
      expect(signed).toMatchObject({ status: "completed", signed_by: A.owner.userId });
      expect(await invoices(visitId)).toHaveLength(1);
      expect(await paymentCount([invoice.id])).toBe(0);
    });

    it("a voided (cancelled) invoice can be re-issued, by createVisitInvoice and by a Sign & Bill retry", async () => {
      const visitId = await draftedVisit();
      expect((await completeAndSignConsultation(ctxFor(A.owner), visitId, randomUUID())).success).toBe(true);
      const first = await bill(visitId);
      expect(first.success).toBe(true);
      const [original] = await invoices(visitId);

      // No member updates invoices since 05-11b (M-INVOICE, 000072) and the app has no void path yet: the void is the
      // service role's (what a future void command would do).
      const voided = await admin.from("invoices").update({ status: "cancelled" }).eq("id", original.id);
      expect(voided.error).toBeNull();

      // Sign & Bill retry by the signing doctor re-bills the visit once the only invoice is void.
      const again = await bill(visitId);
      expect(again.success).toBe(true);
      if (again.success) {
        expect(again.alreadyBilled).toBeFalsy();
        expect(again.invoiceId).not.toBe(original.id);
      }
      let all = await invoices(visitId);
      expect(all.filter((i) => i.status !== "cancelled")).toHaveLength(1);

      // Void that one too; checkout's createVisitInvoice issues a fresh one.
      const live = all.find((i) => i.status !== "cancelled")!;
      await admin.from("invoices").update({ status: "cancelled" }).eq("id", live.id);
      const reissued = await createVisitInvoice(ctxFor(A.members.receptionist), invoiceInput(visitId));
      expect(reissued.success).toBe(true);
      if (reissued.success) expect(reissued.existing).toBeFalsy();
      all = await invoices(visitId);
      expect(all).toHaveLength(3);
      expect(all.filter((i) => i.status !== "cancelled")).toHaveLength(1);
    });
  });
});

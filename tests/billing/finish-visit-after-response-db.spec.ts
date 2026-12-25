/**
 * Finish visit answers as soon as the visit is signed, billed and (when ticked) its message is queued; the prescription archive and the receipt PDF are
 * made after the answer (`lib/after-response.ts`). Real rows, Storage and JWTs on the local stack; Next's `after()` is held here, so a test decides when,
 * or whether, the work after the answer runs: not running it is a server that stopped right after answering.
 *
 * Covered: the answer comes back with no document made and the message already a durable queue row with its job; the documents then appear once; a server
 * that stops is repaired by a replay, by the signer's session check, by opening the PDF and by an amendment, each time exactly once; a late task of an
 * old version changes nothing on the new one; nobody but the signer repairs; a message that could not be queued is said so. Synthetic data only.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { psql } from "../helpers/sql";
import { auditRows } from "../helpers/billing-commands";
import { seedClinicalVisit, type ClinicalVisit } from "../helpers/clinical-commands";
import { messagesOfVisit } from "../helpers/front-desk-commands";

const held = vi.hoisted(() => ({ on: false, tasks: [] as Array<() => Promise<unknown>>, client: null as unknown }));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (task: () => Promise<unknown>) => {
      if (!held.on) throw new Error("`after` was called outside a request scope.");
      held.tasks.push(task);
    },
  };
});
// The session-status route reads the pinned clinic; these users have one clinic and no pin.
vi.mock("next/headers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/headers")>()),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => undefined }),
}));
vi.mock("@/lib/supabase/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supabase/server")>()),
  createClient: async () => held.client,
}));

import { GET as getPrescriptionPdf } from "@/app/api/visits/[id]/prescription-pdf/route";
import { completeAndBillConsultation, type CompleteAndBillValue } from "@/features/billing/service";
import { GET as getSessionStatus } from "@/app/api/session-status/route";
import { archiveMissingPrescriptionPdfs } from "@/features/consultation/missing-archives";
import { archiveSealedPrescriptionPdf, finalizeVisitAmendment, reopenVisitForAmendment } from "@/features/consultation/service";
import { resolvePrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { loadPrescriptionPdfSource } from "@/features/prescriptions/pdf/payload";

const admin = getAdminClient();
let clinic: SeededTenant;
let doctor: SeededTenant;
let otherDoctor: SeededTenant;
let receptionist: SeededTenant;

beforeAll(async () => {
  clinic = await seedTenantWithOwner("Synthetic Finish Fast Clinic");
  [doctor, otherDoctor, receptionist] = await Promise.all([
    addMemberToTenant(clinic.tenantId, "doctor"),
    addMemberToTenant(clinic.tenantId, "doctor"),
    addMemberToTenant(clinic.tenantId, "receptionist"),
  ]);
}, 120_000);

beforeEach(() => {
  held.on = true;
  held.tasks = [];
});
afterEach(() => {
  held.on = false;
  held.client = null;
});

/** What the server does after its answers: everything it was asked to run, once. */
async function runHeld(): Promise<void> {
  const tasks = held.tasks.splice(0);
  for (const task of tasks) await task();
}
/** The server stopped right after answering. */
const crash = () => void held.tasks.splice(0);

let phone = 9_876_500_000;
async function seedVisit(): Promise<ClinicalVisit> {
  const visit = await seedClinicalVisit(clinic, { doctorId: doctor.userId, prescriptions: 1, diagnosis: true });
  await admin
    .from("prescription_items")
    .insert({ tenant_id: clinic.tenantId, prescription_id: visit.prescriptionIds[0], medicine_name: "Synthetic medicine", dosage: "1-0-1", duration: "5 days" })
    .throwOnError();
  await admin.from("patients").update({ phone: `+91${phone++}` }).eq("id", visit.patientId).throwOnError();
  return visit;
}

const request = (v: ClinicalVisit, over: Record<string, unknown> = {}) => ({
  visit_id: v.visitId,
  patient_id: v.patientId,
  consultation_fee: 500,
  additional_items: [] as never[],
  discount: 0,
  payment_collected: false,
  payment_method: "cash" as const,
  send_whatsapp: true,
  client_request_id: randomUUID(),
  ...over,
});

async function finish(req: ReturnType<typeof request>): Promise<CompleteAndBillValue> {
  const res = await completeAndBillConsultation(ctxFor(doctor), req);
  if (!res.success) throw new Error(`finish failed: ${res.error}`);
  return res;
}

async function header(visitId: string) {
  const { data } = await admin
    .from("prescriptions")
    .select("id, version, pdf_storage_path, pdf_sha256")
    .eq("visit_id", visitId)
    .order("version", { ascending: false })
    .limit(1)
    .single()
    .throwOnError();
  return data as { id: string; version: number; pdf_storage_path: string | null; pdf_sha256: string | null };
}
async function stored(path: string): Promise<Buffer | null> {
  const { data } = await admin.storage.from("prescriptions").download(path);
  return data ? Buffer.from(await data.arrayBuffer()) : null;
}
const rxKey = (visitId: string, version = 1) => `${clinic.tenantId}/${visitId}/rx_v${version}.pdf`;
const receiptKey = (invoiceId: string) => `${clinic.tenantId}/receipts/inv_${invoiceId}.pdf`;
const documentsMessages = async (visitId: string) => (await messagesOfVisit(visitId)).filter((m) => m.template_id === "consultation_documents");
const sendJobs = (queueId: string) => Number(psql(`select count(*) from ops.jobs where kind = 'message.send' and payload::text like '%${queueId}%'`)[0]);

/** The archive of `version` exists once: the object, its recorded hash of exactly those bytes, one audit row. */
async function expectArchivedOnce(visitId: string, version = 1): Promise<void> {
  const h = await header(visitId);
  const bytes = await stored(rxKey(visitId, version));
  expect(bytes?.subarray(0, 5).toString()).toBe("%PDF-");
  expect(h).toMatchObject({ version, pdf_storage_path: rxKey(visitId, version), pdf_sha256: createHash("sha256").update(bytes!).digest("hex") });
  expect(await auditRows(clinic.tenantId, "prescription.generate_pdf", h.id)).toHaveLength(version);
}

describe("the answer comes first", () => {
  it("answers with the visit signed and billed, no document made yet, and the message already a queue row with its job", async () => {
    const v = await seedVisit();
    const res = await finish(request(v));

    expect(res).toMatchObject({ visitId: v.visitId, whatsAppQueued: true, whatsAppError: null, replayed: false });
    expect(res).not.toHaveProperty("whatsAppSent");
    expect(await header(v.visitId)).toMatchObject({ pdf_storage_path: null, pdf_sha256: null });
    expect(await stored(rxKey(v.visitId))).toBeNull();
    expect(await stored(receiptKey(res.invoiceId))).toBeNull();
    const [message, ...more] = await documentsMessages(v.visitId);
    expect(more).toEqual([]);
    expect(sendJobs(message.id)).toBe(1);
    expect(await auditRows(clinic.tenantId, "consultation.share_consolidated_whatsapp", v.visitId)).toHaveLength(1);

    await runHeld();
    await expectArchivedOnce(v.visitId);
    expect((await stored(receiptKey(res.invoiceId)))?.subarray(0, 5).toString()).toBe("%PDF-");
    expect(await auditRows(clinic.tenantId, "invoice.generate_receipt_pdf", res.invoiceId)).toHaveLength(1);
    expect(await documentsMessages(v.visitId)).toHaveLength(1);
  }, 60_000);

  it("says why when the message was not queued, and never that it was", async () => {
    const v = await seedVisit();
    await admin.from("patients").update({ whatsapp_opt_out: true }).eq("id", v.patientId).throwOnError();
    const res = await finish(request(v));
    expect(res.whatsAppQueued).toBe(false);
    expect(res.whatsAppError).toBeTruthy();
    expect(await documentsMessages(v.visitId)).toHaveLength(0);
  }, 60_000);
});

describe("a server that stopped right after answering", () => {
  it("a replay of the same request makes the documents, once, and queues no second message", async () => {
    const v = await seedVisit();
    const req = request(v);
    const first = await finish(req);
    crash();
    expect(await documentsMessages(v.visitId)).toHaveLength(1);

    const replay = await finish(req);
    expect(replay).toMatchObject({ replayed: true, invoiceId: first.invoiceId, whatsAppQueued: true });
    await runHeld();
    await finish(req);
    await runHeld();

    await expectArchivedOnce(v.visitId);
    expect(await stored(receiptKey(first.invoiceId))).not.toBeNull();
    expect(await auditRows(clinic.tenantId, "invoice.generate_receipt_pdf", first.invoiceId)).toHaveLength(1);
    expect(await documentsMessages(v.visitId)).toHaveLength(1);
  }, 60_000);

  it("with no replay, the signer's session check makes the archive, once; nobody else's does", async () => {
    const v = await seedVisit();
    await finish(request(v));
    crash();
    const later = Date.now() + 5 * 60_000;

    for (const other of [otherDoctor, receptionist, clinic]) await archiveMissingPrescriptionPdfs(ctxFor(other), later);
    expect(await stored(rxKey(v.visitId))).toBeNull();
    // A sign-off a moment ago is left to its own archive.
    await archiveMissingPrescriptionPdfs(ctxFor(doctor), Date.now());
    expect(await stored(rxKey(v.visitId))).toBeNull();

    expect((await archiveMissingPrescriptionPdfs(ctxFor(doctor), later)).archived).toBeGreaterThanOrEqual(1);
    await expectArchivedOnce(v.visitId);
    expect(await archiveMissingPrescriptionPdfs(ctxFor(doctor), later + 60 * 60_000)).toEqual({ archived: 0, failed: 0 });
    await expectArchivedOnce(v.visitId);
  }, 60_000);

  it("Print works at once: the signer's PDF is made on demand and archived; the late task adds nothing", async () => {
    const v = await seedVisit();
    await finish(request(v));
    held.client = doctor.client;
    const res = await getPrescriptionPdf(new Request(`http://127.0.0.1/api/visits/${v.visitId}/prescription-pdf`) as never, {
      params: Promise.resolve({ id: v.visitId }),
    } as never);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals((await stored(rxKey(v.visitId)))!)).toBe(true);
    await runHeld();
    await expectArchivedOnce(v.visitId);
  }, 60_000);

  it("Print pressed while the archive is being made: both finish, one archive", async () => {
    const v = await seedVisit();
    await finish(request(v));
    held.client = doctor.client;
    const [res] = await Promise.all([
      getPrescriptionPdf(new Request(`http://127.0.0.1/api/visits/${v.visitId}/prescription-pdf`) as never, { params: Promise.resolve({ id: v.visitId }) } as never),
      runHeld(),
    ]);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
    await expectArchivedOnce(v.visitId);
  }, 60_000);

  it("an amendment before the archive has run archives version 1 first; the late task of version 1 changes nothing on version 2", async () => {
    const v = await seedVisit();
    await finish(request(v));
    const late = held.tasks.splice(0);
    const doc = ctxFor(doctor);

    expect(await reopenVisitForAmendment(doc, v.visitId, "Synthetic correction of the dose", randomUUID())).toMatchObject({ success: true });
    const v1 = (await stored(rxKey(v.visitId, 1)))!;
    expect(v1.subarray(0, 5).toString()).toBe("%PDF-");
    // While the amendment is open the late task finds an unsealed record and stores nothing.
    await late[0]();
    expect((await stored(rxKey(v.visitId, 1)))!.equals(v1)).toBe(true);

    expect(await finalizeVisitAmendment(doc, v.visitId, randomUUID())).toMatchObject({ success: true, version: 2 });
    expect(await stored(rxKey(v.visitId, 2)), "version 2 is archived after the answer").toBeNull();
    crash();
    expect((await archiveMissingPrescriptionPdfs(doc, Date.now() + 5 * 60_000)).archived).toBeGreaterThanOrEqual(1);
    const h = await header(v.visitId);
    await expectArchivedOnce(v.visitId, 2);
    const v2 = (await stored(rxKey(v.visitId, 2)))!;
    expect(h).toMatchObject({ version: 2, pdf_storage_path: rxKey(v.visitId, 2), pdf_sha256: createHash("sha256").update(v2).digest("hex") });
    expect((await stored(rxKey(v.visitId, 1)))!.equals(v1)).toBe(true);
  }, 90_000);
});

/** The signer's real client with some of its answers replaced (a failure of one call, everything else real). */
function clientWith(over: { upload?: true; items?: true; shareAudit?: true }): SeededTenant["client"] {
  const real = doctor.client;
  const refused = { data: null, error: { message: "synthetic failure", code: "57014", statusCode: "500" } };
  return new Proxy(real, {
    get(target, key) {
      if (key === "storage" && over.upload) {
        return { from: (bucket: string) => new Proxy(target.storage.from(bucket), { get: (b, k) => (k === "upload" ? async () => refused : bound(b, k)) }) };
      }
      if (key === "from" && over.items) {
        return (table: string) => {
          if (table !== "prescription_items") return target.from(table as never);
          const failed = { select: () => failed, eq: () => failed, order: async () => refused };
          return failed;
        };
      }
      if (key === "rpc" && over.shareAudit) {
        return (fn: string, args: { p_action?: string }) =>
          fn === "log_audit" && args.p_action === "consultation.share_consolidated_whatsapp" ? Promise.resolve(refused) : target.rpc(fn as never, args as never);
      }
      return bound(target, key);
    },
  });
}
function bound<T extends object>(target: T, key: string | symbol): unknown {
  const value = Reflect.get(target, key, target) as unknown;
  return typeof value === "function" ? value.bind(target) : value;
}
const ctxWith = (over: Parameters<typeof clientWith>[0]) => ({ ...ctxFor(doctor), db: clientWith(over) });

/** The log lines written while `run` runs. */
async function linesOf(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const written: string[] = [];
  const spies = [process.stdout, process.stderr].map((stream) => vi.spyOn(stream, "write").mockImplementation((chunk) => (written.push(String(chunk)), true)));
  try {
    await run();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
  return written.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
}
const afterLines = (lines: Array<Record<string, unknown>>) => lines.filter((l) => l.event === "request.after").map((l) => [l.level, l.action, l.outcome]);

describe("the repair through the session check (GET /api/session-status)", () => {
  /** The visit was signed ten minutes ago (triggers off for this one statement: a signed visit cannot be changed otherwise). */
  const age = (visitId: string) =>
    psql(`begin; set local session_replication_role = replica; update public.visits set signed_at = now() - interval '10 minutes' where id = '${visitId}'; commit`);
  const check = async (user: SeededTenant) => {
    held.client = user.client;
    const res = await getSessionStatus();
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it("the signer's check answers first and archives after it, exactly once; a receptionist's schedules nothing", async () => {
    const v = await seedVisit();
    await finish(request(v));
    crash();
    age(v.visitId);

    expect(await check(receptionist)).toMatchObject({ status: 200, body: { accessLevel: "full" } });
    expect(held.tasks, "a receptionist archives nothing, so nothing is asked").toHaveLength(0);

    expect(await check(doctor)).toMatchObject({ status: 200, body: { accessLevel: "full" } });
    expect(held.tasks).toHaveLength(1);
    expect(await stored(rxKey(v.visitId)), "the answer did not wait for the PDF").toBeNull();
    expect(afterLines(await linesOf(runHeld))).toEqual([["info", "pwa.rx_archive_repair", "ok"]]);
    await expectArchivedOnce(v.visitId);

    await check(doctor);
    await runHeld();
    await expectArchivedOnce(v.visitId);
  }, 90_000);
});

describe("the log says what really happened", () => {
  it("documents that were made are ok; an archive or receipt that failed is an error, the doctor's answer is the same, and the repair still finds it", async () => {
    const good = await seedVisit();
    await finish(request(good));
    expect(afterLines(await linesOf(runHeld))).toEqual([["info", "billing.finish_documents", "ok"]]);

    const v = await seedVisit();
    const res = await completeAndBillConsultation(ctxWith({ upload: true }), request(v));
    expect(res).toMatchObject({ success: true, whatsAppQueued: true });
    const lines = await linesOf(runHeld);
    expect(afterLines(lines)).toEqual([["warn", "billing.finish_documents", "error"]]);
    expect(lines.map((l) => l.event)).toEqual(expect.arrayContaining(["consultation.rx_pdf_archive.failed", "billing.receipt_pdf_upload.failed"]));

    const later = Date.now() + 5 * 60_000;
    const failing = await linesOf(async () => expect((await archiveMissingPrescriptionPdfs(ctxWith({ upload: true }), later)).archived).toBe(0));
    expect(failing.map((l) => l.event)).toContain("consultation.rx_pdf_repair.still_missing");
    expect(failing.map((l) => l.event)).not.toContain("consultation.rx_pdf_repair.archived");
    // Left alone for half an hour, then tried again.
    await archiveMissingPrescriptionPdfs(ctxFor(doctor), later + 60_000);
    expect(await stored(rxKey(v.visitId))).toBeNull();
    const fixed = await linesOf(() => archiveMissingPrescriptionPdfs(ctxFor(doctor), later + 31 * 60_000));
    expect(fixed.find((l) => l.event === "consultation.rx_pdf_repair.archived")?.count).toBeGreaterThanOrEqual(1);
    await expectArchivedOnce(v.visitId);
  }, 120_000);

  it("a message that was queued is reported queued when its audit row could not be written, and the missing row is logged as an error", async () => {
    const v = await seedVisit();
    let res: Awaited<ReturnType<typeof completeAndBillConsultation>> | undefined;
    const lines = await linesOf(async () => (res = await completeAndBillConsultation(ctxWith({ shareAudit: true }), request(v))));
    expect(res).toMatchObject({ success: true, whatsAppQueued: true, whatsAppError: null });
    expect(await documentsMessages(v.visitId)).toHaveLength(1);
    expect(await auditRows(clinic.tenantId, "consultation.share_consolidated_whatsapp", v.visitId)).toHaveLength(0);
    expect(lines.filter((l) => l.event === "billing.consolidated_whatsapp.audit_missing").map((l) => l.level)).toEqual(["error"]);
    crash();
  }, 60_000);
});

describe("what is archived is complete", () => {
  it("a read that failed (the medicines) archives nothing, by the task or by Print; Print still answers; the next try archives it", async () => {
    const v = await seedVisit();
    await finish(request(v, { send_whatsapp: false }));
    crash();
    const broken = ctxWith({ items: true });
    expect(await archiveSealedPrescriptionPdf(broken, v.visitId)).toBe("failed");
    const served = await resolvePrescriptionPdf(broken, (await loadPrescriptionPdfSource(broken, v.visitId))!);
    expect(served).toMatchObject({ regenerated: true, storagePath: null });
    expect(await stored(rxKey(v.visitId))).toBeNull();
    expect((await header(v.visitId)).pdf_sha256).toBeNull();

    expect(await archiveSealedPrescriptionPdf(ctxFor(doctor), v.visitId)).toBe("archived");
    expect(await archiveSealedPrescriptionPdf(ctxFor(doctor), v.visitId)).toBe("not_needed");
    await expectArchivedOnce(v.visitId);
  }, 60_000);

  it("the diagnoses, the follow-up and the lines are read only after the visit and its header have answered", async () => {
    const v = await seedVisit();
    await finish(request(v, { send_whatsapp: false }));
    crash();
    const real = doctor.client;
    const answered: string[] = [];
    const askedAfter = new Map<string, string[]>();
    const watched = new Proxy(real, {
      get(target, key) {
        if (key !== "from") return bound(target, key);
        return (table: string) => {
          askedAfter.set(table, [...answered]);
          const watch = <T extends object>(q: T): T =>
            new Proxy(q, {
              get(b, k) {
                const value = Reflect.get(b, k, b) as unknown;
                if (typeof value !== "function") return value;
                if (k === "then") return (ok: (x: unknown) => unknown, no: (e: unknown) => unknown) => (value as typeof Promise.prototype.then).call(b, (x) => (answered.push(table), ok(x)), no);
                return (...args: unknown[]) => {
                  const out = (value as (...a: unknown[]) => unknown).apply(b, args);
                  return typeof out === "object" && out !== null ? watch(out) : out;
                };
              },
            });
          return watch(target.from(table as never));
        };
      },
    });
    const source = await loadPrescriptionPdfSource({ ...ctxFor(doctor), db: watched }, v.visitId);
    expect(source?.complete).toBe(true);
    for (const table of ["consultation_diagnoses", "follow_ups", "prescription_items"]) {
      expect(askedAfter.get(table), table).toEqual(expect.arrayContaining(["visits", "prescriptions"]));
    }
  }, 60_000);
});

/**
 * V2-10 10-04 (D-2, D-3, D-5; migration 000143; threat T-10-02 money out above money in): cancel, refund and void through the real services on the caller's
 * own JWT client (`ctxFor`), as in a request.
 * - the catalog of each command and private step (DEFINER, pinned settings, EXECUTE for authenticated only, a required p_client_request_id);
 * - concurrency: 20 parallel refunds of ₹100 on a ₹1,000 paid bill → exactly 10 succeed, the other 10 are REFUND_EXCEEDS_PAID with the fixed text, and the
 *   refunds total exactly what was paid (the cap is read under the invoice lock);
 * - the services: the owner refunds (the answer the sheet applies, the audit row, a scalar-only stored result), the receptionist is refused before the
 *   database (FORBIDDEN, the fixed text) and cancels an unpaid bill; a stale version is ROW_CHANGED; void refunds only what is held and the visit is billed
 *   again (the drawer reads no live bill); the receipt lists the refund and says VOID;
 * - the TypeScript money twin (`invoiceMoney`) equals `private.invoice_balance` on the same rows.
 * Rows are seeded and read back with the service-role client. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BILLING_REFUND_FORBIDDEN_MESSAGE,
  cancelInvoice,
  getInvoiceSheet,
  getVisitBillingDetails,
  INVOICE_CORRECTION_MESSAGES,
  refundPayment,
  voidInvoice,
} from "@/features/billing/service";
import { compileAndArchiveReceiptPdf } from "@/features/billing/pdf/generator";
import { invoiceMoney } from "@/features/billing/invoice-money";
import { ROW_CHANGED_MESSAGE } from "@/lib/errors/row-changed";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { insertReturningId, type TestDb } from "../helpers/db";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { expectCommandCatalog } from "../helpers/command-catalog";
import { auditRows, expectDataOnlyStoredResult } from "../helpers/billing-commands";
import { pdfText } from "../helpers/pdf-text";
import { psql } from "../helpers/sql";

let admin: TestDb;
let owner: SeededTenant;
let receptionist: SeededTenant;
let doctor: SeededTenant;
let other: SeededTenant;

/** A completed visit with an issued bill of `total` (one line) and `paid` collected in cash (status paid when it covers the total). */
async function seedBill(total: number, paid = 0): Promise<{ invoiceId: string; visitId: string }> {
  const patientId = await insertReturningId(admin, "patients", {
    tenant_id: owner.tenantId,
    full_name: "Synthetic Refund Patient",
    phone: "+919000014303",
    created_by: owner.userId,
  });
  const visitId = await insertReturningId(admin, "visits", {
    tenant_id: owner.tenantId,
    patient_id: patientId,
    doctor_id: doctor.userId,
    origin_type: "walk_in",
    status: "completed",
    created_by: owner.userId,
  });
  const invoiceId = await insertReturningId(admin, "invoices", {
    tenant_id: owner.tenantId,
    visit_id: visitId,
    patient_id: patientId,
    invoice_number: `REFUND-${randomUUID()}`,
    subtotal: total,
    total_amount: total,
    status: "issued",
  });
  const items = await admin
    .from("invoice_items")
    .insert({ tenant_id: owner.tenantId, invoice_id: invoiceId, item_type: "consultation", description: "Synthetic consultation fee", unit_price: total, quantity: 1, total_price: total });
  if (items.error) throw new Error(items.error.message);
  if (paid > 0) {
    const pay = await admin.from("payments").insert({ tenant_id: owner.tenantId, invoice_id: invoiceId, amount: paid, payment_method: "cash", recorded_by: receptionist.userId });
    if (pay.error) throw new Error(pay.error.message);
    if (paid >= total) {
      const up = await admin.from("invoices").update({ status: "paid" }).eq("id", invoiceId);
      if (up.error) throw new Error(up.error.message);
    }
  }
  return { invoiceId, visitId };
}

async function header(invoiceId: string) {
  const { data, error } = await admin.from("invoices").select("status, total_amount, row_version").eq("id", invoiceId).single();
  if (error || !data) throw new Error(`invoice read: ${error?.message}`);
  return { status: data.status as string, total: Number(data.total_amount), version: Number(data.row_version) };
}

async function refundsOf(invoiceId: string) {
  const { data, error } = await admin.from("invoice_refunds").select("amount, payment_method, reason, kind, recorded_by").eq("invoice_id", invoiceId).order("recorded_at");
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({ ...r, amount: Number(r.amount) }));
}

/** private.invoice_balance as the local superuser: paid, refunded, net, balance. */
function sqlBalance(invoiceId: string): number[] {
  if (!/^[0-9a-f-]{36}$/.test(invoiceId)) throw new Error("bad id");
  return psql(`select paid_total || '|' || refunded_total || '|' || net_paid || '|' || balance_due from private.invoice_balance('${invoiceId}')`)[0].split("|").map(Number);
}

beforeAll(async () => {
  admin = getAdminClient();
  owner = await seedTenantWithOwner("CI Refund Clinic");
  receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  other = await seedTenantWithOwner("CI Refund Other Clinic");
});

describe("cancel, refund, void: catalog", () => {
  it.each([
    "public.cancel_invoice(uuid, uuid, text, uuid, bigint)",
    "public.refund_payment(uuid, uuid, numeric, text, text, uuid, bigint)",
    "public.void_invoice(uuid, uuid, text, text, uuid, bigint)",
  ])("%s is DEFINER with the pinned settings, EXECUTE for authenticated only, and a required p_client_request_id", (signature) => {
    expectCommandCatalog({ signature, definer: true });
  });

  it.each([
    "private.invoice_correction_open(uuid, uuid, bigint)",
    "private.invoice_correction_result(uuid, uuid)",
    "private.step_record_refund(uuid, uuid, numeric, text, text, text, uuid)",
  ])("%s has no API grant", (signature) => {
    expectCommandCatalog({ signature, definer: true, noApiGrant: true, command: false });
  });
});

describe("refunds: concurrency (T-10-02)", () => {
  it("20 parallel refunds of ₹100 on a ₹1,000 paid bill: exactly 10 succeed, 10 are REFUND_EXCEEDS_PAID, and the refunds total ₹1,000", { timeout: 60_000 }, async () => {
    const { invoiceId } = await seedBill(1000, 1000);
    const ctx = ctxFor(owner);
    // 10-06 (L-3): the version is required, so each of the 20 desks reads the bill's version and sends it, and reads it again after a ROW_CHANGED (another
    // refund landed first): the contention is on the cap under the invoice lock, as before.
    const refundUntilAnswered = async () => {
      for (let attempt = 0; attempt < 60; attempt++) {
        const r = await refundPayment(ctx, { invoice_id: invoiceId, amount: 100, payment_method: "cash", reason: "duplicate", client_request_id: randomUUID(), expected_version: (await header(invoiceId)).version });
        if (r.ok || r.error.reason !== "ROW_CHANGED") return r;
      }
      throw new Error("a refund was refused ROW_CHANGED 60 times");
    };
    const results = await Promise.all(Array.from({ length: 20 }, () => refundUntilAnswered()));
    const ok = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(ok).toHaveLength(10);
    for (const r of refused) {
      expect(r).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "REFUND_EXCEEDS_PAID", message: INVOICE_CORRECTION_MESSAGES.REFUND_EXCEEDS_PAID } });
    }
    const rows = await refundsOf(invoiceId);
    expect(rows).toHaveLength(10);
    expect(rows.reduce((sum, r) => sum + r.amount, 0)).toBe(1000);
    expect(sqlBalance(invoiceId)).toEqual([1000, 1000, 0, 1000]);
    expect((await header(invoiceId)).status).toBe("issued");
  });
});

describe("cancel, refund, void: through the services", () => {
  it("refund: the owner's answer (money, status, version), one audit row, a scalar-only stored result; the receptionist is refused with the fixed text", async () => {
    const { invoiceId } = await seedBill(650, 650);
    const before = await header(invoiceId);
    const byDesk = await refundPayment(ctxFor(receptionist), {
      invoice_id: invoiceId, amount: 200, payment_method: "cash", reason: "billing_error", client_request_id: randomUUID(), expected_version: before.version,
    });
    expect(byDesk).toMatchObject({ ok: false, error: { code: "FORBIDDEN", message: BILLING_REFUND_FORBIDDEN_MESSAGE } });
    const byDoctor = await voidInvoice(ctxFor(doctor), { invoice_id: invoiceId, reason: "billing_error", payment_method: "cash", client_request_id: randomUUID(), expected_version: before.version });
    expect(byDoctor).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    // 10-06 (L-2): the bill was paid in cash; a UPI refund is refused with its fixed text and writes nothing.
    const byUpi = await refundPayment(ctxFor(owner), {
      invoice_id: invoiceId, amount: 200, payment_method: "upi", reason: "billing_error", client_request_id: randomUUID(), expected_version: before.version,
    });
    expect(byUpi).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "REFUND_METHOD_EXCEEDS_COLLECTED", message: INVOICE_CORRECTION_MESSAGES.REFUND_METHOD_EXCEEDS_COLLECTED } });
    expect(await refundsOf(invoiceId)).toEqual([]);

    const requestId = randomUUID();
    const res = await refundPayment(ctxFor(owner), {
      invoice_id: invoiceId, amount: 200, payment_method: "cash", reason: "billing_error", client_request_id: requestId, expected_version: before.version,
    });
    expect(res).toMatchObject({
      ok: true,
      value: { invoiceId, status: "issued", totalAmount: 650, paidTotal: 650, refundedTotal: 200, netPaid: 450, balanceDue: 200, rowVersion: before.version + 1, refundAmount: 200, replayed: false },
    });
    if (!res.ok) throw new Error("unreachable");
    expect(res.value.versions?.billing).toEqual(expect.any(Number));
    expect(await refundsOf(invoiceId)).toEqual([{ amount: 200, payment_method: "cash", reason: "billing_error", kind: "refund", recorded_by: owner.userId }]);
    expect(await auditRows(owner.tenantId, "invoice.refund", invoiceId)).toEqual([
      expect.objectContaining({ actor_id: owner.userId, actor_role: "owner", metadata: expect.objectContaining({ amount: 200, reason: "billing_error", refund_id: res.value.refundId }) }),
    ]);
    expectDataOnlyStoredResult(owner.tenantId, requestId);

    // The sheet's read and the drawer's bill agree with the command (the one money rule).
    const sheet = await getInvoiceSheet(ctxFor(receptionist), invoiceId);
    expect(sheet).toMatchObject({ ok: true, value: { invoice: { status: "issued", paidPaise: 65000, refundedPaise: 20000, netPaidPaise: 45000, balancePaise: 20000 }, refunds: [{ amountPaise: 20000, method: "cash", reason: "billing_error", kind: "refund" }] } });
    const { visitId } = await admin.from("invoices").select("visit_id").eq("id", invoiceId).single().then((r) => ({ visitId: r.data!.visit_id as string }));
    expect(await getVisitBillingDetails(ctxFor(receptionist), visitId)).toMatchObject({ success: true, totalPaid: 450, balanceDue: 200 });

    // The receipt lists the refund.
    const receipt = await compileAndArchiveReceiptPdf(ctxFor(owner), invoiceId);
    const text = pdfText(receipt!.buffer);
    expect(text).toContain("REFUND DETAILS");
    // V2-10 10-05: ₹ and the U+2212 minus in the embedded font.
    expect(text).toMatch(/Refund\s+Cash[\s\S]*?−₹200/);
    expect(text).toContain("BALANCE DUE");
  });

  it("a stale version is ROW_CHANGED with the fixed text: no refund row, no audit row", async () => {
    const { invoiceId } = await seedBill(400, 400);
    const stale = (await header(invoiceId)).version;
    expect(await refundPayment(ctxFor(owner), { invoice_id: invoiceId, amount: 50, payment_method: "cash", reason: "other", client_request_id: randomUUID(), expected_version: stale })).toMatchObject({ ok: true });
    const res = await refundPayment(ctxFor(owner), { invoice_id: invoiceId, amount: 50, payment_method: "cash", reason: "other", client_request_id: randomUUID(), expected_version: stale });
    expect(res).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "ROW_CHANGED", message: ROW_CHANGED_MESSAGE } });
    expect(await refundsOf(invoiceId)).toHaveLength(1);
    expect(await auditRows(owner.tenantId, "invoice.refund", invoiceId)).toHaveLength(1);
  });

  it("cancel: the receptionist cancels an unpaid bill; a bill with money held is refused with the fixed text; another clinic does not find it", async () => {
    const unpaid = await seedBill(300);
    const held = await seedBill(300, 100);
    const v = (await header(unpaid.invoiceId)).version;
    const res = await cancelInvoice(ctxFor(receptionist), { invoice_id: unpaid.invoiceId, reason: "duplicate", client_request_id: randomUUID(), expected_version: v });
    expect(res).toMatchObject({ ok: true, value: { status: "cancelled", balanceDue: 0, rowVersion: v + 1 } });
    expect(await auditRows(owner.tenantId, "invoice.cancel", unpaid.invoiceId)).toEqual([
      expect.objectContaining({ actor_role: "receptionist", metadata: expect.objectContaining({ reason: "duplicate", new_status: "cancelled" }) }),
    ]);
    const refused = await cancelInvoice(ctxFor(receptionist), { invoice_id: held.invoiceId, reason: "duplicate", client_request_id: randomUUID(), expected_version: (await header(held.invoiceId)).version });
    expect(refused).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "INVOICE_HAS_PAYMENTS", message: INVOICE_CORRECTION_MESSAGES.INVOICE_HAS_PAYMENTS } });
    const byOther = await cancelInvoice(ctxFor(other), { invoice_id: held.invoiceId, reason: "duplicate", client_request_id: randomUUID() });
    expect(byOther).toMatchObject({ ok: false, error: { code: "NOT_FOUND", message: INVOICE_CORRECTION_MESSAGES.INVOICE_NOT_FOUND } });
    expect((await header(held.invoiceId)).status).toBe("issued");
    // The visit is billed again: the drawer reads no live bill (it starts a new one from the clinic fee).
    expect(await getVisitBillingDetails(ctxFor(receptionist), unpaid.visitId)).toMatchObject({ success: true, invoice: null });
  });

  it("void: a partly refunded bill refunds only the rest, the bill is void, the receipt says VOID and the visit is billed again", async () => {
    const { invoiceId, visitId } = await seedBill(650, 650);
    const ctx = ctxFor(owner);
    const r1 = await refundPayment(ctx, { invoice_id: invoiceId, amount: 150, payment_method: "cash", reason: "billing_error", client_request_id: randomUUID(), expected_version: (await header(invoiceId)).version });
    expect(r1).toMatchObject({ ok: true, value: { netPaid: 500 } });
    // 10-06 (L-2): the method given is ignored: the ₹500 still held was collected in cash and goes back in cash (before: a card row; a missing method
    // was METHOD_INVALID).
    const res = await voidInvoice(ctx, { invoice_id: invoiceId, reason: "duplicate", payment_method: "card", client_request_id: randomUUID(), expected_version: (await header(invoiceId)).version });
    expect(res).toMatchObject({ ok: true, value: { status: "void", refundAmount: 500, refundedTotal: 650, netPaid: 0, balanceDue: 0 } });
    expect((await refundsOf(invoiceId)).map((r) => `${r.amount}:${r.kind}:${r.payment_method}`)).toEqual(["150:refund:cash", "500:void:cash"]);
    const text = pdfText((await compileAndArchiveReceiptPdf(ctx, invoiceId))!.buffer);
    expect(text).toContain("VOID");
    expect(text).toMatch(/Void refund\s+Cash[\s\S]*?−₹500/);
    expect(await getVisitBillingDetails(ctxFor(receptionist), visitId)).toMatchObject({ success: true, invoice: null });
    const again = await refundPayment(ctx, { invoice_id: invoiceId, amount: 1, payment_method: "cash", reason: "other", client_request_id: randomUUID(), expected_version: (await header(invoiceId)).version });
    expect(again).toMatchObject({ ok: false, error: { reason: "INVOICE_NOT_REFUNDABLE", message: INVOICE_CORRECTION_MESSAGES.INVOICE_NOT_REFUNDABLE } });
  });
});

describe("the TypeScript money twin", () => {
  it("invoiceMoney equals private.invoice_balance on the same rows (paid, partly refunded, void)", async () => {
    const cases = [await seedBill(999.99, 500.5), await seedBill(1250, 1250), await seedBill(300, 300)];
    expect(await refundPayment(ctxFor(owner), { invoice_id: cases[1].invoiceId, amount: 333.33, payment_method: "cash", reason: "other", client_request_id: randomUUID(), expected_version: (await header(cases[1].invoiceId)).version })).toMatchObject({ ok: true });
    expect(await voidInvoice(ctxFor(owner), { invoice_id: cases[2].invoiceId, reason: "other", payment_method: "cash", client_request_id: randomUUID(), expected_version: (await header(cases[2].invoiceId)).version })).toMatchObject({ ok: true });
    for (const { invoiceId } of cases) {
      const [{ data: inv }, { data: pays }, { data: refs }] = await Promise.all([
        admin.from("invoices").select("total_amount, status").eq("id", invoiceId).single(),
        admin.from("payments").select("amount").eq("invoice_id", invoiceId),
        admin.from("invoice_refunds").select("amount").eq("invoice_id", invoiceId),
      ]);
      const ts = invoiceMoney(inv!.total_amount, pays ?? [], refs ?? [], inv!.status);
      expect([ts.paidTotal, ts.refundedTotal, ts.netPaid, ts.balanceDue], invoiceId).toEqual(sqlBalance(invoiceId));
    }
  });
});

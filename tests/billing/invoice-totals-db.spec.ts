/**
 * V2-05 05-11b, M-INVOICE billing part (05a review IND M2, RLS L-1, IND Info 3; migration 000072), through the same
 * paths an attacker and the app use: the user's own supabase-js client (PostgREST with the user's JWT) and the real
 * billing services with that client (`ctxFor`).
 *
 * Before 000072 the doctor of a visit could PATCH its invoice to `paid` (or zero its total) through the Data API with no
 * payment, audit or outbox row, and a collector could POST a payment row directly, bypassing record_payment. Now no
 * member updates invoices or inserts payments; the services' charge edits still move the totals and the status
 * (computed in the database), and paying still works through record_payment. 05-11d (N-3, migration 000075): line
 * totals are computed, a paid invoice's items are locked, and a bill with payments is never lowered to the amount
 * collected, so only record_payment settles an invoice. V2-10 10-03 (migration 000142, D-4): no member writes invoice_items at all; charges change
 * only through the line commands, and not once any payment exists (INVOICE_LOCKED). Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addInvoiceItem, INVOICE_LOCKED_MESSAGE, recordPayment, removeInvoiceItem } from "@/features/billing/service";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { insertReturningId, type TestDb } from "../helpers/db";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

let admin: TestDb;
let owner: SeededTenant;
let doctor: SeededTenant;
let receptionist: SeededTenant;

async function seedBilledVisit(total: number): Promise<{ invoiceId: string; itemId: string }> {
  const patientId = await insertReturningId(admin, "patients", {
    tenant_id: owner.tenantId,
    full_name: "Synthetic Totals Patient",
    phone: "+919000000831",
    created_by: owner.userId,
  });
  const visitId = await insertReturningId(admin, "visits", {
    tenant_id: owner.tenantId,
    patient_id: patientId,
    doctor_id: doctor.userId,
    origin_type: "walk_in",
    created_by: owner.userId,
  });
  const invoiceId = await insertReturningId(admin, "invoices", {
    tenant_id: owner.tenantId,
    visit_id: visitId,
    patient_id: patientId,
    invoice_number: `TOT-${randomUUID()}`,
    status: "issued",
  });
  const itemId = await insertReturningId(admin, "invoice_items", {
    tenant_id: owner.tenantId,
    invoice_id: invoiceId,
    item_type: "consultation",
    description: "Synthetic consultation fee",
    unit_price: total,
    quantity: 1,
    total_price: total,
  });
  return { invoiceId, itemId };
}

async function invoiceState(invoiceId: string): Promise<string> {
  const { data, error } = await admin.from("invoices").select("subtotal, total_amount, status").eq("id", invoiceId).single();
  if (error || !data) throw new Error(`invoice read: ${error?.message}`);
  return `${Number(data.subtotal)}/${Number(data.total_amount)}/${data.status}`;
}

async function paymentCount(invoiceId: string): Promise<number> {
  const { count, error } = await admin
    .from("payments")
    .select("id", { count: "exact", head: true })
    .eq("invoice_id", invoiceId);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

beforeAll(async () => {
  admin = getAdminClient();
  owner = await seedTenantWithOwner("Synthetic Invoice Totals Clinic");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
});

describe("M-INVOICE: invoices and payments are not writable through the Data API", () => {
  it("the visit's doctor cannot mark its invoice paid or zero it (the reviewer's PATCH)", async () => {
    const { invoiceId } = await seedBilledVisit(500);
    const { data, error } = await doctor.client
      .from("invoices")
      .update({ status: "paid", total_amount: 0 })
      .eq("id", invoiceId)
      .select("id");
    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");
  });

  it("a collector cannot change an invoice directly either", async () => {
    const { invoiceId } = await seedBilledVisit(500);
    const { error } = await receptionist.client.from("invoices").update({ discount: 500 }).eq("id", invoiceId);
    expect(error?.code).toBe("42501");
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");
  });

  it("a collector cannot insert a payment row directly (record_payment only)", async () => {
    const { invoiceId } = await seedBilledVisit(500);
    const { error } = await receptionist.client.from("payments").insert({
      tenant_id: owner.tenantId,
      invoice_id: invoiceId,
      amount: 500,
      payment_method: "cash",
    });
    expect(error?.code).toBe("42501");
    expect(await paymentCount(invoiceId)).toBe(0);
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");
  });

  // V2-07 07-04a (000099, the 07-04 contract): no API role inserts an invoice header at all any more (the definer step of
  // create_invoice / collect_payment / complete_and_bill does), so a doctor cannot create one already paid either.
  it("an invoice cannot be created through the Data API, paid or not (Sign & Bill goes through complete_and_bill)", async () => {
    const patientId = await insertReturningId(admin, "patients", {
      tenant_id: owner.tenantId,
      full_name: "Synthetic Totals Patient",
      phone: "+919000000832",
      created_by: owner.userId,
    });
    const visitId = await insertReturningId(admin, "visits", {
      tenant_id: owner.tenantId,
      patient_id: patientId,
      doctor_id: doctor.userId,
      origin_type: "walk_in",
      created_by: owner.userId,
    });
    const { error } = await doctor.client.from("invoices").insert({
      tenant_id: owner.tenantId,
      visit_id: visitId,
      patient_id: patientId,
      invoice_number: `TOT-${randomUUID()}`,
      subtotal: 500,
      total_amount: 0,
      status: "paid",
    });
    expect(error).toMatchObject({ code: "42501", message: "permission denied for table invoices" });
    const unpaid = await doctor.client.from("invoices").insert({
      tenant_id: owner.tenantId,
      visit_id: visitId,
      patient_id: patientId,
      invoice_number: `TOT-${randomUUID()}`,
      subtotal: 500,
      total_amount: 500,
      status: "issued",
    });
    expect(unpaid.error).toMatchObject({ code: "42501", message: "permission denied for table invoices" });
    const { count } = await admin.from("invoices").select("id", { count: "exact", head: true }).eq("visit_id", visitId);
    expect(count).toBe(0);
  });
});

describe("N-3 (05-11d) / 10-03: a doctor cannot settle or zero an invoice through its items (PostgREST, the re-verifier's probes)", () => {
  it("MI5: after a part payment, the doctor's item edit is refused (no item write since 000142); the invoice is not paid", async () => {
    const { invoiceId, itemId } = await seedBilledVisit(500);
    expect(
      await recordPayment(ctxFor(receptionist), { invoice_id: invoiceId, amount: 100, payment_method: "cash" })
    ).toMatchObject({ success: true, status: "issued" });
    const { data, error } = await doctor.client
      .from("invoice_items")
      .update({ unit_price: 100, total_price: 100 })
      .eq("id", itemId)
      .select("id");
    expect(data).toBeNull();
    expect(error).toMatchObject({ code: "42501", message: "permission denied for table invoice_items" });
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");
  });

  it("MI6/MI7: neither the doctor nor a collector inserts a line directly (a negative charge or a typed total never reaches the table)", async () => {
    const { invoiceId } = await seedBilledVisit(500);
    for (const member of [doctor, receptionist]) {
      const { error } = await member.client.from("invoice_items").insert({
        tenant_id: owner.tenantId,
        invoice_id: invoiceId,
        item_type: "other",
        description: "Synthetic credit",
        unit_price: -500,
        quantity: 1,
        total_price: -500,
      });
      expect(error).toMatchObject({ code: "42501", message: "permission denied for table invoice_items" });
    }
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");
  });
});

async function versionOf(invoiceId: string): Promise<number> {
  const { data, error } = await admin.from("invoices").select("row_version").eq("id", invoiceId).single();
  if (error || !data) throw new Error(`invoice version read: ${error?.message}`);
  return Number(data.row_version);
}

describe("M-INVOICE: the app's billing paths still work", () => {
  it("adding a charge moves the totals (the command); paying goes through record_payment; a paid invoice is locked", async () => {
    const { invoiceId } = await seedBilledVisit(500);
    const ctx = ctxFor(receptionist);

    const added = await addInvoiceItem(ctx, {
      invoice_id: invoiceId,
      item_type: "procedure",
      description: "Synthetic dressing",
      unit_price: 150,
      quantity: 2,
      client_request_id: randomUUID(),
      expected_version: await versionOf(invoiceId),
    });
    expect(added).toMatchObject({ ok: true, value: { subtotal: 800, totalAmount: 800, itemsCount: 2, status: "issued" } });
    expect(await invoiceState(invoiceId)).toBe("800/800/issued");

    const paid = await recordPayment(ctx, { invoice_id: invoiceId, amount: 800, payment_method: "upi" });
    expect(paid).toMatchObject({ success: true, status: "paid", totalPaid: 800, balanceDue: 0 });
    expect(await invoiceState(invoiceId)).toBe("800/800/paid");

    const extra = await addInvoiceItem(ctx, {
      invoice_id: invoiceId,
      item_type: "other",
      description: "Synthetic extra",
      unit_price: 100,
      quantity: 1,
      client_request_id: randomUUID(),
      expected_version: await versionOf(invoiceId),
    });
    expect(extra).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "INVOICE_LOCKED", message: INVOICE_LOCKED_MESSAGE } });
    expect(await invoiceState(invoiceId)).toBe("800/800/paid");
    expect(await paymentCount(invoiceId)).toBe(1);
  });

  it("checkout with an advance (D-4): after a part payment no charge is added or removed, then the rest is collected", async () => {
    const { invoiceId, itemId } = await seedBilledVisit(500);
    const ctx = ctxFor(receptionist);

    const advance = await recordPayment(ctx, { invoice_id: invoiceId, amount: 200, payment_method: "cash" });
    expect(advance).toMatchObject({ success: true, status: "issued", totalPaid: 200, balanceDue: 300 });

    const dressing = await addInvoiceItem(ctx, {
      invoice_id: invoiceId,
      item_type: "procedure",
      description: "Synthetic dressing",
      unit_price: 150,
      quantity: 1,
      client_request_id: randomUUID(),
      expected_version: await versionOf(invoiceId),
    });
    expect(dressing).toMatchObject({ ok: false, error: { reason: "INVOICE_LOCKED" } });
    const removed = await removeInvoiceItem(ctx, {
      invoice_id: invoiceId,
      item_id: itemId,
      client_request_id: randomUUID(),
      expected_version: await versionOf(invoiceId),
    });
    expect(removed).toMatchObject({ ok: false, error: { reason: "INVOICE_LOCKED" } });
    expect(await invoiceState(invoiceId)).toBe("500/500/issued");

    const rest = await recordPayment(ctx, { invoice_id: invoiceId, amount: 300, payment_method: "upi" });
    expect(rest).toMatchObject({ success: true, status: "paid", totalPaid: 500, balanceDue: 0 });
    expect(await invoiceState(invoiceId)).toBe("500/500/paid");
  });

  it("a doctor's recordPayment is still refused (billing:collect), and nothing is written", async () => {
    const { invoiceId } = await seedBilledVisit(300);
    const res = await recordPayment(ctxFor(doctor), { invoice_id: invoiceId, amount: 300, payment_method: "cash" });
    expect(res.success).toBe(false);
    expect(await paymentCount(invoiceId)).toBe(0);
    expect(await invoiceState(invoiceId)).toBe("300/300/issued");
  });
});

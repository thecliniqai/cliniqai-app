/**
 * V2-10 10-03 (D-4; migration 000142): the invoice line commands through the real services on the caller's own JWT client (`ctxFor`), as in a request.
 * The catalog of each command (DEFINER, pinned settings, EXECUTE for authenticated only, a required p_client_request_id, p_expected_version last); a line
 * added with the answer the drawer applies (header, version, line); the stored result holds scalars only (000099 F-5); a stale version is refused with the
 * fixed text and nothing written; the same request id replays the stored answer; a bill with a payment is INVOICE_LOCKED with the fixed text; F-2: a
 * change that would leave the discount above the charges is DISCOUNT_EXCEEDS_SUBTOTAL, never a 23514; the doctor is refused; another clinic is not found.
 * Rows are seeded and read back with the service-role client. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  addInvoiceItem,
  INVOICE_LINE_MESSAGES,
  INVOICE_LOCKED_MESSAGE,
  recordPayment,
  removeInvoiceItem,
  setInvoiceDiscount,
  updateInvoiceItem,
} from "@/features/billing/service";
import { ROW_CHANGED_MESSAGE } from "@/lib/errors/row-changed";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { insertReturningId, type TestDb } from "../helpers/db";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { expectCommandCatalog } from "../helpers/command-catalog";
import { auditRows, expectDataOnlyStoredResult } from "../helpers/billing-commands";

let admin: TestDb;
let owner: SeededTenant;
let doctor: SeededTenant;
let receptionist: SeededTenant;
let other: SeededTenant;

async function seedBill(lines: number[], discount = 0): Promise<{ invoiceId: string; itemIds: string[] }> {
  const patientId = await insertReturningId(admin, "patients", {
    tenant_id: owner.tenantId,
    full_name: "Synthetic Line Patient",
    phone: "+919000014203",
    created_by: owner.userId,
  });
  const visitId = await insertReturningId(admin, "visits", {
    tenant_id: owner.tenantId,
    patient_id: patientId,
    doctor_id: doctor.userId,
    origin_type: "walk_in",
    created_by: owner.userId,
  });
  const subtotal = lines.reduce((a, b) => a + b, 0);
  const invoiceId = await insertReturningId(admin, "invoices", {
    tenant_id: owner.tenantId,
    visit_id: visitId,
    patient_id: patientId,
    invoice_number: `LINES-${randomUUID()}`,
    subtotal,
    discount,
    total_amount: subtotal - discount,
    status: "issued",
  });
  // One statement: the totals trigger runs after all lines are in (a discount above the first line alone would break the 000140 CHECK).
  const { data: rows, error } = await admin
    .from("invoice_items")
    .insert(lines.map((price) => ({ tenant_id: owner.tenantId, invoice_id: invoiceId, item_type: "consultation", description: "Synthetic consultation fee", unit_price: price, quantity: 1, total_price: price })))
    .select("id, unit_price")
    .order("unit_price", { ascending: false });
  if (error || !rows) throw new Error(`seed invoice_items failed: ${error?.message}`);
  const itemIds = rows.map((r) => r.id as string);
  return { invoiceId, itemIds };
}

async function header(invoiceId: string) {
  const { data, error } = await admin.from("invoices").select("subtotal, discount, total_amount, status, row_version").eq("id", invoiceId).single();
  if (error || !data) throw new Error(`invoice read: ${error?.message}`);
  return { subtotal: Number(data.subtotal), discount: Number(data.discount), total: Number(data.total_amount), status: data.status, version: Number(data.row_version) };
}

async function lineCount(invoiceId: string): Promise<number> {
  const { count, error } = await admin.from("invoice_items").select("id", { count: "exact", head: true }).eq("invoice_id", invoiceId);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

beforeAll(async () => {
  admin = getAdminClient();
  owner = await seedTenantWithOwner("CI Invoice Lines Clinic");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  other = await seedTenantWithOwner("CI Invoice Lines Other Clinic");
});

describe("invoice line commands: catalog", () => {
  it.each([
    "public.add_invoice_item(uuid, uuid, jsonb, uuid, bigint)",
    "public.update_invoice_item(uuid, uuid, uuid, jsonb, uuid, bigint)",
    "public.remove_invoice_item(uuid, uuid, uuid, uuid, bigint)",
    "public.set_invoice_discount(uuid, uuid, numeric, uuid, bigint)",
  ])("%s is DEFINER with the pinned settings, EXECUTE for authenticated only, and a required p_client_request_id", (signature) => {
    expectCommandCatalog({ signature, definer: true });
  });

  it.each(["private.invoice_lines_open(uuid, uuid, bigint)", "private.invoice_lines_result(uuid, uuid)"])("%s has no API grant", (signature) => {
    expectCommandCatalog({ signature, definer: true, noApiGrant: true, command: false });
  });
});

describe("invoice line commands: through the services", () => {
  it("add: one line, the header and version the drawer applies, an audit row as the receptionist, a scalar-only stored result", async () => {
    const { invoiceId } = await seedBill([500]);
    const before = await header(invoiceId);
    const requestId = randomUUID();
    const res = await addInvoiceItem(ctxFor(receptionist), {
      invoice_id: invoiceId,
      description: "Synthetic nebulization",
      unit_price: 199.5,
      quantity: 2,
      client_request_id: requestId,
      expected_version: before.version,
    });
    expect(res).toMatchObject({
      ok: true,
      value: {
        invoiceId,
        status: "issued",
        subtotal: 899,
        totalAmount: 899,
        balanceDue: 899,
        itemsCount: 2,
        rowVersion: before.version + 1,
        item: { itemType: "procedure", unitPrice: 199.5, quantity: 2, totalPrice: 399 },
        replayed: false,
      },
    });
    if (!res.ok) throw new Error("unreachable");
    expect(res.value.versions?.billing).toEqual(expect.any(Number));
    expect(await header(invoiceId)).toMatchObject({ subtotal: 899, total: 899, version: before.version + 1 });
    const audit = await auditRows(owner.tenantId, "invoice.item_add", invoiceId);
    expect(audit).toEqual([
      expect.objectContaining({ actor_id: receptionist.userId, actor_role: "receptionist", metadata: expect.objectContaining({ item_id: res.value.item?.id, line_total: 399 }) }),
    ]);
    const stored = expectDataOnlyStoredResult(owner.tenantId, requestId);
    expect(stored).not.toHaveProperty("description");

    // The same request id with the (now stale) version replays the stored answer and writes nothing.
    const replay = await addInvoiceItem(ctxFor(receptionist), {
      invoice_id: invoiceId,
      description: "Synthetic nebulization",
      unit_price: 199.5,
      quantity: 2,
      client_request_id: requestId,
      expected_version: before.version,
    });
    expect(replay).toMatchObject({ ok: true, value: { replayed: true, rowVersion: before.version + 1, item: { id: res.value.item?.id } } });
    expect(await lineCount(invoiceId)).toBe(2);
  });

  it("a stale version is refused with the fixed text: no line, no audit row, the version unchanged", async () => {
    const { invoiceId, itemIds } = await seedBill([500, 200]);
    // Another device changed the bill (its discount) after this screen read version `stale`.
    const stale = (await header(invoiceId)).version;
    expect(await setInvoiceDiscount(ctxFor(owner), { invoice_id: invoiceId, discount: 20, client_request_id: randomUUID(), expected_version: stale })).toMatchObject({ ok: true });
    const before = await header(invoiceId);
    const add = await addInvoiceItem(ctxFor(receptionist), { invoice_id: invoiceId, description: "Synthetic stale", unit_price: 10, client_request_id: randomUUID(), expected_version: stale });
    const remove = await removeInvoiceItem(ctxFor(receptionist), { invoice_id: invoiceId, item_id: itemIds[1], client_request_id: randomUUID(), expected_version: stale });
    for (const r of [add, remove]) expect(r).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "ROW_CHANGED", message: ROW_CHANGED_MESSAGE } });
    expect(await lineCount(invoiceId)).toBe(2);
    expect(await header(invoiceId)).toEqual(before);
    expect(await auditRows(owner.tenantId, "invoice.item_add", invoiceId)).toEqual([]);
    expect(await auditRows(owner.tenantId, "invoice.item_remove", invoiceId)).toEqual([]);
  });

  it("D-4: once a payment exists every line command is INVOICE_LOCKED with the fixed text, and the bill is unchanged", async () => {
    const { invoiceId, itemIds } = await seedBill([500, 200]);
    expect(await recordPayment(ctxFor(receptionist), { invoice_id: invoiceId, amount: 100, payment_method: "cash" })).toMatchObject({ success: true, status: "issued" });
    const v = (await header(invoiceId)).version;
    const ctx = ctxFor(receptionist);
    const base = { invoice_id: invoiceId, expected_version: v };
    const results = [
      await addInvoiceItem(ctx, { ...base, description: "Synthetic after payment", unit_price: 10, client_request_id: randomUUID() }),
      await updateInvoiceItem(ctx, { ...base, item_id: itemIds[0], changes: { quantity: 2 }, client_request_id: randomUUID() }),
      await removeInvoiceItem(ctx, { ...base, item_id: itemIds[1], client_request_id: randomUUID() }),
      await setInvoiceDiscount(ctx, { ...base, discount: 50, client_request_id: randomUUID() }),
    ];
    for (const r of results) expect(r).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "INVOICE_LOCKED", message: INVOICE_LOCKED_MESSAGE } });
    expect(await header(invoiceId)).toMatchObject({ subtotal: 700, discount: 0, total: 700, status: "issued", version: v });
    expect(await lineCount(invoiceId)).toBe(2);
  });

  it("F-2: removing or lowering a line below the discount, or a discount above the charges, is DISCOUNT_EXCEEDS_SUBTOTAL (not a 23514)", async () => {
    const { invoiceId, itemIds } = await seedBill([500, 200], 600);
    const ctx = ctxFor(receptionist);
    const v = (await header(invoiceId)).version;
    const results = [
      await removeInvoiceItem(ctx, { invoice_id: invoiceId, item_id: itemIds[1], client_request_id: randomUUID(), expected_version: v }),
      await updateInvoiceItem(ctx, { invoice_id: invoiceId, item_id: itemIds[0], changes: { unit_price: 300 }, client_request_id: randomUUID(), expected_version: v }),
      await setInvoiceDiscount(ctx, { invoice_id: invoiceId, discount: 700.5, client_request_id: randomUUID(), expected_version: v }),
    ];
    for (const r of results) {
      expect(r).toMatchObject({ ok: false, error: { code: "CONFLICT", reason: "DISCOUNT_EXCEEDS_SUBTOTAL", message: INVOICE_LINE_MESSAGES.DISCOUNT_EXCEEDS_SUBTOTAL } });
    }
    expect(await header(invoiceId)).toMatchObject({ subtotal: 700, discount: 600, total: 100, version: v });

    // A discount within the charges is set and the total follows.
    const set = await setInvoiceDiscount(ctx, { invoice_id: invoiceId, discount: 100, client_request_id: randomUUID(), expected_version: v });
    expect(set).toMatchObject({ ok: true, value: { discount: 100, totalAmount: 600, rowVersion: v + 1 } });
    expect(await auditRows(owner.tenantId, "invoice.discount_set", invoiceId)).toHaveLength(1);
  });

  it("update and remove: the line changes and goes, the totals follow, and the last line stays", async () => {
    const { invoiceId, itemIds } = await seedBill([500, 200]);
    const ctx = ctxFor(receptionist);
    const v0 = (await header(invoiceId)).version;
    const updated = await updateInvoiceItem(ctx, { invoice_id: invoiceId, item_id: itemIds[1], changes: { quantity: 3 }, client_request_id: randomUUID(), expected_version: v0 });
    expect(updated).toMatchObject({ ok: true, value: { item: { id: itemIds[1], quantity: 3, totalPrice: 600 }, totalAmount: 1100, rowVersion: v0 + 1 } });
    const removed = await removeInvoiceItem(ctx, { invoice_id: invoiceId, item_id: itemIds[1], client_request_id: randomUUID(), expected_version: v0 + 1 });
    expect(removed).toMatchObject({ ok: true, value: { item: { id: itemIds[1] }, itemsCount: 1, totalAmount: 500, rowVersion: v0 + 2 } });
    const last = await removeInvoiceItem(ctx, { invoice_id: invoiceId, item_id: itemIds[0], client_request_id: randomUUID(), expected_version: v0 + 2 });
    expect(last).toMatchObject({ ok: false, error: { reason: "ITEM_COUNT_INVALID", message: INVOICE_LINE_MESSAGES.ITEM_COUNT_INVALID } });
    expect(await lineCount(invoiceId)).toBe(1);
  });

  it("the doctor is refused (FORBIDDEN, before the database) and another clinic's owner does not find the invoice", async () => {
    const { invoiceId } = await seedBill([500]);
    const v = (await header(invoiceId)).version;
    const byDoctor = await addInvoiceItem(ctxFor(doctor), { invoice_id: invoiceId, description: "Synthetic", unit_price: 10, client_request_id: randomUUID(), expected_version: v });
    expect(byDoctor).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    const byOther = await addInvoiceItem(ctxFor(other), { invoice_id: invoiceId, description: "Synthetic", unit_price: 10, client_request_id: randomUUID(), expected_version: v });
    expect(byOther).toMatchObject({ ok: false, error: { code: "NOT_FOUND", message: INVOICE_LINE_MESSAGES.INVOICE_NOT_FOUND } });
    expect(await lineCount(invoiceId)).toBe(1);
    expect(await header(invoiceId)).toMatchObject({ version: v });
  });
});

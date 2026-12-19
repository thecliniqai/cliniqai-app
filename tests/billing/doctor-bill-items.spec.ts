/**
 * CLQ-28 (PO decision 2026-12-19; migration 000210): the doctor adds bill items on the finish-visit (Sign & Bill) screen. A clinic setting,
 * `tenants.doctor_bill_items_enabled`, on by default, controls it; clinic:manage (owner, admin) turns it off.
 *   - on (the default): the doctor's items land on the invoice with the right lines, totals and discount (money as stored, from the paise the modal sends);
 *   - off: the doctor's items are refused with the fixed text (DOCTOR_BILL_ITEMS_OFF), nothing is signed or billed; the fee-only sign-off still works; the
 *     same rule holds for a direct call of complete_and_bill (one non-consultation line, a consultation line of quantity 2) and of create_invoice by the
 *     visit's own doctor, so the client is never trusted;
 *   - off: billing:collect is never limited: reception creates a bill with items and adds an item, and the owner (doctor of their own visit) signs with items;
 *   - the setting: on for an existing and a new clinic, readable by the doctor in the Sign & Bill context; only clinic:manage changes it (the settings service
 *     and a direct PATCH by a doctor, receptionist or nurse change nothing; the admin can).
 * Rows are seeded and read with the service-role client; every call runs as the member's own client. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addInvoiceItem, completeAndBillConsultation, createInvoice, DOCTOR_BILL_ITEMS_OFF_MESSAGE, getSignAndBillContext } from "@/features/billing/service";
import { updateClinicSettings } from "@/features/settings/service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { seedClinicalVisit } from "../helpers/clinical-commands";
import { invoicesOfVisit, itemsOfInvoice, seedVisit } from "../helpers/billing-commands";
import { psql } from "../helpers/sql";

let clinic: SeededTenant;
let doctor: SeededTenant;
let reception: SeededTenant;
let nurse: SeededTenant;
let admin: SeededTenant;

async function setBillItems(tenantId: string, on: boolean) {
  const { error } = await getAdminClient().from("tenants").update({ doctor_bill_items_enabled: on }).eq("id", tenantId);
  if (error) throw new Error(error.message);
}
async function billItemsOf(tenantId: string): Promise<boolean> {
  const { data, error } = await getAdminClient().from("tenants").select("doctor_bill_items_enabled").eq("id", tenantId).single();
  if (error) throw new Error(error.message);
  return data.doctor_bill_items_enabled;
}
async function visitOf(visitId: string) {
  const { data, error } = await getAdminClient().from("visits").select("row_version, status, signed_at").eq("id", visitId).single();
  if (error) throw new Error(error.message);
  return data;
}

const ITEMS = [
  { item_type: "procedure" as const, description: "Synthetic wound dressing", unit_price: 200, quantity: 2 },
  { item_type: "medicine" as const, description: "Synthetic tablet strip", unit_price: 45.5, quantity: 3 },
];

function signInput(v: { visitId: string; patientId: string }, rowVersion: number, over: Record<string, unknown> = {}) {
  return {
    visit_id: v.visitId,
    patient_id: v.patientId,
    consultation_fee: 650,
    additional_items: ITEMS,
    discount: 100,
    payment_collected: false,
    payment_method: "cash" as const,
    client_request_id: randomUUID(),
    expected_version: rowVersion,
    ...over,
  };
}

beforeAll(async () => {
  clinic = await seedTenantWithOwner("Synthetic CLQ-28 Clinic");
  doctor = await addMemberToTenant(clinic.tenantId, "doctor");
  reception = await addMemberToTenant(clinic.tenantId, "receptionist");
  nurse = await addMemberToTenant(clinic.tenantId, "nurse");
  admin = await addMemberToTenant(clinic.tenantId, "admin");
});

describe("the setting", () => {
  it("is on for an existing clinic and a new one; the column is NOT NULL with default true", async () => {
    expect(await billItemsOf(clinic.tenantId)).toBe(true);
    const fresh = await seedTenantWithOwner("Synthetic CLQ-28 New Clinic");
    expect(await billItemsOf(fresh.tenantId)).toBe(true);
    expect(psql(`select column_default || '|' || is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'tenants' and column_name = 'doctor_bill_items_enabled'`)[0]).toBe("true|NO");
  });

  it("the doctor reads it in the Sign & Bill context", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const on = await getSignAndBillContext(ctxFor(doctor), v.visitId);
    expect(on.ok && on.value.billItems).toBe(true);
    await setBillItems(clinic.tenantId, false);
    try {
      const off = await getSignAndBillContext(ctxFor(doctor), v.visitId);
      expect(off.ok && off.value.billItems).toBe(false);
    } finally {
      await setBillItems(clinic.tenantId, true);
    }
  });

  it("a doctor, receptionist or nurse cannot change it (settings service or a direct PATCH); the owner and the admin can", async () => {
    const base = { name: "Synthetic CLQ-28 Clinic", specialties: ["general_physician"], timezone: "Asia/Kolkata", owner_is_practicing_doctor: false };
    for (const m of [doctor, reception, nurse]) {
      const res = await updateClinicSettings(ctxFor(m), { ...base, doctor_bill_items_enabled: false } as never);
      expect(res.success).toBe(false);
      const { data, error } = await m.client.from("tenants").update({ doctor_bill_items_enabled: false }).eq("id", clinic.tenantId).select("id");
      // RLS (tenants_update needs clinic:manage): no row is visible to update.
      expect(error).toBeNull();
      expect(data).toEqual([]);
      expect(await billItemsOf(clinic.tenantId)).toBe(true);
    }
    const res = await updateClinicSettings(ctxFor(clinic), { ...base, doctor_bill_items_enabled: false } as never);
    expect(res.success).toBe(true);
    expect(await billItemsOf(clinic.tenantId)).toBe(false);
    const { data, error } = await admin.client.from("tenants").update({ doctor_bill_items_enabled: true }).eq("id", clinic.tenantId).select("id");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(await billItemsOf(clinic.tenantId)).toBe(true);
    // Left out of the settings save, the stored value is kept.
    await setBillItems(clinic.tenantId, false);
    expect((await updateClinicSettings(ctxFor(clinic), base as never)).success).toBe(true);
    expect(await billItemsOf(clinic.tenantId)).toBe(false);
    await setBillItems(clinic.tenantId, true);
  });
});

describe("setting on (the default)", () => {
  it("the doctor's items land on the invoice: lines, subtotal, discount and total", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const res = await completeAndBillConsultation(ctxFor(doctor), signInput(v, (await visitOf(v.visitId)).row_version));
    expect(res).toMatchObject({ success: true, paymentRecorded: false });
    const [inv] = await invoicesOfVisit(v.visitId);
    // 650 + 2 x 200 + 3 x 45.50 = 1186.50; less 100 = 1086.50.
    expect([Number(inv.subtotal), Number(inv.discount), Number(inv.total_amount), inv.status]).toEqual([1186.5, 100, 1086.5, "issued"]);
    const lines = (await itemsOfInvoice(inv.id)).map((i) => [i.item_type, i.description, Number(i.unit_price), i.quantity, Number(i.total_price)]);
    expect(lines).toEqual(
      expect.arrayContaining([
        ["consultation", "OPD Consultation Fee", 650, 1, 650],
        ["procedure", "Synthetic wound dressing", 200, 2, 400],
        ["medicine", "Synthetic tablet strip", 45.5, 3, 136.5],
      ])
    );
    expect(lines).toHaveLength(3);
    expect((await visitOf(v.visitId)).status).toBe("completed");
  });

  it("keeps the discount rule: a discount above fee plus items is refused and nothing is signed", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const res = await completeAndBillConsultation(ctxFor(doctor), signInput(v, (await visitOf(v.visitId)).row_version, { discount: 1186.51 }));
    // step_create_invoice: discount > subtotal (fee + items) is INPUT_INVALID.
    expect(res).toMatchObject({ success: false, code: "VALIDATION_FAILED", reason: "INPUT_INVALID" });
    expect(await invoicesOfVisit(v.visitId)).toEqual([]);
    expect((await visitOf(v.visitId)).signed_at).toBeNull();
  });
});

describe("setting off", () => {
  beforeAll(async () => setBillItems(clinic.tenantId, false));

  it("the doctor's items are refused with the fixed text; nothing is signed or billed", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const before = await visitOf(v.visitId);
    const res = await completeAndBillConsultation(ctxFor(doctor), signInput(v, before.row_version));
    expect(res).toEqual({ success: false, error: DOCTOR_BILL_ITEMS_OFF_MESSAGE, code: "FORBIDDEN", reason: "DOCTOR_BILL_ITEMS_OFF" });
    expect(await invoicesOfVisit(v.visitId)).toEqual([]);
    expect(await visitOf(v.visitId)).toEqual(before);
  });

  it("the fee-only sign-off still works (today's behaviour)", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const res = await completeAndBillConsultation(ctxFor(doctor), signInput(v, (await visitOf(v.visitId)).row_version, { additional_items: [], discount: 50 }));
    expect(res).toMatchObject({ success: true });
    const [inv] = await invoicesOfVisit(v.visitId);
    expect(Number(inv.total_amount)).toBe(600);
  });

  it("a direct call is refused too: one non-consultation line, a consultation line of quantity 2 or with another description, two lines, and create_invoice by the visit's doctor", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const call = (items: unknown) =>
      doctor.client.rpc("complete_and_bill", {
        p_tenant_id: clinic.tenantId,
        p_visit_id: v.visitId,
        p_items: items as never,
        p_discount: 0,
        p_tax: 0,
        p_payment: null as never,
        p_client_request_id: randomUUID(),
      });
    for (const items of [
      [{ item_type: "procedure", description: "Synthetic procedure", unit_price: 900, quantity: 1 }],
      [{ item_type: "consultation", description: "OPD Consultation Fee", unit_price: 650, quantity: 2 }],
      [{ item_type: "consultation", description: "Dressing and injection", unit_price: 650, quantity: 1 }],
      [
        { item_type: "consultation", description: "OPD Consultation Fee", unit_price: 650, quantity: 1 },
        { item_type: "consultation", description: "Second consultation line", unit_price: 1, quantity: 1 },
      ],
    ]) {
      const { error } = await call(items);
      expect(error?.code).toBe("P0001");
      expect(error?.message).toBe("DOCTOR_BILL_ITEMS_OFF");
    }
    const created = await createInvoice(ctxFor(doctor), {
      visit_id: v.visitId,
      patient_id: v.patientId,
      items: [{ item_type: "consultation", description: "OPD Consultation Fee", unit_price: 650, quantity: 1 }, ITEMS[0]],
      discount: 0,
      tax: 0,
      client_request_id: randomUUID(),
    });
    expect(created).toMatchObject({ ok: false, error: { code: "FORBIDDEN", message: DOCTOR_BILL_ITEMS_OFF_MESSAGE } });
    expect(await invoicesOfVisit(v.visitId)).toEqual([]);
    expect((await visitOf(v.visitId)).signed_at).toBeNull();
  });

  it("reception still bills items: create_invoice with items, then add an item", async () => {
    const v = await seedVisit(clinic, doctor.userId, { status: "waiting" });
    const created = await createInvoice(ctxFor(reception), {
      visit_id: v.visitId,
      patient_id: v.patientId,
      items: [{ item_type: "consultation", description: "OPD Consultation Fee", unit_price: 650, quantity: 1 }, ...ITEMS],
      discount: 0,
      tax: 0,
      client_request_id: randomUUID(),
    });
    expect(created.ok).toBe(true);
    const [inv] = await invoicesOfVisit(v.visitId);
    expect(Number(inv.total_amount)).toBe(1186.5);
    const { data: row } = await getAdminClient().from("invoices").select("row_version").eq("id", inv.id).single();
    const added = await addInvoiceItem(ctxFor(reception), {
      invoice_id: inv.id,
      item_type: "other",
      description: "Synthetic certificate",
      unit_price: 150,
      quantity: 1,
      client_request_id: randomUUID(),
      expected_version: row!.row_version,
    });
    expect(added.ok).toBe(true);
    expect(Number((await invoicesOfVisit(v.visitId))[0].total_amount)).toBe(1336.5);
  });

  it("the owner (billing:collect) signs their own visit with items", async () => {
    const v = await seedClinicalVisit(clinic, { diagnosis: true });
    const res = await completeAndBillConsultation(ctxFor(clinic), signInput(v, (await visitOf(v.visitId)).row_version));
    expect(res).toMatchObject({ success: true });
    expect(Number((await invoicesOfVisit(v.visitId))[0].total_amount)).toBe(1086.5);
  });

  it("idempotency is unchanged: a refused request id can be retried once the clinic turns the setting back on", async () => {
    const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, diagnosis: true });
    const input = signInput(v, (await visitOf(v.visitId)).row_version);
    expect(await completeAndBillConsultation(ctxFor(doctor), input)).toMatchObject({ success: false, reason: "DOCTOR_BILL_ITEMS_OFF" });
    await setBillItems(clinic.tenantId, true);
    try {
      expect(await completeAndBillConsultation(ctxFor(doctor), input)).toMatchObject({ success: true, replayed: false });
      expect(await completeAndBillConsultation(ctxFor(doctor), input)).toMatchObject({ success: true, replayed: true });
      expect(await invoicesOfVisit(v.visitId)).toHaveLength(1);
    } finally {
      await setBillItems(clinic.tenantId, false);
    }
  });
});

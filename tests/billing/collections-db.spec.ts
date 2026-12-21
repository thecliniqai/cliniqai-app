/**
 * V2-10 10-05 (D-13, D-14; migration 000144): the collections register through the real services on the caller's own JWT client (`ctxFor`), as the page,
 * the CSV route and the daily summary read it.
 * - the receptionist (billing:view) reads today's movements: payments positive, the refund negative, newest first, the doctor's name from the doctor
 *   directory, totals of the whole filter in paise; the doctor (no billing:view) is refused before the database;
 * - paging through the cursor covers every row once, and the page sums equal the totals;
 * - a range over 92 days is refused with the fixed text; a filter narrows rows and totals;
 * - the CSV of the filter (every row, refunds negative, the totals, CSV-injection-safe cells);
 * - the daily summary (/billing/reports) reads the same function: its net, by-method totals and outstanding balance equal the register's.
 * Rows are seeded with the service-role client. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { readAllCollections, readCollections } from "@/features/billing/collections-service";
import { COLLECTIONS_MESSAGES } from "@/features/billing/collections-schema";
import { formatCollectionsCsv } from "@/features/billing/csv-utils";
import { getDailyCollectionReport } from "@/features/billing/reports-service";
import { todayInTz, addDaysYmd } from "@/lib/datetime";
import { ctxFor } from "../helpers/context";
import { getAdminClient } from "../helpers/supabase-admin";
import { insertReturningId, type TestDb } from "../helpers/db";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

let admin: TestDb;
let owner: SeededTenant;
let receptionist: SeededTenant;
let doctor: SeededTenant;
let invoiceId: string;
const today = todayInTz("Asia/Kolkata");

beforeAll(async () => {
  admin = getAdminClient();
  owner = await seedTenantWithOwner(`Synthetic Collections Clinic ${Date.now()}`);
  receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  await admin.from("memberships").update({ full_name: "Synthetic Register Doctor" }).eq("tenant_id", owner.tenantId).eq("user_id", doctor.userId).throwOnError();
  const patientId = await insertReturningId(admin, "patients", {
    tenant_id: owner.tenantId,
    full_name: "=Synthetic Register Patient",
    phone: "+919000014501",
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
  invoiceId = await insertReturningId(admin, "invoices", {
    tenant_id: owner.tenantId,
    visit_id: visitId,
    patient_id: patientId,
    invoice_number: `INV-REG-${randomUUID().slice(0, 8)}`,
    subtotal: 1000,
    total_amount: 1000,
    status: "issued",
  });
  // 7 payments of ₹1..₹7 a minute apart (the newest first in the register), then a ₹2 cash refund.
  // Early in the clinic day (00:05 IST + i minutes), so every row is today whenever the suite runs.
  const base = Date.parse(`${today}T00:05:00+05:30`);
  const pays = Array.from({ length: 7 }, (_, i) => ({
    tenant_id: owner.tenantId,
    invoice_id: invoiceId,
    amount: i + 1,
    payment_method: i % 2 === 0 ? "cash" : "upi",
    reference_number: i === 1 ? "+UTR-123" : null,
    recorded_by: receptionist.userId,
    recorded_at: new Date(base + i * 60_000).toISOString(),
  }));
  await admin.from("payments").insert(pays).throwOnError();
  await admin
    .from("invoice_refunds")
    .insert({ tenant_id: owner.tenantId, invoice_id: invoiceId, amount: 2, payment_method: "cash", reason: "other", kind: "refund", recorded_by: owner.userId, command_id: randomUUID(), recorded_at: new Date(base + 30 * 60_000).toISOString() })
    .throwOnError();
}, 60_000);

describe("collections register (service)", () => {
  it("the receptionist reads today: payments positive, the refund negative, newest first, the doctor from the directory, totals in paise", async () => {
    const res = await readCollections(ctxFor(receptionist), {});
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const page = res.value;
    expect(page.range).toEqual({ from: today, to: today });
    expect(page.rows.map((r) => r.amountPaise)).toEqual([-200, 700, 600, 500, 400, 300, 200, 100]);
    expect(page.rows[0]).toMatchObject({ kind: "refund", method: "cash", invoiceId, doctorName: "Synthetic Register Doctor" });
    expect(page.totals).toMatchObject({ count: 8, collectedPaise: 2800, refundedPaise: 200, netPaise: 2600 });
    expect(page.totals.byMethod.cash).toEqual({ collectedPaise: 1600, refundedPaise: 200, netPaise: 1400 });
    expect(page.totals.byMethod.upi.netPaise).toBe(1200);
    expect(page.invoices).toBeNull();
    const summary = await readCollections(ctxFor(receptionist), { summary: true, limit: 1 });
    if (!summary.ok) throw new Error(summary.error.message);
    expect(summary.value.invoices).toEqual({ count: 1, billedPaise: 100_000, outstandingPaise: 100_000 - 2600 });
    expect(page.versions?.billing).toBeGreaterThan(0);
    expect(page.prevCursor).toBeNull();
    expect(page.nextCursor).toBeNull();
  });

  it("the doctor (no billing:view) is refused before the database", async () => {
    const res = await readCollections(ctxFor(doctor), {});
    expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN", message: COLLECTIONS_MESSAGES.FORBIDDEN } });
  });

  it("pages of 3 through the cursor cover every row once; their sums equal the totals; prev returns the page before", async () => {
    const ctx = ctxFor(receptionist);
    const seen: number[] = [];
    const pages: string[][] = [];
    let cursor = null;
    for (let i = 0; i < 5; i++) {
      const res = await readCollections(ctx, { cursor, limit: 3 });
      if (!res.ok) throw new Error(res.error.message);
      seen.push(...res.value.rows.map((r) => r.amountPaise));
      pages.push(res.value.rows.map((r) => r.id));
      cursor = res.value.nextCursor;
      if (!cursor) break;
    }
    expect(pages.map((p) => p.length)).toEqual([3, 3, 2]);
    expect(new Set(pages.flat()).size).toBe(8);
    expect(seen.reduce((a, b) => a + b, 0)).toBe(2600);
    const first = await readCollections(ctx, { limit: 3 });
    if (!first.ok) throw new Error(first.error.message);
    const second = await readCollections(ctx, { limit: 3, cursor: first.value.nextCursor });
    if (!second.ok) throw new Error(second.error.message);
    const back = await readCollections(ctx, { limit: 3, cursor: second.value.prevCursor });
    if (!back.ok) throw new Error(back.error.message);
    expect(back.value.rows.map((r) => r.id)).toEqual(pages[0]);
  });

  it("a range over 92 days or reversed is refused with the fixed text; a filter narrows rows and totals", async () => {
    const ctx = ctxFor(receptionist);
    for (const q of [{ from: addDaysYmd(today, -92), to: today }, { from: today, to: addDaysYmd(today, -1) }]) {
      expect(await readCollections(ctx, q)).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED", message: COLLECTIONS_MESSAGES.RANGE } });
    }
    const ok = await readCollections(ctx, { from: addDaysYmd(today, -91), to: today });
    expect(ok.ok).toBe(true);
    const upi = await readCollections(ctx, { method: "upi" });
    if (!upi.ok) throw new Error(upi.error.message);
    expect(upi.value.rows.map((r) => r.amountPaise)).toEqual([600, 400, 200]);
    expect(upi.value.totals.netPaise).toBe(1200);
    const refunds = await readCollections(ctx, { kind: "refund" });
    if (!refunds.ok) throw new Error(refunds.error.message);
    expect(refunds.value.totals).toMatchObject({ count: 1, netPaise: -200 });
  });

  it("the CSV lists every row of the filter (refunds negative), the totals, and neutralises formula cells", async () => {
    const all = await readAllCollections(ctxFor(receptionist), {});
    if (!all.ok) throw new Error(all.error.message);
    const csv = formatCollectionsCsv(all.value.page, "Asia/Kolkata", all.value.truncated);
    const lines = csv.split("\n");
    expect(lines[0]).toBe('"Date & Time","Kind","Invoice #","Patient","Doctor","Method","Reference / UTR","Amount (INR)","Invoice Status"');
    expect(lines.filter((l) => l.includes(`"${(all.value.page.rows[0] as { invoiceNumber: string }).invoiceNumber}"`))).toHaveLength(8);
    expect(lines[1]).toContain('"Refund"');
    expect(lines[1]).toContain(",-2.00,");
    // A patient name and a reference that a spreadsheet would run as a formula start with an apostrophe.
    expect(csv).toContain(`"'=Synthetic Register Patient"`);
    expect(csv).toContain(`"'+UTR-123"`);
    expect(csv).not.toMatch(/(^|,)"=/m);
    expect(csv).toContain('"Net",26.00');
    expect(csv).toContain('"Net Cash",14.00');
  });

  it("the daily summary (/billing/reports) reads the same function: net, by method and outstanding equal the register", async () => {
    const report = await getDailyCollectionReport(ctxFor(receptionist), "", "");
    expect(report.success).toBe(true);
    if (!report.success) return;
    expect(report.data.dateRange).toEqual({ start: today, end: today });
    expect(report.data.summary).toMatchObject({ totalCollection: 26, cashTotal: 14, upiTotal: 12, cardTotal: 0, paymentsCount: 8, invoicesCount: 1, outstandingReceivables: 974 });
    expect(report.data.payments[0]).toMatchObject({ kind: "refund", amount: -2 });
  });
});

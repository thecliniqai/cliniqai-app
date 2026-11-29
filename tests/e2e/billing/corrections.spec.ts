/**
 * Bill corrections on screen (V2-10 10-04; D-3, D-5; threat T-10-02). The invoice sheet opens from the Today row's bill chip ("View bill of <name>").
 *
 * - refund: the owner refunds ₹200 of a paid ₹650 bill: the sheet shows the refund, a ₹200 balance and Issued (also after a reload), the database holds one
 *   refund row and an issued bill, and the receipt PDF lists the refund; the money goes back by the method that collected it (10-06, L-2: a cash bill
 *   offers Cash only), and an amount above what can be refunded stays in the field, marked, with its reason, after blur (10-06, item 5);
 * - void: the owner voids a paid ₹650 bill: everything held goes back, the sheet says Void, the receipt is stamped VOID and the visit shows "Not billed"
 *   (Bill again) on Today;
 * - the receptionist sees no Refund and no Void (D-5), and on an unpaid bill cancels it. The receptionist's direct call of refundPayment / voidInvoice is
 *   refused by the action guard (tests/security guard-actions: billing:refund) and by the service and the database (tests/billing/cancel-void-refund-db,
 *   pgTAP cancel_void_refund).
 * Each test has its own clinic. Synthetic data only. 0 retries.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { uiSignIn } from "../support/password-journeys";
import { seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { todayName } from "../support/today-data";
import { filterToday, openToday, rowOf, showLane } from "../support/today-page";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { pdfText } from "../../helpers/pdf-text";

test.use({ storageState: { cookies: [], origins: [] } });

/** A clinic of the test's own: the owner and a receptionist, a completed visit with a queue token and an issued ₹`total` bill, `paid` collected in cash. */
async function seedBill(label: string, total: number, paid: number) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Clinic Corrections ${testTag()}`);
  const receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  const name = todayName(label);
  const patient = await seedPatient(owner.tenantId, owner.userId, name);
  const visitId = await seedVisit({
    tenantId: owner.tenantId,
    patientId: patient.id,
    doctorId: owner.userId,
    createdBy: receptionist.userId,
    status: "completed",
    signedAt: new Date().toISOString(),
  });
  await seedQueueToken(owner.tenantId, visitId);
  const admin = getAdminClient();
  const { data: invoice, error } = await admin
    .from("invoices")
    .insert({ tenant_id: owner.tenantId, visit_id: visitId, patient_id: patient.id, invoice_number: `E2E-CORR-${testTag()}`, subtotal: total, total_amount: total, status: "issued" })
    .select("id")
    .single();
  expect(error).toBeNull();
  const item = await admin
    .from("invoice_items")
    .insert({ tenant_id: owner.tenantId, invoice_id: invoice!.id, item_type: "consultation", description: "Synthetic consultation", unit_price: total, quantity: 1, total_price: total });
  expect(item.error).toBeNull();
  if (paid > 0) {
    expect((await admin.from("payments").insert({ tenant_id: owner.tenantId, invoice_id: invoice!.id, amount: paid, payment_method: "cash", recorded_by: receptionist.userId })).error).toBeNull();
    if (paid >= total) expect((await admin.from("invoices").update({ status: "paid" }).eq("id", invoice!.id)).error).toBeNull();
  }
  return { owner, receptionist, name, invoiceId: invoice!.id as string, visitId };
}

async function invoiceRow(invoiceId: string) {
  const admin = getAdminClient();
  const { data: inv } = await admin.from("invoices").select("status").eq("id", invoiceId).single();
  const { data: refunds } = await admin.from("invoice_refunds").select("amount, payment_method, kind").eq("invoice_id", invoiceId).order("recorded_at");
  return { status: inv?.status as string, refunds: (refunds ?? []).map((r) => `${Number(r.amount)}:${r.payment_method}:${r.kind}`) };
}

async function openSheet(page: Page, name: string): Promise<Locator> {
  await filterToday(page, name);
  await showLane(page, "Done");
  await rowOf(page, name).getByRole("button", { name: `View bill of ${name}` }).click();
  const sheet = page.locator("[data-invoice-sheet]");
  await expect(sheet.locator("[data-invoice-totals]")).toBeVisible();
  return sheet;
}

async function receiptText(page: Page, invoiceId: string): Promise<string> {
  const response = await page.request.get(`/api/invoices/${invoiceId}/receipt-pdf`);
  expect(response.status()).toBe(200);
  return pdfText(Buffer.from(await response.body()));
}

test("@golden the owner refunds ₹200 of a paid ₹650 bill: balance ₹200, Issued, after a reload too, and the receipt lists the refund", async ({ page }) => {
  const bill = await seedBill("Refund", 650, 650);
  await uiSignIn(page, { email: bill.owner.userEmail, password: seededUserPassword() });
  await openToday(page);
  const sheet = await openSheet(page, bill.name);
  await expect(sheet.locator("[data-invoice-stamp]")).toHaveText("Paid");

  await sheet.getByRole("button", { name: "Refund…" }).click();
  // 10-06 (item 5): more than the bill holds stays typed after blur, marked invalid with the reason, and Refund stays disabled.
  const amount = sheet.getByLabel(/^Amount to refund/);
  await amount.fill("700");
  await amount.blur();
  await expect(amount).toHaveValue("700");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await expect(sheet.getByText("More than can be refunded")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Refund", exact: true })).toBeDisabled();
  await amount.fill("200");
  // 10-06 (L-2): the bill was paid in cash, so the money goes back in cash only.
  await expect(sheet.getByRole("radio", { name: "UPI" })).toHaveCount(0);
  await expect(sheet.getByRole("radio", { name: "Card" })).toHaveCount(0);
  await sheet.getByRole("radio", { name: "Cash" }).click();
  await sheet.getByRole("radio", { name: "Billing mistake" }).click();
  await sheet.getByRole("button", { name: "Refund ₹200" }).click();

  await expect(sheet.getByText("₹200 was refunded.")).toBeVisible();
  const totals = sheet.locator("[data-invoice-totals]");
  await expect(totals).toContainText("Refunded−₹200");
  await expect(totals).toContainText("Balance₹200");
  await expect(sheet.locator("[data-invoice-stamp]")).toHaveText("Issued");
  expect(await invoiceRow(bill.invoiceId)).toEqual({ status: "issued", refunds: ["200:cash:refund"] });

  // After a reload the sheet reads the same bill from the database.
  await page.reload();
  await openToday(page);
  const again = await openSheet(page, bill.name);
  await expect(again.locator("[data-invoice-refunds]")).toContainText("Refund · Cash · Billing mistake");
  await expect(again.locator("[data-invoice-totals]")).toContainText("Balance₹200");

  const text = await receiptText(page, bill.invoiceId);
  expect(text).toContain("REFUND DETAILS");
  expect(text).toMatch(/Refund\s+Cash[\s\S]*?−₹200/);
  expect(text).toContain("BALANCE DUE");
});

test("@golden the owner voids a paid ₹650 bill: everything goes back, VOID on the receipt, and the visit shows Not billed on Today", async ({ page }) => {
  const bill = await seedBill("Void", 650, 650);
  await uiSignIn(page, { email: bill.owner.userEmail, password: seededUserPassword() });
  await openToday(page);
  const sheet = await openSheet(page, bill.name);

  await sheet.getByRole("button", { name: "Void bill…" }).click();
  // 10-06 (L-2): no method to choose: each method's money goes back by that method.
  await expect(sheet.getByText("₹650 still held on this bill goes back to the patient (Cash ₹650), then the bill is void.")).toBeVisible();
  await expect(sheet.getByRole("radio", { name: "Cash" })).toHaveCount(0);
  await sheet.getByRole("radio", { name: "Charged twice" }).click();
  await sheet.getByRole("button", { name: "Void bill", exact: true }).click();

  await expect(sheet.getByText("The bill was voided.")).toBeVisible();
  await expect(sheet.locator("[data-invoice-stamp]")).toHaveText("Void");
  await expect(sheet.getByRole("button", { name: /^(Refund|Void bill|Cancel bill)…$/ })).toHaveCount(0);
  expect(await invoiceRow(bill.invoiceId)).toEqual({ status: "void", refunds: ["650:cash:void"] });

  const text = await receiptText(page, bill.invoiceId);
  expect(text).toContain("VOID");
  expect(text).toMatch(/Void refund\s+Cash[\s\S]*?−₹650/);

  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  // The visit has no live bill now: Today offers to bill it again.
  await expect(rowOf(page, bill.name)).toContainText("Not billed");
  await expect(rowOf(page, bill.name).getByRole("button", { name: `View bill of ${bill.name}` })).toHaveCount(0);
});

test("the receptionist sees no Refund or Void on a paid bill, and cancels an unpaid one", async ({ page }) => {
  const paid = await seedBill("DeskPaid", 650, 650);
  await uiSignIn(page, { email: paid.receptionist.userEmail, password: seededUserPassword() });
  await openToday(page);
  const sheet = await openSheet(page, paid.name);
  await expect(sheet.locator("[data-invoice-stamp]")).toHaveText("Paid");
  await expect(sheet.getByRole("button", { name: "Refund…" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Void bill…" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Cancel bill…" })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Close", exact: true }).click();

  // An unpaid bill in the receptionist's own clinic: Cancel is offered and works; the reason is required.
  const admin = getAdminClient();
  const name = todayName("DeskUnpaid");
  const patient = await seedPatient(paid.owner.tenantId, paid.owner.userId, name);
  const visitId = await seedVisit({ tenantId: paid.owner.tenantId, patientId: patient.id, doctorId: paid.owner.userId, createdBy: paid.receptionist.userId, status: "completed", signedAt: new Date().toISOString() });
  await seedQueueToken(paid.owner.tenantId, visitId);
  const { data: inv } = await admin
    .from("invoices")
    .insert({ tenant_id: paid.owner.tenantId, visit_id: visitId, patient_id: patient.id, invoice_number: `E2E-CORR-${testTag()}`, subtotal: 300, total_amount: 300, status: "issued" })
    .select("id")
    .single()
    .throwOnError();
  await admin.from("invoice_items").insert({ tenant_id: paid.owner.tenantId, invoice_id: inv!.id, item_type: "consultation", description: "Synthetic consultation", unit_price: 300, quantity: 1, total_price: 300 }).throwOnError();
  await openToday(page);
  const unpaid = await openSheet(page, name);
  await expect(unpaid.getByRole("button", { name: "Refund…" })).toHaveCount(0);
  await unpaid.getByRole("button", { name: "Cancel bill…" }).click();
  await expect(unpaid.getByRole("button", { name: "Cancel bill", exact: true })).toBeDisabled();
  await unpaid.getByRole("radio", { name: "Patient asked" }).click();
  await unpaid.getByRole("button", { name: "Cancel bill", exact: true }).click();
  await expect(unpaid.getByText("The bill was cancelled. The visit can be billed again.")).toBeVisible();
  expect(await invoiceRow(inv!.id as string)).toEqual({ status: "cancelled", refunds: [] });
});

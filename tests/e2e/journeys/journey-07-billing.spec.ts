/**
 * TEST_STRATEGY journey 7 — complete and bill, collect in two parts, receipt, refund, register (V2-10 10-05, P1-42, P1-33, P2-10; D-12 to D-14).
 *
 * In one clinic of the test's own (fee ₹650):
 *   1. the doctor finishes the consult with Sign & Bill at the clinic's fee (the bill goes to reception: doctors never collect, O12);
 *   2. the desk collects ₹300 in cash, then the ₹350 balance by UPI with its reference: the bill is Paid (database checked);
 *   3. the owner opens the collections register: today's two payments, net ₹650; the receipt sheet shows both payments, PAID and a ₹0 balance, and the
 *      receipt PDF reads the same (₹ and the U+2212 minus, embedded font);
 *   4. the owner opens the bill from the register row (the invoice sheet) and refunds ₹100: after a reload the register lists the refund as −₹100 and the
 *      day's net is ₹550 (database: one refund row, the bill Issued with ₹100 due).
 * Deviation from the strategy's wording "₹300 cash at Sign & Bill": Sign & Bill collects the whole fee or nothing, and only a role with billing:collect may
 * collect (O12), so the ₹300 is the desk's first collection (10-NOTES E-49). Runs on the three projects (@golden). Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { uiSignIn } from "../support/password-journeys";
import { invoicesOf, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { openBill, openToday } from "../support/today-page";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { pdfText } from "../../helpers/pdf-text";

test.use({ storageState: { cookies: [], origins: [] } });

async function signInAs(page: Page, email: string): Promise<void> {
  await page.context().clearCookies();
  await uiSignIn(page, { email, password: seededUserPassword() });
}

function checkoutDrawer(page: Page) {
  return page.getByRole("heading", { name: "Patient Checkout & Billing" }).locator("xpath=ancestor::div[contains(@class,'fixed')][1]");
}

test("@golden journey 7: Sign & Bill ₹650 → desk ₹300 cash + ₹350 UPI → Paid → receipt with both payments and ₹0 → refund ₹100 → register net ₹550", async ({ page }) => {
  test.setTimeout(180_000);
  const tag = testTag();
  const owner = await seedTenantWithOwner(`E2E Synthetic Journey7 ${tag}`);
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  const receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  const admin = getAdminClient();
  await admin.from("tenants").update({ default_consultation_fee: 650, default_followup_fee: 300 }).eq("id", owner.tenantId).throwOnError();
  const name = `E2E Synthetic Journey7 ${tag}`;
  const patient = await seedPatient(owner.tenantId, owner.userId, name);
  const visitId = await seedVisit({
    tenantId: owner.tenantId,
    patientId: patient.id,
    doctorId: doctor.userId,
    createdBy: receptionist.userId,
    status: "in_consultation",
    scheduledAt: new Date().toISOString(),
  });
  await admin.from("clinical_notes").update({ clinical_notes: "E2E synthetic note" }).eq("visit_id", visitId).throwOnError();
  const utr = `E2EJ7${tag}`;

  // 1. The doctor signs and bills at the clinic's fee; the bill goes to reception.
  await signInAs(page, doctor.userEmail);
  await page.goto(`/consultation/${visitId}`);
  await page.getByRole("button", { name: /Finish visit/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Complete & Sign Consultation" });
  await expect(dialog.locator("[data-sign-bill-ready]")).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByLabel(/^Consultation Fee/)).toHaveValue("650");
  await dialog.getByRole("button", { name: /Sign & Route to Reception/ }).click();
  await expect(page.getByRole("heading", { name: "Consultation Finalized & Signed" })).toBeVisible({ timeout: 30_000 });
  let invoices = await invoicesOf(visitId);
  expect(invoices.map((i) => [i.total_amount, i.status, i.payments.length])).toEqual([[650, "issued", 0]]);
  const invoiceId = invoices[0]!.id;
  const { data: numbered } = await admin.from("invoices").select("invoice_number").eq("id", invoiceId).single().throwOnError();
  const invoiceNumber = numbered!.invoice_number as string;

  // 2. The desk collects ₹300 cash, then the ₹350 balance by UPI.
  await signInAs(page, receptionist.userEmail);
  await openToday(page);
  await openBill(page, name);
  let drawer = checkoutDrawer(page);
  await expect(drawer.getByLabel(/^Amount to Collect/)).toHaveValue("650");
  await drawer.getByLabel(/^Amount to Collect/).fill("300");
  await drawer.getByRole("button", { name: "Collect ₹300 & Checkout" }).click();
  await expect(drawer.getByRole("heading", { name: "Patient Checkout Complete" })).toBeVisible();
  await drawer.getByRole("button", { name: "Close drawer" }).click();
  await openBill(page, name);
  drawer = checkoutDrawer(page);
  await expect(drawer.getByLabel(/^Amount to Collect/)).toHaveValue("350");
  await drawer.getByRole("button", { name: "UPI / QR" }).click();
  await drawer.getByLabel("UPI UTR / Reference ID").fill(utr);
  await drawer.getByRole("button", { name: "Collect ₹350 & Checkout" }).click();
  await expect(drawer.getByRole("heading", { name: "Patient Checkout Complete" })).toBeVisible();
  await expect.poll(async () => (await invoicesOf(visitId))[0]?.status).toBe("paid");
  invoices = await invoicesOf(visitId);
  expect(invoices[0]!.payments).toEqual([
    { amount: 300, payment_method: "cash", reference_number: null },
    { amount: 350, payment_method: "upi", reference_number: utr },
  ]);

  // 3. The owner's register: two payments today, net ₹650; the receipt shows both payments, PAID and ₹0 due.
  await signInAs(page, owner.userEmail);
  await page.goto("/billing/collections");
  const register = page.locator("[data-collections-register]");
  await expect(register.locator('[data-collections-total="net"]')).toContainText("₹650");
  await expect(register.locator('[data-collections-total="collected"]')).toContainText("₹650");
  await expect(register.getByRole("button", { name: `Open the bill of ${name}, ${invoiceNumber}` }).filter({ visible: true })).toHaveCount(2);

  await register.getByRole("button", { name: `Receipt of ${invoiceNumber}` }).filter({ visible: true }).first().click();
  const receipt = page.locator("[data-receipt-sheet]");
  const view = receipt.locator('[data-receipt-view="screen"]');
  await expect(view.locator("[data-receipt-stamp]")).toHaveText("PAID");
  await expect(view.locator("[data-receipt-payments]")).toContainText("Cash");
  await expect(view.locator("[data-receipt-payments]")).toContainText("₹300");
  await expect(view.locator("[data-receipt-payments]")).toContainText(`UPI (Ref: ${utr})`);
  await expect(view.locator("[data-receipt-payments]")).toContainText("₹350");
  await expect(view.locator("[data-receipt-totals]")).toContainText("Balance Due:₹0");
  const pdf = await page.request.get(`/api/invoices/${invoiceId}/receipt-pdf`);
  expect(pdf.status()).toBe(200);
  const text = pdfText(Buffer.from(await pdf.body()));
  expect(text).toContain("PAID");
  expect(text).toContain("₹300");
  expect(text).toContain("₹350");
  expect(text).toMatch(/Balance Due:\s*₹0/);
  await receipt.getByRole("button", { name: "Close", exact: true }).click();

  // 4. The bill from the register row; refund ₹100; after a reload the register lists −₹100 and the day's net is ₹550.
  await register.getByRole("button", { name: `Open the bill of ${name}, ${invoiceNumber}` }).filter({ visible: true }).first().click();
  const sheet = page.locator("[data-invoice-sheet]");
  await expect(sheet.locator("[data-invoice-totals]")).toBeVisible();
  await sheet.getByRole("button", { name: "Refund…" }).click();
  await sheet.getByLabel(/^Amount to refund/).fill("100");
  await sheet.getByRole("radio", { name: "Cash" }).click();
  await sheet.getByRole("radio", { name: "Billing mistake" }).click();
  await sheet.getByRole("button", { name: "Refund ₹100" }).click();
  await expect(sheet.getByText("₹100 was refunded.")).toBeVisible();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();

  await page.reload();
  await expect(register.locator('[data-collections-total="net"]')).toContainText("₹550");
  await expect(register.locator('[data-collections-total="refunded"]')).toContainText("−₹100");
  await expect(register.locator("[data-collection-amount]").filter({ visible: true }).first()).toHaveText("−₹100");
  const { data: refunds } = await admin.from("invoice_refunds").select("amount, payment_method, kind").eq("invoice_id", invoiceId);
  expect(refunds).toEqual([{ amount: 100, payment_method: "cash", kind: "refund" }]);
  const { data: bill } = await admin.from("invoices").select("status").eq("id", invoiceId).single();
  expect(bill?.status).toBe("issued");
});

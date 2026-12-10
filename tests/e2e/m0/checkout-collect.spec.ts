/**
 * M0 characterisation flow 6 — checkout and collect (V2-02 plan 02-03b; FRONTEND_MIGRATION_PLAN M0).
 *
 * The front desk bills a completed visit from the live queue and collects in two parts: ₹200 cash, then the ₹400
 * balance by UPI. Outcomes asserted: one invoice for ₹600 that ends `paid`, exactly two `payments` rows (cash 200,
 * UPI 400 with its reference), the receipt PDF route returns a PDF (`%PDF-`), and a double-submit of the final
 * payment records no second payment (01-10 AR3-N2 behaviour: one live invoice, no duplicate collection).
 *
 * CLQ-8: after a payment, the drawer's patient card keeps the visit status pill inside the card, "40 yrs" and the phone on one
 * line each, and the header's "Token #n" badge on one line inside the header, at 360, 768 and 1280 px and on each phone.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { invoicesOf, run, seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { expectContained, expectNoSidewaysOverflow, expectSingleLine } from "../support/layout";
import { openBill, openToday } from "../support/today-page";

test.use({ storageState: storageStatePath("receptionist") });

function checkoutDrawer(page: Page): Locator {
  return page
    .getByRole("heading", { name: "Patient Checkout & Billing" })
    .locator("xpath=ancestor::div[contains(@class,'fixed')][1]");
}

test("bill a completed visit, collect cash then UPI balance → invoice paid, two payments, receipt PDF", async ({ page, ux }) => {
  ux.flow("checkout-collect", "Front desk bills a completed visit (₹600) and collects ₹200 cash, then ₹400 UPI");
  const { tenantA } = run();
  const patientName = `E2E Synthetic Checkout ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "completed",
    signedAt: new Date().toISOString(),
  });
  await seedQueueToken(tenantA.id, visitId);
  const utr = `E2E${Date.now()}`;

  await openToday(page);

  // 1. Create the invoice (₹600) and collect ₹200 in cash. The patient is found with the filter box (tenant A is shared);
  // the visit has no invoice yet, so its row says "Bill" (08-03b: Collect on a To-bill row, Bill on any other completed one).
  await openBill(page, patientName, ux);
  let drawer = checkoutDrawer(page);
  await expect(drawer).toBeVisible();
  await ux.fill(drawer.getByLabel(/^OPD Consultation Fee/), "600", "OPD Consultation Fee");
  await ux.fill(drawer.getByLabel(/^Amount to Collect/), "200", "Amount to Collect");
  await ux.click(drawer.getByRole("button", { name: "Collect ₹200 & Checkout" }), "Collect ₹200 & Checkout");
  await expect(drawer.getByRole("heading", { name: "Patient Checkout Complete" })).toBeVisible();

  let invoices = await invoicesOf(visitId);
  expect(invoices).toHaveLength(1);
  expect(invoices[0].total_amount).toBe(600);
  expect(invoices[0].status).not.toBe("paid");
  expect(invoices[0].payments).toEqual([{ amount: 200, payment_method: "cash", reference_number: null }]);

  // 2. Reopen and collect the ₹400 balance by UPI; the final submit is double-clicked.
  await ux.click(drawer.getByRole("button", { name: "Close drawer" }), "Close drawer");
  await expect(page.getByRole("heading", { name: "Patient Checkout & Billing" })).toHaveCount(0);
  // The row is in To bill now, with the ₹400 still due.
  await openBill(page, patientName, ux);
  drawer = checkoutDrawer(page);
  await expect(drawer.getByText("₹400 Pending")).toBeVisible();
  await expect(drawer.getByLabel(/^Amount to Collect/)).toHaveValue("400");
  await ux.click(drawer.getByRole("button", { name: "UPI / QR" }), "UPI / QR");
  await ux.fill(drawer.getByLabel("UPI UTR / Reference ID"), utr, "UPI UTR / Reference ID");
  const collect = drawer.getByRole("button", { name: "Collect ₹400 & Checkout" });
  await expect(collect).toBeEnabled();
  await ux.click(collect, "Collect ₹400 & Checkout (double-click)", { clickCount: 2 });
  await expect(drawer.getByRole("heading", { name: "Patient Checkout Complete" })).toBeVisible();
  ux.done();

  // Database: one invoice, paid, exactly two payments (no duplicate from the double-submit).
  await expect.poll(async () => (await invoicesOf(visitId))[0]?.status).toBe("paid");
  invoices = await invoicesOf(visitId);
  expect(invoices).toHaveLength(1);
  expect(invoices[0].payments).toEqual([
    { amount: 200, payment_method: "cash", reference_number: null },
    { amount: 400, payment_method: "upi", reference_number: utr },
  ]);

  // The receipt PDF.
  const pdf = await page.request.get(`/api/invoices/${invoices[0].id}/receipt-pdf`);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  expect((await pdf.body()).subarray(0, 5).toString("latin1")).toBe("%PDF-");
});

async function assertPaidDrawer(page: Page, label: string): Promise<void> {
  const drawer = page.locator("[data-checkout-drawer]");
  const card = drawer.locator("[data-checkout-patient-card]");
  const status = card.locator("[data-checkout-visit-status]");
  const pill = status.locator("span").last();
  const meta = card.locator("[data-checkout-patient-meta]");
  const token = drawer.locator("[data-checkout-token]");
  await expect(pill).toHaveText(/completed/i);
  await expectNoSidewaysOverflow(drawer, `drawer at ${label}`);
  await card.scrollIntoViewIfNeeded();
  await expectContained(card, drawer, `patient card at ${label}`, "x");
  await expectNoSidewaysOverflow(card, `patient card at ${label}`);
  await expectContained(status, card, `visit status at ${label}`);
  await expectContained(pill, card, `status pill at ${label}`);
  await expectSingleLine(pill, `status pill at ${label}`);
  await expectContained(meta, card, `age, phone and doctor at ${label}`);
  await expectSingleLine(meta.getByText("40 yrs", { exact: true }), `"40 yrs" at ${label}`);
  await expectSingleLine(meta.locator("span").nth(1), `phone at ${label}`);
  await expectSingleLine(token, `token badge at ${label}`);
  await expectContained(token, drawer, `token badge at ${label}`);
}

test("@golden CLQ-8: after a payment the checkout drawer's patient card and token badge fit at 360, 768 and 1280 px and on a phone", async ({ page }, testInfo) => {
  const { tenantA } = run();
  const patientName = `E2E Synthetic Checkout Layout ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "completed",
    signedAt: new Date().toISOString(),
  });
  await seedQueueToken(tenantA.id, visitId);
  const desktop = testInfo.project.name === "desktop-chrome";
  if (desktop) await page.setViewportSize({ width: 360, height: 800 });
  await openToday(page);
  await openBill(page, patientName);
  const drawer = checkoutDrawer(page);
  await expect(drawer).toBeVisible();
  await drawer.getByLabel(/^OPD Consultation Fee/).fill("500");
  await drawer.getByLabel(/^Amount to Collect/).fill("500");
  await drawer.getByRole("button", { name: "Collect ₹500 & Checkout" }).click();
  await expect(drawer.getByRole("heading", { name: "Patient Checkout Complete" })).toBeVisible();
  if (desktop) {
    for (const width of [360, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await assertPaidDrawer(page, `${width}px`);
    }
  } else {
    await assertPaidDrawer(page, testInfo.project.name);
  }
});

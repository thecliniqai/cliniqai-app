/**
 * Invoice line commands on screen (V2-10 10-03, D-4; threats T-10-05 lost update on a bill, T-10-01 a paid bill changed).
 *
 * - two devices: A (the receptionist) and B (the owner, a second browser context) open the checkout drawer of the same issued, unpaid bill. B adds a
 *   charge through its drawer. A, still showing the bill as it was, removes a charge: the drawer says "This changed on another device. The latest is
 *   shown.", nothing is removed (database checked) and A's drawer now shows B's charge;
 * - read-only after payment: a bill with a part payment opens with its lines read-only ("Refund or void to change this bill."): no remove, no add,
 *   no discount, also after a reload. The database refuses the change anyway (pgTAP invoice_item_commands, tests/billing/invoice-item-commands-db).
 * Each test has its own clinic; A's live frames are dropped so A stays behind. Synthetic data only. 0 retries.
 */
import type { Browser, Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { uiSignIn } from "../support/password-journeys";
import { seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { todayName } from "../support/today-data";
import { dropBroadcastFrames, openBill, openToday } from "../support/today-page";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { ROW_CHANGED_MESSAGE } from "@/lib/errors/row-changed";

test.use({ storageState: { cookies: [], origins: [] } });

const LOCKED_TEXT = "Refund or void to change this bill.";

function drawerOf(page: Page): Locator {
  return page.getByRole("heading", { name: "Patient Checkout & Billing" }).locator("xpath=ancestor::div[contains(@class,'fixed')][1]");
}

/** A clinic of the test's own: the owner and a receptionist, a completed visit with a queue token and an issued bill of `lines` (₹), optionally part paid. */
async function seedBill(label: string, lines: Array<[string, number]>, paid = 0) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Clinic Lines ${testTag()}`);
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
  const subtotal = lines.reduce((sum, [, price]) => sum + price, 0);
  const { data: invoice, error } = await admin
    .from("invoices")
    .insert({ tenant_id: owner.tenantId, visit_id: visitId, patient_id: patient.id, invoice_number: `E2E-LINES-${testTag()}`, subtotal, total_amount: subtotal, status: "issued" })
    .select("id")
    .single();
  expect(error).toBeNull();
  const items = lines.map(([description, price]) => ({
    tenant_id: owner.tenantId,
    invoice_id: invoice!.id,
    item_type: "procedure" as const,
    description,
    unit_price: price,
    quantity: 1,
    total_price: price,
  }));
  expect((await admin.from("invoice_items").insert(items)).error).toBeNull();
  if (paid > 0) {
    const pay = await admin.from("payments").insert({ tenant_id: owner.tenantId, invoice_id: invoice!.id, amount: paid, payment_method: "cash", recorded_by: receptionist.userId });
    expect(pay.error).toBeNull();
  }
  return { owner, receptionist, name, invoiceId: invoice!.id as string };
}

async function linesOf(invoiceId: string): Promise<string[]> {
  const { data, error } = await getAdminClient().from("invoice_items").select("description").eq("invoice_id", invoiceId).order("description");
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => r.description as string);
}

async function signedInToday(page: Page, email: string): Promise<void> {
  await uiSignIn(page, { email, password: seededUserPassword() });
  await openToday(page);
}

async function secondDevice(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await signedInToday(page, email);
  return page;
}

test("@golden two devices: B adds a charge, A's stale remove is refused with the fixed text, nothing is removed, and A shows B's charge", async ({ page, browser }) => {
  const bill = await seedBill("Lines", [["Synthetic consultation", 500], ["Synthetic dressing", 200]]);

  // A: the receptionist's drawer, live frames dropped (A stays behind the database).
  await dropBroadcastFrames(page);
  await signedInToday(page, bill.receptionist.userEmail);
  await openBill(page, bill.name);
  const a = drawerOf(page);
  await expect(a.getByLabel(/^Amount to Collect/)).toHaveValue("700");
  await expect(a.getByRole("button", { name: "Remove Synthetic dressing" })).toBeVisible();

  // B: the owner on another device adds a charge through the drawer.
  const pageB = await secondDevice(browser, bill.owner.userEmail);
  try {
    await openBill(pageB, bill.name);
    const b = drawerOf(pageB);
    await b.getByRole("textbox", { name: "Custom procedure or service" }).fill("Synthetic B extra");
    await b.getByRole("textbox", { name: "Fee" }).fill("150");
    await b.getByRole("button", { name: "Add", exact: true }).click();
    await expect(b.getByText("Synthetic B extra")).toBeVisible();
    await expect(b.getByLabel(/^Amount to Collect/)).toHaveValue("850");
    await expect.poll(() => linesOf(bill.invoiceId)).toEqual(["Synthetic B extra", "Synthetic consultation", "Synthetic dressing"]);
  } finally {
    await pageB.context().close();
  }

  // A still shows the old bill and removes the dressing: refused, nothing removed, and the drawer shows the bill as it is now.
  await expect(a.getByText("Synthetic B extra")).toHaveCount(0);
  await a.getByRole("button", { name: "Remove Synthetic dressing" }).click();
  await expect(a.getByText(ROW_CHANGED_MESSAGE)).toBeVisible();
  expect(await linesOf(bill.invoiceId)).toEqual(["Synthetic B extra", "Synthetic consultation", "Synthetic dressing"]);
  await expect(a.getByText("Synthetic B extra")).toBeVisible();
  await expect(a.getByLabel(/^Amount to Collect/)).toHaveValue("850");

  // With the version it shows now, A's remove goes through.
  await a.getByRole("button", { name: "Remove Synthetic dressing" }).click();
  await expect(a.getByRole("button", { name: "Remove Synthetic dressing" })).toHaveCount(0);
  await expect.poll(() => linesOf(bill.invoiceId)).toEqual(["Synthetic B extra", "Synthetic consultation"]);
  await expect(a.getByLabel(/^Amount to Collect/)).toHaveValue("650");
});

test("@golden a part-paid bill opens read-only: no remove, add or discount, the fixed text, also after a reload", async ({ page }) => {
  const bill = await seedBill("LinesPaid", [["Synthetic consultation", 500], ["Synthetic dressing", 200]], 100);
  await signedInToday(page, bill.receptionist.userEmail);

  for (const pass of ["open", "after reload"]) {
    if (pass === "after reload") {
      await page.reload();
      await openToday(page);
    }
    await openBill(page, bill.name);
    const drawer = drawerOf(page);
    await expect(drawer.getByText(LOCKED_TEXT)).toBeVisible();
    await expect(drawer.getByText("Synthetic dressing")).toBeVisible();
    await expect(drawer.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await expect(drawer.getByRole("textbox", { name: "Custom procedure or service" })).toHaveCount(0);
    await expect(drawer.getByLabel(/^Special Discount/)).toHaveCount(0);
    // The balance can still be collected.
    await expect(drawer.getByLabel(/^Amount to Collect/)).toHaveValue("600");
    await drawer.getByRole("button", { name: "Close drawer" }).click();
  }
  expect(await linesOf(bill.invoiceId)).toEqual(["Synthetic consultation", "Synthetic dressing"]);
});

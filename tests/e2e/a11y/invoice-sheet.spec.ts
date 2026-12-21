/**
 * The invoice sheet (V2-10 10-04; CLAUDE.md DoD 3): a part-refunded bill with the refund form open (amount, method, reason) at 360, 820 and 1280 px: no
 * serious or critical axe violation inside the sheet, and the corrections have their accessible names. Runs on desktop-chrome only (a11y specs own their
 * viewport). Synthetic data only.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { run, seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { filterToday, openToday, rowOf, showLane } from "../support/today-page";
import { getAdminClient } from "../../helpers/supabase-admin";

test.use({ storageState: storageStatePath("owner") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
];

async function seedRefundedBill(): Promise<string> {
  const { tenantA } = run();
  const name = `E2E Synthetic A11yInvoice ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, name);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "completed",
    signedAt: new Date().toISOString(),
  });
  await seedQueueToken(tenantA.id, visitId);
  const admin = getAdminClient();
  const { data: invoice } = await admin
    .from("invoices")
    .insert({ tenant_id: tenantA.id, visit_id: visitId, patient_id: patient.id, invoice_number: `E2E-A11Y-INV-${testTag()}`, subtotal: 650, total_amount: 650, status: "issued" })
    .select("id")
    .single()
    .throwOnError();
  await admin
    .from("invoice_items")
    .insert({ tenant_id: tenantA.id, invoice_id: invoice!.id, item_type: "consultation", description: "Synthetic consultation", unit_price: 650, quantity: 1, total_price: 650 })
    .throwOnError();
  await admin.from("payments").insert({ tenant_id: tenantA.id, invoice_id: invoice!.id, amount: 650, payment_method: "cash", recorded_by: tenantA.users.receptionist.id }).throwOnError();
  await admin.from("invoices").update({ status: "paid" }).eq("id", invoice!.id).throwOnError();
  await admin
    .from("invoice_refunds")
    .insert({ tenant_id: tenantA.id, invoice_id: invoice!.id, amount: 100, payment_method: "cash", reason: "billing_error", kind: "refund", recorded_by: tenantA.users.owner.id, command_id: crypto.randomUUID() })
    .throwOnError();
  await admin.from("invoices").update({ status: "issued" }).eq("id", invoice!.id).throwOnError();
  return name;
}

async function sheetViolations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("[data-invoice-sheet]").analyze();
  return result.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.nodes.length}) ${v.nodes.map((n) => n.html.slice(0, 160) + " :: " + (n.failureSummary ?? "").slice(0, 200)).join(" | ")}`);
}

test("invoice sheet with the refund form open: no serious or critical axe violation at 360, 820 and 1280", async ({ page }) => {
  const name = await seedRefundedBill();
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await openToday(page);
    await filterToday(page, name);
    await showLane(page, "Done");
    await rowOf(page, name).getByRole("button", { name: `View bill of ${name}` }).click();
    const sheet = page.locator("[data-invoice-sheet]");
    await expect(sheet.locator("[data-invoice-refunds]")).toContainText("Refund · Cash · Billing mistake");
    await sheet.getByRole("button", { name: "Refund…" }).click();
    const amount = sheet.getByLabel(/^Amount to refund/);
    await expect(amount).toBeVisible();
    await expect(sheet.getByRole("radiogroup", { name: "Reason (required)" })).toBeVisible();
    // 10-06 (item 5): the form with an amount above what can be refunded (kept after blur, marked, its reason announced) is clean too.
    await amount.fill("999");
    await amount.blur();
    await expect(sheet.locator("[data-money-input-error]")).toHaveText("More than can be refunded");
    expect(await sheetViolations(page), `invoice sheet at ${size.width}px`).toEqual([]);
    await sheet.getByRole("button", { name: "Close", exact: true }).click();
  }
});

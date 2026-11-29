/**
 * The checkout drawer's line editing (V2-10 10-03; CLAUDE.md DoD 3): an issued, unpaid bill (remove buttons, the custom charge with its MoneyInput fee,
 * the discount with Apply) and a part-paid bill (read-only lines, "Refund or void to change this bill.") at 360, 820 and 1280 px: no serious or critical
 * axe violation inside the drawer, and the remove buttons have their accessible names. Runs on desktop-chrome only (a11y specs own their viewport).
 * Synthetic data only.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { invoicesOf, run, seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { openBill, openToday } from "../support/today-page";
import { getAdminClient } from "../../helpers/supabase-admin";

test.use({ storageState: storageStatePath("receptionist") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
];

async function seedIssuedBill(label: string, paid: number): Promise<string> {
  const { tenantA } = run();
  const name = `E2E Synthetic ${label} ${testTag()}`;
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
    .insert({ tenant_id: tenantA.id, visit_id: visitId, patient_id: patient.id, invoice_number: `E2E-A11Y-${testTag()}`, subtotal: 700, total_amount: 700, status: "issued" })
    .select("id")
    .single()
    .throwOnError();
  await admin
    .from("invoice_items")
    .insert([
      { tenant_id: tenantA.id, invoice_id: invoice!.id, item_type: "consultation", description: "Synthetic consultation", unit_price: 500, quantity: 1, total_price: 500 },
      { tenant_id: tenantA.id, invoice_id: invoice!.id, item_type: "procedure", description: "Synthetic dressing", unit_price: 200, quantity: 1, total_price: 200 },
    ])
    .throwOnError();
  if (paid > 0) {
    await admin.from("payments").insert({ tenant_id: tenantA.id, invoice_id: invoice!.id, amount: paid, payment_method: "cash", recorded_by: tenantA.users.receptionist.id }).throwOnError();
  }
  expect(await invoicesOf(visitId)).toHaveLength(1);
  return name;
}

async function drawerViolations(page: Page): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("[data-checkout-drawer]").analyze();
  return result.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} (${v.nodes.length}) ${v.nodes.map((n) => n.html.slice(0, 160) + " :: " + (n.failureSummary ?? "").slice(0, 200)).join(" | ")}`);
}

for (const [kind, paid] of [["issued", 0], ["part-paid", 100]] as const) {
  test(`checkout drawer, ${kind} bill: no serious or critical axe violation at 360, 820 and 1280`, async ({ page }) => {
    const name = await seedIssuedBill(`A11yLines ${kind}`, paid);
    for (const size of WIDTHS) {
      await page.setViewportSize(size);
      await openToday(page);
      await openBill(page, name);
      const drawer = page.locator("[data-checkout-drawer]");
      await expect(drawer.getByText("Synthetic dressing")).toBeVisible();
      if (paid > 0) {
        await expect(drawer.getByText("Refund or void to change this bill.")).toBeVisible();
      } else {
        await expect(drawer.getByRole("button", { name: "Remove Synthetic dressing" })).toBeVisible();
        await expect(drawer.getByRole("button", { name: "Apply" })).toBeVisible();
      }
      expect(await drawerViolations(page), `${kind} at ${size.width}px`).toEqual([]);
      await drawer.getByRole("button", { name: "Close drawer" }).click();
    }
  });
}

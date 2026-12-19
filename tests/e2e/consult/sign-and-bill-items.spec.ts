/**
 * CLQ-28 (PO decision 2026-12-19; migration 000210): the doctor adds bill items on Sign & Bill while the clinic allows it (on by default).
 * - at 360 px and 1280 px: the doctor adds a medicine (₹120 x 2) to the ₹650 fee; the sheet's total is ₹890 and axe finds no serious or critical rule in
 *   the sheet with the item row on screen; after Sign the invoice is ₹890 with the fee line and the item line (database checked);
 * - the owner turns "Doctors can add bill items" off in Settings > Clinic (database checked); the doctor's sheet then offers no "Add item".
 * Each test has a clinic of its own (owner and doctor sign in through the login UI). Desktop Chrome only: the widths are set here. Synthetic data only.
 * 0 retries: a case that only passes on retry is a defect.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Browser, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { uiSignIn } from "../support/password-journeys";
import { invoicesOf, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the widths are set by the test (360 px and 1280 px)");
});

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/** A clinic of the test's own (fee ₹650), its doctor signed in on `page`, one visit in consultation with a note. */
async function clinicWithConsult(page: Page) {
  const tag = testTag();
  const owner = await seedTenantWithOwner(`E2E Synthetic BillItems ${tag}`);
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  const admin = getAdminClient();
  const { error } = await admin.from("tenants").update({ default_consultation_fee: 650, default_followup_fee: 300 }).eq("id", owner.tenantId);
  if (error) throw new Error(`fees: ${error.message}`);
  const patient = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic BillItems ${tag}`);
  const visitId = await seedVisit({
    tenantId: owner.tenantId,
    patientId: patient.id,
    doctorId: doctor.userId,
    createdBy: owner.userId,
    status: "in_consultation",
    scheduledAt: new Date().toISOString(),
  });
  const notes = await admin.from("clinical_notes").update({ clinical_notes: "E2E synthetic note" }).eq("visit_id", visitId);
  if (notes.error) throw new Error(`notes: ${notes.error.message}`);
  await uiSignIn(page, { email: doctor.userEmail, password: seededUserPassword() });
  return { owner, doctor, visitId };
}

async function openSignAndBill(page: Page, visitId: string) {
  await page.goto(`/consultation/${visitId}`);
  await page.getByRole("button", { name: /Finish visit/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Complete & Sign Consultation" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("[data-sign-bill-ready]")).toBeVisible({ timeout: 15_000 });
  return dialog;
}

async function itemsOf(invoiceId: string) {
  const { data, error } = await getAdminClient()
    .from("invoice_items")
    .select("item_type, description, unit_price, quantity, total_price")
    .eq("invoice_id", invoiceId)
    .order("item_type", { ascending: true });
  if (error) throw new Error(error.message);
  return data;
}

for (const size of [
  { width: 360, height: 780 },
  { width: 1280, height: 800 },
]) {
  test(`@golden the doctor adds a bill item: the total and the invoice lines are right; axe clean (${size.width}px)`, async ({ page }) => {
    await page.setViewportSize(size);
    const s = await clinicWithConsult(page);
    const dialog = await openSignAndBill(page, s.visitId);

    await dialog.getByRole("button", { name: "Add item" }).click();
    const row = dialog.locator("[data-sign-bill-item='0']");
    await row.getByLabel(/^Type/).selectOption("medicine");
    await row.getByLabel(/^Description/).fill("Synthetic antacid strip");
    const price = row.getByLabel(/^Unit price/);
    await price.fill("120");
    await price.blur();
    const qty = row.getByLabel(/^Qty/);
    await qty.fill("2");
    await expect(row.locator("[data-sign-bill-item-total]")).toHaveText("₹240");
    await expect(dialog.locator("[data-sign-bill-total]")).toHaveText("₹890");

    const axe = await new AxeBuilder({ page }).withTags(TAGS).include('[role="dialog"][data-overlay="sheet"]').analyze();
    expect(
      axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
    ).toEqual([]);
    if (size.width <= 400) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, "horizontal scroll").toBe(false);
    }

    await dialog.getByRole("button", { name: /Sign & Route to Reception/ }).click();
    await expect(page.getByRole("heading", { name: "Consultation Finalized & Signed" })).toBeVisible({ timeout: 20_000 });
    const invoices = await invoicesOf(s.visitId);
    expect(invoices.map((i) => [i.total_amount, i.status])).toEqual([[890, "issued"]]);
    expect(await itemsOf(invoices[0]!.id)).toEqual([
      { item_type: "consultation", description: "OPD Consultation Fee", unit_price: 650, quantity: 1, total_price: 650 },
      { item_type: "medicine", description: "Synthetic antacid strip", unit_price: 120, quantity: 2, total_price: 240 },
    ]);
  });
}

async function ownerTurnsItOff(browser: Browser, ownerEmail: string) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const page = await context.newPage();
    await uiSignIn(page, { email: ownerEmail, password: seededUserPassword() });
    await page.goto("/settings/clinic");
    const saveButton = page.getByRole("button", { name: "Save Clinic Settings" });
    await expect(saveButton).toBeVisible({ timeout: 20_000 });
    await awaitHydrated(page, "[data-clinic-settings-form]");
    // The owner is a practising doctor by default: the form needs the owner's credentials to save.
    await page.getByLabel(/Doctor Full Name/).fill("Dr. Synthetic Owner");
    await page.getByLabel(/Medical Council Reg. Number/).fill("SYN 12345");
    await page.getByLabel(/Degrees & Medical Qualifications/).fill("MBBS");
    const box = page.getByRole("checkbox", { name: "Doctors can add bill items when they finish a visit" });
    await expect(box).toBeChecked();
    await box.click();
    await expect(box).not.toBeChecked();
    await saveButton.scrollIntoViewIfNeeded();
    await saveButton.click();
    await expect(page.getByTestId("clinic-settings-save-status")).toHaveText(/^Saved · /, { timeout: 15_000 });
  } finally {
    await context.close();
  }
}

test("after the owner turns the setting off in Settings, the doctor's Sign & Bill offers no Add item", async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const s = await clinicWithConsult(page);
  // On by default: the control is there.
  const before = await openSignAndBill(page, s.visitId);
  await expect(before.getByRole("button", { name: "Add item" })).toBeVisible();

  await ownerTurnsItOff(browser, s.owner.userEmail);
  const { data, error } = await getAdminClient().from("tenants").select("doctor_bill_items_enabled").eq("id", s.owner.tenantId).single();
  if (error) throw new Error(error.message);
  expect(data.doctor_bill_items_enabled).toBe(false);

  // The sheet reads the setting when it opens: a fresh open has no Add item and no item row; the fee-only bill still signs.
  const dialog = await openSignAndBill(page, s.visitId);
  await expect(dialog.getByRole("button", { name: "Add item" })).toHaveCount(0);
  await expect(dialog.locator("[data-sign-bill-items]")).toHaveCount(0);
  await dialog.getByRole("button", { name: /Sign & Route to Reception/ }).click();
  await expect(page.getByRole("heading", { name: "Consultation Finalized & Signed" })).toBeVisible({ timeout: 20_000 });
  expect((await invoicesOf(s.visitId)).map((i) => i.total_amount)).toEqual([650]);
});

/**
 * V2-12A 12A-03 (P1-12) + CLQ-17: the "WhatsApp reminders: patient agreed" box. CLQ-17 (PO D3, 2026-12-11, risk accepted; overrides
 * D-5 "default unticked"): one compact row (the official WhatsApp glyph, decorative), TICKED by default at registration.
 *
 * - Left ticked at registration: the registration command records one `appointment_communications` grant with evidence `staff_attestation`
 *   and the receptionist as the recorder (same transaction as the patient).
 * - Unticked by staff: the patient is registered and no reminder consent exists (the reminder producer then skips the patient:
 *   tests/patients/registration-consent-db.spec.ts).
 * - The row stays on one line at 360 px and the glyph keeps WhatsApp green.
 * - The patient record's Consent tab shows the box as ticked for the first patient; unticking records a withdrawal.
 * - axe (0 serious or critical) on the register sheet and on the record's reminder card at 360, 820 and 1280 px.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { getAdminClient } from "../../helpers/supabase-admin";
import { expect, test } from "../fixtures";
import { patientsByName, run, syntheticPhoneDigits, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { fillAgeAndSettle } from "../support/register-sheet";

test.use({ storageState: storageStatePath("receptionist") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const LABEL = "WhatsApp reminders: patient agreed";
const WIDTHS = [360, 820, 1280];

async function axeClean(page: Page, selector: string) {
  const original = page.viewportSize();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await settleAnimations(page);
    const axe = await new AxeBuilder({ page }).include(selector).withTags(TAGS).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${width}:${v.id}`)).toEqual([]);
  }
  if (original) await page.setViewportSize(original);
}

async function register(page: Page, fullName: string, tick: boolean) {
  await page.goto("/patients?new=1");
  const sheet = page.getByRole("dialog", { name: "Register patient" });
  await expect(sheet).toBeVisible({ timeout: 20_000 });
  const box = sheet.getByRole("checkbox", { name: LABEL });
  // CLQ-17 D3: ticked by default.
  await expect(box).toBeChecked();
  await sheet.getByRole("textbox", { name: "Mobile number" }).fill(syntheticPhoneDigits());
  await sheet.getByRole("textbox", { name: "Full name" }).fill(fullName);
  await fillAgeAndSettle(page, () => sheet.getByRole("textbox", { name: "Age" }).fill("41"));
  await sheet.getByRole("radio", { name: "Male", exact: true }).click();
  if (!tick) await box.uncheck();
  await sheet.getByRole("button", { name: "Register patient" }).click();
  await expect(page).toHaveURL(/\/patients\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1, name: fullName })).toBeVisible();
}

async function reminderRecords(patientId: string) {
  const { data, error } = await getAdminClient()
    .from("consent_records")
    .select("status, evidence, recorded_by, channel")
    .eq("patient_id", patientId)
    .eq("consent_type", "appointment_communications")
    .order("recorded_at", { ascending: true });
  if (error) throw new Error(`consent read failed: ${error.code}`);
  return data ?? [];
}

test("12A-03/CLQ-17: the reminder box (ticked by default) at registration records a staff-attested opt-in; unticking on the record withdraws it", async ({ page }) => {
  test.setTimeout(120_000);
  const { tenantA } = run();
  const fullName = `E2E Synthetic Reminders ${testTag()}`;

  await page.goto("/patients?new=1");
  await expect(page.getByRole("dialog", { name: "Register patient" })).toBeVisible({ timeout: 20_000 });
  await axeClean(page, "[data-register-patient-sheet]");

  const original = page.viewportSize();
  // The compact row at 360 px: one line (the row is no taller than a touch target), the glyph is 16 px and WhatsApp green.
  await page.setViewportSize({ width: 360, height: 800 });
  await settleAnimations(page);
  const reminderRow = page.locator("[data-register-patient-sheet] [data-reminder-consent]");
  const rowBox = (await reminderRow.locator("label").boundingBox())!;
  expect(rowBox.height, "the reminder row is one line").toBeLessThanOrEqual(48);
  const glyph = reminderRow.locator("[data-whatsapp-glyph]");
  await expect(glyph).toHaveAttribute("aria-hidden", "true");
  expect(await glyph.evaluate((el) => [el.getBoundingClientRect().width, el.querySelector("path")?.getAttribute("fill")])).toEqual([16, "#25D366"]);
  const sheetBox = (await page.locator("[data-register-patient-sheet]").boundingBox())!;
  expect(rowBox.x + rowBox.width, "the row fits the sheet at 360 px").toBeLessThanOrEqual(sheetBox.x + sheetBox.width + 0.5);
  if (original) await page.setViewportSize(original);

  await register(page, fullName, true);
  const [row] = await patientsByName(tenantA.id, fullName);
  expect(await reminderRecords(row.id)).toEqual([
    { status: "granted", evidence: "staff_attestation", recorded_by: tenantA.users.receptionist.id, channel: "whatsapp" },
  ]);

  // The record's Consent tab shows the opt-in; unticking records a withdrawal (append-only).
  await page.getByRole("navigation", { name: "Patient record" }).getByRole("link", { name: "Consent" }).click();
  const card = page.locator("[data-patient-reminder-consent]");
  const box = card.getByRole("checkbox", { name: LABEL });
  await expect(box).toBeChecked({ timeout: 20_000 });
  await axeClean(page, "[data-patient-reminder-consent]");
  await box.uncheck();
  await expect.poll(async () => (await reminderRecords(row.id)).map((r) => r.status), { timeout: 20_000 }).toEqual(["granted", "withdrawn"]);
});

test("12A-03/CLQ-17: registering with the reminder box unticked records no reminder consent", async ({ page }) => {
  test.setTimeout(90_000);
  const { tenantA } = run();
  const fullName = `E2E Synthetic NoReminders ${testTag()}`;
  await register(page, fullName, false);
  const [row] = await patientsByName(tenantA.id, fullName);
  expect(await reminderRecords(row.id)).toEqual([]);
});

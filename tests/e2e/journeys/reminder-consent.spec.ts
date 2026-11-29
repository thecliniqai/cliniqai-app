/**
 * V2-12A 12A-03 (D-5, P1-12): the "WhatsApp appointment reminders (patient agreed)" box, default unticked.
 *
 * - Ticked at registration: the registration command records one `appointment_communications` grant with evidence `staff_attestation`
 *   and the receptionist as the recorder (same transaction as the patient).
 * - Unticked: the patient is registered and no reminder consent exists.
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
const LABEL = "WhatsApp appointment reminders (patient agreed)";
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
  await expect(box).not.toBeChecked();
  await sheet.getByRole("textbox", { name: "Mobile number" }).fill(syntheticPhoneDigits());
  await sheet.getByRole("textbox", { name: "Full name" }).fill(fullName);
  await fillAgeAndSettle(page, () => sheet.getByRole("textbox", { name: "Age" }).fill("41"));
  await sheet.getByRole("radio", { name: "Male", exact: true }).click();
  if (tick) await box.check();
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

test("12A-03: the reminder box ticked at registration records a staff-attested opt-in; unticking on the record withdraws it", async ({ page }) => {
  test.setTimeout(120_000);
  const { tenantA } = run();
  const fullName = `E2E Synthetic Reminders ${testTag()}`;

  await page.goto("/patients?new=1");
  await expect(page.getByRole("dialog", { name: "Register patient" })).toBeVisible({ timeout: 20_000 });
  await axeClean(page, "[data-register-patient-sheet]");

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

test("12A-03: registering with the reminder box unticked records no reminder consent", async ({ page }) => {
  test.setTimeout(90_000);
  const { tenantA } = run();
  const fullName = `E2E Synthetic NoReminders ${testTag()}`;
  await register(page, fullName, false);
  const [row] = await patientsByName(tenantA.id, fullName);
  expect(await reminderRecords(row.id)).toEqual([]);
});

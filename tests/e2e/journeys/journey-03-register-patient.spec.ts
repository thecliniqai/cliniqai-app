/**
 * TEST_STRATEGY journey 3 — the receptionist registers a patient (V2-08 08-02, R-12, R-19, P1-30, P1-42).
 *
 * As a receptionist: open the register sheet from the Patients list, enter mobile number, name, age and sex and register; the
 * patient's profile opens and the row is in the database. CLQ-17 (PO D1/D2, 2026-12-11): the sheet has no AI-objection control,
 * only the patient notice as text, so a new patient is "not objected" (`ai_processing_objected` false, no stamp). The objection is
 * then set on the record's Overview card (the state line reads "Not allowed", the stamp names the receptionist, one
 * `patient.ai_objection.set` audit row) and cleared again ("Allowed", one `.cleared` row). A nurse can set it but not clear it
 * (the Switch is disabled with the reason; the database rule is pgTAP gate_close_05b 9-12). A second entry with the
 * same mobile number and name shows the Smart Assist duplicate warning (AI-14: probably the same person; age and sex of the
 * candidate, so a family number stays readable), the same mobile with another name shows the information list, and "Use this
 * patient" opens the existing record: still one row. The sheet is axe-clean (0 serious or critical) at the
 * project's width (phone, tablet, desktop projects run the same journey); the interaction counts are written by the `ux`
 * counter (`test-results/m0/counts/journey-03-register-patient.json`, desktop-chrome) for the evidence.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { getAdminClient } from "../../helpers/supabase-admin";
import { expect, test } from "../fixtures";
import { patientsByName, run, seedPatient, syntheticPhoneDigits, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { awaitRegisterLinkHydrated, fillAgeAndSettle } from "../support/register-sheet";

test.use({ storageState: storageStatePath("receptionist") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const AI_LABEL = "Patient does not want AI used on their records";

async function objectionRow(patientId: string) {
  const { data, error } = await getAdminClient()
    .from("patients")
    .select("ai_processing_objected, objected_at, objection_recorded_by")
    .eq("id", patientId)
    .single();
  if (error) throw new Error(`patient read failed: ${error.code}`);
  return data;
}

async function objectionAudit(tenantId: string, patientId: string, action: string) {
  const { data, error } = await getAdminClient().from("audit_logs").select("actor_id").eq("tenant_id", tenantId).eq("action", action).eq("entity_id", patientId);
  if (error) throw new Error(`audit read failed: ${error.code}`);
  return data ?? [];
}

/** The record's Overview card: the Switch named by the objection label, and its state line. */
function aiCard(page: Page) {
  const overview = page.locator("[data-profile-overview]");
  return { toggle: overview.getByRole("switch", { name: AI_LABEL }), state: overview.locator("[data-ai-objection-state]") };
}

test("@golden journey 3: register (no AI objection at registration), set and clear it on the record; the same mobile and name again shows the duplicate banner and 'Use this patient'", async ({ page, ux }) => {
  // 09E-14a (F5): two loads of the Patients page, which lists every patient (638 rows late in a lane), on emulated WebKit.
  test.setTimeout(90_000);
  ux.flow("journey-03-register-patient", "Receptionist registers a patient (mobile, name, age, sex)");
  const { tenantA } = run();
  const fullName = `E2E Synthetic Journey3 ${testTag()}`;
  const phoneDigits = syntheticPhoneDigits();

  await page.goto("/patients");
  await awaitRegisterLinkHydrated(page);
  await ux.click(page.getByRole("link", { name: /Register patient/i }).first(), "Register Patient");
  const sheet = page.getByRole("dialog", { name: "Register patient" });
  // 09E-14a (F5): the sheet is a search-parameter route, so opening it is a client navigation that re-renders the Patients page, which lists EVERY patient (638 rows
  // late in a full lane, no pagination). The trace of the failing run shows the two `?new=1` RSC requests answered in under 70 ms and the dialog still absent
  // for 5 s: the commit waits for that re-render on emulated WebKit. Genuine slowness of the page, not a lost click (PO question 3).
  await expect(sheet).toBeVisible({ timeout: 20_000 });
  await expect(sheet.getByRole("textbox", { name: "Mobile number" })).toBeFocused();

  // CLQ-17 D1: the sheet holds the AI notice as plain text and no AI-objection control; it passes axe at this width.
  await expect(sheet.getByText(/You can ask the clinic not to use AI for your records/)).toBeVisible();
  await expect(sheet.getByRole("checkbox", { name: AI_LABEL })).toHaveCount(0);
  await expect(sheet.getByRole("switch", { name: AI_LABEL })).toHaveCount(0);
  await settleAnimations(page);
  const axe = await new AxeBuilder({ page }).include("[data-register-patient-sheet]").withTags(TAGS).analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);

  await ux.fill(sheet.getByRole("textbox", { name: "Mobile number" }), phoneDigits, "Mobile number");
  await ux.fill(sheet.getByRole("textbox", { name: "Full name" }), fullName, "Full name");
  await fillAgeAndSettle(page, () => ux.fill(sheet.getByRole("textbox", { name: "Age" }), "34", "Age"));
  await ux.click(sheet.getByRole("radio", { name: "Female" }), "Sex: Female");
  await ux.click(sheet.getByRole("button", { name: "Register patient" }), "Register patient");

  // The new patient's profile opens.
  await expect(page).toHaveURL(/\/patients\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1, name: fullName })).toBeVisible();
  ux.done();

  const rows = await patientsByName(tenantA.id, fullName);
  expect(rows).toHaveLength(1);
  expect(rows[0].phone).toBe(`+91${phoneDigits}`);
  const patientId = rows[0].id;
  const { data: stored } = await getAdminClient().from("patients").select("created_by").eq("id", patientId).single();
  expect(stored).toEqual({ created_by: tenantA.users.receptionist.id });
  // Registration never records an objection: the default is "not objected", with no stamp.
  expect(await objectionRow(patientId)).toEqual({ ai_processing_objected: false, objected_at: null, objection_recorded_by: null });
  expect(await objectionAudit(tenantA.id, patientId, "patient.ai_objection.set")).toEqual([]);

  // The record is where it is set: the Overview card says "Allowed", the receptionist turns the Switch on.
  const { toggle, state } = aiCard(page);
  await expect(state).toHaveText(/^Allowed, no objection recorded\./);
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(/Allowed, no objection recorded/);
  await toggle.click();
  await expect(toggle).toBeChecked({ timeout: 20_000 });
  await expect(state).toHaveText(/^Not allowed, patient objected on .+\. AI-assisted features stay off for this patient\./);
  const set = await objectionRow(patientId);
  expect(set).toMatchObject({ ai_processing_objected: true, objection_recorded_by: tenantA.users.receptionist.id });
  expect(set.objected_at).toBeTruthy();
  expect(await objectionAudit(tenantA.id, patientId, "patient.ai_objection.set")).toEqual([{ actor_id: tenantA.users.receptionist.id }]);
  await settleAnimations(page);
  const overviewAxe = await new AxeBuilder({ page }).include("[data-profile-overview]").withTags(TAGS).analyze();
  expect(overviewAxe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);

  // The front desk may clear it (AI §4.6): back to "Allowed", no objection time, the clearer recorded (000091 stamp), one `.cleared` row.
  await toggle.click();
  await expect(toggle).not.toBeChecked({ timeout: 20_000 });
  await expect(state).toHaveText(/^Allowed, no objection recorded\./);
  expect(await objectionRow(patientId)).toEqual({ ai_processing_objected: false, objected_at: null, objection_recorded_by: tenantA.users.receptionist.id });
  expect(await objectionAudit(tenantA.id, patientId, "patient.ai_objection.cleared")).toEqual([{ actor_id: tenantA.users.receptionist.id }]);

  // Second entry: the same mobile number shows the candidate with age and sex; "Use this patient" opens the record.
  await page.goto("/patients?new=1");
  const again = page.getByRole("dialog", { name: "Register patient" });
  await expect(again).toBeVisible({ timeout: 20_000 });
  await again.getByRole("textbox", { name: "Mobile number" }).fill(phoneDigits);
  await again.getByRole("textbox", { name: "Full name" }).fill(fullName);
  // The same mobile and name is probably the same person: Smart Assist (the clinic is entitled) says so as a warning with the
  // candidate's age and sex, never the whole number.
  const banner = again.getByRole("alert").filter({ hasText: "probably already registered" });
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await expect(banner).toContainText("Smart Assist");
  await expect(banner).toContainText(`Same mobile · ${fullName} · 34 y · F`);
  await expect(banner).toContainText(`•${phoneDigits.slice(-4)}`);
  await expect(banner).not.toContainText(phoneDigits);

  // The same mobile with another name is a family number: an information list (possible), not the warning.
  await again.getByRole("textbox", { name: "Full name" }).fill(`E2E Synthetic Family ${testTag()}`);
  const family = again.getByRole("status").filter({ hasText: "may already be registered" });
  await expect(family).toBeVisible({ timeout: 20_000 });
  await expect(family).toContainText(`Same mobile · ${fullName} · 34 y · F`);
  await expect(banner).toHaveCount(0);
  await again.getByRole("textbox", { name: "Full name" }).fill(fullName);
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await banner.getByRole("button", { name: /Use this patient/ }).click();
  await expect(page).toHaveURL(new RegExp(`/patients/${patientId}$`), { timeout: 20_000 });
  expect(await patientsByName(tenantA.id, fullName)).toHaveLength(1);
});

test.describe("nurse", () => {
  test.use({ storageState: storageStatePath("nurse") });

  test("journey 3: a nurse sets the AI objection on the record but cannot clear it (the Switch is disabled with the reason)", async ({ page }) => {
    test.setTimeout(90_000);
    const { tenantA } = run();
    const patient = await seedPatient(tenantA.id, tenantA.users.receptionist.id, `E2E Synthetic Journey3 Nurse ${testTag()}`);

    await page.goto(`/patients/${patient.id}`);
    const { toggle, state } = aiCard(page);
    await expect(state).toHaveText(/^Allowed, no objection recorded\./, { timeout: 20_000 });
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(toggle).toBeChecked({ timeout: 20_000 });
    await expect(state).toContainText("Not allowed, patient objected on");
    await expect(state).toContainText("Only a doctor, the front desk or the clinic owner can clear it.");
    await expect(toggle).toBeDisabled();
    expect(await objectionRow(patient.id)).toMatchObject({ ai_processing_objected: true, objection_recorded_by: tenantA.users.nurse.id });
    expect(await objectionAudit(tenantA.id, patient.id, "patient.ai_objection.set")).toEqual([{ actor_id: tenantA.users.nurse.id }]);
  });
});

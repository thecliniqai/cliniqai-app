/**
 * V2-11 11-06 (M5; FF-4, FF-7): the referral dialogs rebuilt on the V2-06 Dialog. From the patient record the owner opens
 * "Refer", issues a referral (the dialog closes with a toast; the row is written, status `sent`); in the referrals register "Close
 * loop" opens the close-loop dialog, Escape closes it with nothing written, and "Save and complete referral" moves the row to
 * `completed` (database checked; after a reload the row no longer offers Close loop). 11-07 (I M-1): issuing from the record writes no
 * second `patient.view` row (no revalidation re-renders the record). Both dialogs are named by their title, trap
 * focus (Radix), and have no serious or critical axe violation at 360, 820 and 1280 px. Synthetic data only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedPatient } from "../support/m0-data";
import { settleAnimations } from "../support/settle";
import { ownClinic, settled, WIDTHS } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function dialogAxeAtEveryWidth(page: Page, where: string): Promise<void> {
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    // axe reads computed colours: scanning during the Dialog's 200 ms open fade (or the submit button's enable fade) blends
    // the text toward the scrim and fails contrast that both ends pass (CI run 46374704518, close loop at 360: #3675ce on #e7edf6).
    await settleAnimations(page);
    const result = await new AxeBuilder({ page }).withTags(TAGS).include('[role="dialog"]').analyze();
    const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where} at ${size.width}`).toEqual([]);
  }
  await page.setViewportSize(WIDTHS[2]);
}

async function referralRows(patientId: string): Promise<{ id: string; status: string; closure_notes: string | null }[]> {
  const { data } = await getAdminClient()
    .from("referrals")
    .select("id, status, closure_notes")
    .eq("patient_id", patientId)
    .throwOnError();
  return (data ?? []) as { id: string; status: string; closure_notes: string | null }[];
}

test("issue a referral from the record, then close its loop from the register (both on the V2-06 Dialog)", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop-chrome", "one browser is enough for the dialog flow; axe owns the widths");
  const { owner, tag } = await ownClinic(page, "Referral dialogs");
  const patient = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic Referral Dialog ${tag}`);
  await page.setViewportSize(WIDTHS[2]);
  await page.goto(`/patients/${patient.id}`);
  await settled(page, "[data-profile-header]");

  await page.getByRole("button", { name: "Refer", exact: true }).click();
  const issue = page.getByRole("dialog", { name: "Issue Clinical Referral" });
  await expect(issue).toBeVisible();
  await issue.getByLabel("Doctor / Specialist Name").fill("Dr. Synthetic Cardiologist");
  await issue.getByLabel("Reason for Referral").fill("E2E synthetic reason: exertional chest discomfort");
  await dialogAxeAtEveryWidth(page, "issue referral");
  await issue.getByRole("button", { name: "Issue Referral & Generate Letter" }).click();

  // From the record the dialog closes on success and a toast names the specialist (the consult keeps its success view).
  await expect(issue).toBeHidden({ timeout: 20_000 });
  await expect(page.getByText("Referral to Dr. Synthetic Cardiologist created. It is in Referrals.")).toBeVisible();
  const [issued] = await referralRows(patient.id);
  expect(issued?.status).toBe("sent");
  // V2-11 11-07 (review I M-1): issuing from the record does not re-render it: one patient.view row (the opening), not two.
  const { data: views } = await getAdminClient()
    .from("audit_logs")
    .select("id")
    .eq("tenant_id", owner.tenantId)
    .eq("action", "patient.view")
    .eq("entity_id", patient.id)
    .throwOnError();
  expect((views ?? []).length, "patient.view rows after issuing a referral from the record").toBe(1);

  await page.goto("/referrals");
  await settled(page, "[data-referrals-register]");
  const row = page.locator("[data-referrals-register]").getByRole("row").filter({ hasText: "Synthetic Cardiologist" });
  await row.getByRole("button", { name: "Close loop" }).click();
  const close = page.getByRole("dialog", { name: "Close referral loop" });
  await expect(close).toBeVisible();
  await expect(close.getByLabel("Specialist findings and ongoing care plan")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(close).toBeHidden();
  expect((await referralRows(patient.id))[0]?.status).toBe("sent");

  await row.getByRole("button", { name: "Close loop" }).click();
  await close.getByLabel("Specialist findings and ongoing care plan").fill("E2E synthetic: echo normal, review in 3 months");
  await dialogAxeAtEveryWidth(page, "close loop");
  await close.getByRole("button", { name: "Save and complete referral" }).click();
  await expect(close).toBeHidden();
  await expect.poll(async () => (await referralRows(patient.id))[0]?.status).toBe("completed");
  expect((await referralRows(patient.id))[0]?.closure_notes).toBe("E2E synthetic: echo normal, review in 3 months");

  await page.reload();
  await settled(page, "[data-referrals-register]");
  const reloaded = page.locator("[data-referrals-register]").getByRole("row").filter({ hasText: "Synthetic Cardiologist" });
  await expect(reloaded.first()).toBeVisible();
  await expect(reloaded.getByRole("button", { name: "Close loop" })).toHaveCount(0);
});

/**
 * CLQ-43 (bug 3): a patient registered with a date of birth and no stored age. The record's Overview read only the stored `age` and showed
 * "Age: Not recorded"; it now reads the age from the date of birth (the clinic's today, DESIGN_SYSTEM §5 `42 y`), and the record header shows the same.
 * A record with neither still says "Not recorded". Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { ageInYears, todayInTz } from "@/lib/datetime";
import { ownClinic, settled } from "../registers/support";

test.use({ storageState: { cookies: [], origins: [] } });

async function seedPatient(tenantId: string, ownerId: string, fullName: string, dob: string | null): Promise<string> {
  const { data } = await getAdminClient()
    .from("patients")
    .insert({ tenant_id: tenantId, full_name: fullName, phone: "+919000071043", sex: "male", age: null, date_of_birth: dob, allergies: [], created_by: ownerId })
    .select("id")
    .single()
    .throwOnError();
  return (data as { id: string }).id;
}

const ageDetail = (page: import("@playwright/test").Page) =>
  page.locator("[data-profile-overview] dt", { hasText: /^Age$/ }).locator("xpath=following-sibling::dd[1]");

test("the Overview and the header read the age from the date of birth; none recorded still says so", async ({ page, consoleErrors }) => {
  const { owner, tag } = await ownClinic(page, "Overview age");
  const dob = "1975-11-20";
  const withDob = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic Age ${tag}`, dob);
  const without = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic No Age ${tag}`, null);
  const expected = `${ageInYears(dob, todayInTz("Asia/Kolkata"))} y`;

  await page.goto(`/patients/${withDob}`);
  await settled(page, "[data-profile-overview]");
  await expect(ageDetail(page)).toHaveText(expected);
  await expect(page.locator("[data-profile-header]")).toContainText(expected);
  await expect(page.locator("[data-profile-overview]")).toContainText("20 Nov 1975");

  await page.goto(`/patients/${without}`);
  await settled(page, "[data-profile-overview]");
  await expect(ageDetail(page)).toHaveText("Not recorded");
  expect(consoleErrors).toEqual([]);
});

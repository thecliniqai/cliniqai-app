/**
 * CLQ-43 (bug 4): the referrals register hydrates without a React error. The recording showed minified React error #418 (server HTML and client render
 * differ) on `/referrals`. Outbound rows of a clinic of the test's own, loaded fresh and after a reload, and the Received tab: no console error and no
 * page error at all. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedPatient } from "../support/m0-data";
import { ownClinic, settled } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

test("the referrals register loads with no console error (no hydration mismatch)", async ({ page, consoleErrors }) => {
  const { owner, tag } = await ownClinic(page, "Referrals console");
  const patient = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic Console Referral ${tag}`);
  // Sent late in the evening IST: the clinic date and the UTC date differ, which a zone mismatch between server and browser would show.
  const sentAt = new Date(Date.now() - 2 * 86_400_000);
  sentAt.setUTCHours(20, 15, 0, 0);
  await getAdminClient()
    .from("referrals")
    .insert({
      tenant_id: owner.tenantId,
      patient_id: patient.id,
      referring_doctor_id: owner.userId,
      referral_type: "out_of_network",
      referred_to_name: "Dr Synthetic Anita",
      referred_to_specialty: "ENT (Otolaryngology)",
      referred_to_facility: "Synthetic ENT Centre",
      reason_for_referral: "E2E synthetic reason: recurrent sore throat",
      provisional_diagnosis: "E2E synthetic provisional diagnosis",
      sent_at: sentAt.toISOString(),
    })
    .throwOnError();

  await page.goto("/referrals");
  await settled(page, "[data-referrals-register]");
  await expect(page.locator("[data-referrals-register] [data-referral-row]").filter({ visible: true })).toHaveCount(1);
  await page.reload();
  await settled(page, "[data-referrals-register]");
  await page.goto("/referrals?dir=inbound");
  await settled(page, "[data-referrals-register]");
  await expect(page.getByText("No referrals received yet").filter({ visible: true })).toBeVisible();
  expect(consoleErrors, "console errors on /referrals").toEqual([]);
});

/**
 * The referrals register (V2-11 11-01, D-1, D-2, 05 R-35): 52 outbound referrals of a clinic of the test's own (2 urgent); page 1 has 50 rows, Next by the
 * keyset cursor shows 2, Back returns; an urgency filter lands in the URL and survives a reload; the Received tab is `?dir=inbound`; the owner lists the
 * clinic in the referral directory (the tenant row changes and the switch stays on after a reload); a receptionist reads the clinical-records notice
 * with no rows. The register at 360, 820 and 1280 px has no serious or critical axe violation (desktop Chromium). Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedPatient } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { addMemberToTenant, seededUserPassword } from "../../helpers/tenants";
import { expectAxeClean, ownClinic, settled, WIDTHS } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

const rows = (page: Page) => page.locator("[data-referrals-register] [data-referral-row]").filter({ visible: true });

async function seedReferrals(tenantId: string, ownerId: string, tag: string): Promise<void> {
  const patient = await seedPatient(tenantId, ownerId, `E2E Synthetic Referred ${tag}`);
  const start = Date.now() - 60 * 60_000;
  await getAdminClient()
    .from("referrals")
    .insert(
      Array.from({ length: 52 }, (_, i) => ({
        tenant_id: tenantId,
        patient_id: patient.id,
        referring_doctor_id: ownerId,
        referral_type: "out_of_network",
        referred_to_name: `Dr Synthetic Specialist ${i}`,
        referred_to_specialty: "Cardiology",
        reason_for_referral: `E2E synthetic reason ${i}`,
        urgency: i < 2 ? "urgent" : "routine",
        sent_at: new Date(start + i * 1000).toISOString(),
      })),
    )
    .throwOnError();
}

test("page 1 of 50, Next by cursor, Back; an urgency filter in the URL; the Received tab; the directory opt-in", async ({ page }) => {
  const { owner, tag } = await ownClinic(page, "Referrals");
  await seedReferrals(owner.tenantId, owner.userId, tag);
  await page.goto("/referrals");
  await settled(page, "[data-referrals-register]");
  const pages = page.getByRole("navigation", { name: "Referral pages" });
  await expect(pages.getByText("Showing 1–50 of 52")).toBeVisible();
  await expect(rows(page)).toHaveCount(50);
  await pages.getByRole("link", { name: "Next" }).click();
  await expect(pages.getByText("Showing 51–52 of 52")).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  await page.goBack();
  await settled(page, "[data-referrals-register]");
  await expect(rows(page)).toHaveCount(50);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Urgency").selectOption("urgent");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/[?&]urgency=urgent\b/);
  await expect(rows(page)).toHaveCount(2);
  await page.reload();
  await settled(page, "[data-referrals-register]");
  await expect(rows(page)).toHaveCount(2);

  await page.getByRole("navigation", { name: "Referral direction" }).getByRole("link", { name: /Received/ }).click();
  await expect(page).toHaveURL(/[?&]dir=inbound\b/);
  await expect(page.getByText("No referrals received yet").filter({ visible: true })).toBeVisible();

  const directory = page.getByRole("switch", { name: "List this clinic in the referral directory" });
  await expect(directory).not.toBeChecked();
  await directory.click();
  await expect(directory).toBeChecked();
  await expect
    .poll(async () => (await getAdminClient().from("tenants").select("referral_directory_listed").eq("id", owner.tenantId).single()).data?.referral_directory_listed)
    .toBe(true);
  await page.reload();
  await settled(page, "[data-referrals-register]");
  await expect(page.getByRole("switch", { name: "List this clinic in the referral directory" })).toBeChecked();
});

test("a receptionist (no consultations:view) reads the clinical-records notice, no rows", async ({ page, browser }) => {
  const { owner, tag } = await ownClinic(page, "Referrals desk");
  await seedReferrals(owner.tenantId, owner.userId, tag);
  const receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const desk = await context.newPage();
  await uiSignIn(desk, { email: receptionist.userEmail, password: seededUserPassword() });
  await desk.goto("/referrals");
  await settled(desk, "[data-referrals-register]");
  await expect(desk.getByText("Referrals are clinical records")).toBeVisible();
  await expect(rows(desk)).toHaveCount(0);
  await context.close();
});

test("the register at 360, 820 and 1280 px: no serious or critical axe violation", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the a11y widths run on desktop Chromium");
  const { owner, tag } = await ownClinic(page, "Referrals axe");
  await seedReferrals(owner.tenantId, owner.userId, tag);
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await page.goto("/referrals");
    await settled(page, "[data-referrals-register]");
    await expect(rows(page)).toHaveCount(50);
    await expectAxeClean(page, `at ${size.width}px`);
  }
});

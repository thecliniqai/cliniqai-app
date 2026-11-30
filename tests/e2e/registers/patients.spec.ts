/**
 * The patient directory (V2-11 11-01, D-1, D-2): 55 patients of a clinic of the test's own; page 1 has 50 rows, Next (a link carrying the keyset cursor)
 * shows the other 5, a reload keeps page 2, Back returns to page 1; the search lands in the URL (`?q=`), finds the one patient by name and by mobile digits,
 * and survives a reload; the register at 360, 820 and 1280 px has no serious or critical axe violation (desktop Chromium). Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { expectAxeClean, ownClinic, settled, WIDTHS } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

const rows = (page: Page) => page.locator("[data-patients-register] [data-patient-row]").filter({ visible: true });

async function seedPatients(tenantId: string, ownerId: string, tag: string): Promise<void> {
  const start = Date.now() - 60 * 60_000;
  await getAdminClient()
    .from("patients")
    .insert(
      Array.from({ length: 55 }, (_, i) => ({
        tenant_id: tenantId,
        full_name: i === 0 ? `E2E Synthetic Zebrafinch ${tag}` : `E2E Synthetic Reg ${tag} ${String(i).padStart(2, "0")}`,
        phone: `+919000${String(70_000 + i).padStart(6, "0")}`,
        sex: "other",
        age: 30,
        allergies: [],
        created_by: ownerId,
        created_at: new Date(start + i * 1000).toISOString(),
      })),
    )
    .throwOnError();
}

test("page 1 of 50, Next by cursor, a reload keeps page 2, Back returns; the search lives in the URL", async ({ page }) => {
  const { owner, tag } = await ownClinic(page, "Directory");
  await seedPatients(owner.tenantId, owner.userId, tag);
  await page.goto("/patients");
  await settled(page, "[data-patients-register]");
  const pages = page.getByRole("navigation", { name: "Patient pages" });
  await expect(pages.getByText("Showing 1–50 of 55")).toBeVisible();
  await expect(rows(page)).toHaveCount(50);
  // Newest registration first.
  await expect(rows(page).first()).toHaveText(`E2E Synthetic Reg ${tag} 54`);

  await pages.getByRole("link", { name: "Next" }).click();
  await expect(pages.getByText("Showing 51–55 of 55")).toBeVisible();
  await expect(page).toHaveURL(/[?&]cursor=[A-Za-z0-9_-]+/);
  await expect(rows(page)).toHaveCount(5);
  await expect(rows(page).last()).toHaveText(`E2E Synthetic Zebrafinch ${tag}`);
  await page.reload();
  await settled(page, "[data-patients-register]");
  await expect(rows(page)).toHaveCount(5);
  await expect(pages.getByText("Showing 51–55 of 55")).toBeVisible();
  await page.goBack();
  await settled(page, "[data-patients-register]");
  await expect(pages.getByText("Showing 1–50 of 55")).toBeVisible();
  await expect(rows(page)).toHaveCount(50);

  const search = page.getByRole("searchbox", { name: "Search patients" });
  await search.fill("Zebrafinch");
  await expect(page).toHaveURL(/[?&]q=Zebrafinch\b/);
  await expect(rows(page)).toHaveText([`E2E Synthetic Zebrafinch ${tag}`]);
  await page.reload();
  await settled(page, "[data-patients-register]");
  await expect(search).toHaveValue("Zebrafinch");
  await expect(rows(page)).toHaveText([`E2E Synthetic Zebrafinch ${tag}`]);

  // Mobile digits (the first patient's number) find the same patient.
  await search.fill("9000070000");
  await expect(page).toHaveURL(/[?&]q=9000070000\b/);
  await expect(rows(page)).toHaveText([`E2E Synthetic Zebrafinch ${tag}`]);
  await search.fill("");
  await expect(page).not.toHaveURL(/q=/);
  await expect(rows(page)).toHaveCount(50);
});

test("the directory at 360, 820 and 1280 px: no serious or critical axe violation", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the a11y widths run on desktop Chromium");
  const { owner, tag } = await ownClinic(page, "Directory axe");
  await seedPatients(owner.tenantId, owner.userId, tag);
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await page.goto("/patients");
    await settled(page, "[data-patients-register]");
    await expect(rows(page)).toHaveCount(50);
    await expectAxeClean(page, `at ${size.width}px`);
  }
});

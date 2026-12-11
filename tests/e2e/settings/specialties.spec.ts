/**
 * CLQ-18 Part 1 (PO D1-D3, D5): the practice speciality picker on Settings -> Clinic.
 *
 * - With the platform default (general physician released only) the picker lists all six specialities; General Physician can be ticked, the other five
 *   are disabled and each says "Coming soon" (text, linked to its checkbox by aria-describedby). Ticking General Physician and saving stores it.
 * - The doctor's "Primary Clinical Specialty" select offers Dental and Pediatrics as disabled "(Coming soon)" options.
 * - A clinic that already stored Dental (before the gate) sees it ticked and disabled, "Coming soon", and a save keeps it (D2).
 * - axe (0 serious or critical); one column and no horizontal scroll at 360 px.
 * Every PR device. `platform_settings.enabled_specialties` is global: the file sets the platform default before each test and after the file.
 * Clinics of the test's own (synthetic).
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { psql } from "../../helpers/sql";
import { seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const COMING_SOON = ["Dental", "Gynaecology/Obstetrics", "Pediatrics", "Dermatology", "Orthopedics"];

const releaseDefault = () => psql(`update public.platform_settings set enabled_specialties = '{general_physician}' where id`);
const stored = (tenantId: string) => psql(`select array_to_string(specialties, ',') from public.tenants where id = '${tenantId}'`)[0] ?? "";

test.beforeEach(() => releaseDefault());
test.afterAll(() => releaseDefault());

async function openSettings(page: Page, opts: { stored?: string[] } = {}) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Specialties ${testTag()}`);
  if (opts.stored) {
    // A clinic that chose these while they were released (or before the gate, as the 000197 rename left it); then the release is withdrawn.
    psql(
      `update public.platform_settings set enabled_specialties = '{general_physician,${opts.stored.filter((k) => k !== "general_physician").join(",")}}' where id; ` +
        `update public.tenants set specialties = '{${opts.stored.join(",")}}' where id = '${owner.tenantId}'; ` +
        `update public.platform_settings set enabled_specialties = '{general_physician}' where id;`,
    );
  }
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/settings/clinic");
  await expect(page.getByRole("group", { name: "Practice Specialties" })).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page, "[data-clinic-settings-form]");
  return owner;
}

const picker = (page: Page) => page.getByRole("group", { name: "Practice Specialties" });

test("@golden all six specialities are listed; only General Physician can be chosen, the rest say Coming soon; the save stores it; axe and 360 px", async ({ page }) => {
  const owner = await openSettings(page);
  const group = picker(page);
  await expect(group.getByRole("checkbox")).toHaveCount(6);

  const gp = group.getByRole("checkbox", { name: "General Physician" });
  await expect(gp).toBeEnabled();
  for (const name of COMING_SOON) {
    const box = group.getByRole("checkbox", { name, exact: true });
    await expect(box, name).toBeDisabled();
    await expect(box, name).not.toBeChecked();
    await expect(box, name).toHaveAccessibleDescription("Coming soon");
  }
  await expect(group.getByText("Coming soon", { exact: true })).toHaveCount(5);

  // The doctor-level speciality: Dental and Pediatrics are offered as disabled "Coming soon" options.
  const doctorSelect = page.getByLabel("Primary Clinical Specialty");
  await expect(doctorSelect.locator("option", { hasText: "Dental (Coming soon)" })).toBeDisabled();
  await expect(doctorSelect.locator("option", { hasText: "Pediatrics (Coming soon)" })).toBeDisabled();
  await expect(doctorSelect.locator("option", { hasText: "General Physician" })).toBeEnabled();

  await gp.check();
  const save = page.getByRole("button", { name: "Save Clinic Settings" });
  await save.scrollIntoViewIfNeeded();
  await save.click();
  await expect(page.getByTestId("clinic-settings-save-status")).toHaveText(/^Saved · /, { timeout: 15_000 });
  expect(stored(owner.tenantId)).toBe("general_physician");

  await group.scrollIntoViewIfNeeded();
  const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);

  await page.setViewportSize({ width: 360, height: 800 });
  const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(scrolls, "horizontal scroll at 360 px").toBe(false);
  // One column at 360 px: every label starts at the same x.
  const xs = await group.locator("[data-specialty]").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
  expect(new Set(xs).size).toBe(1);
});

test("@golden a clinic that already stored Dental keeps it: ticked, disabled, Coming soon; a save keeps it (D2)", async ({ page }) => {
  const owner = await openSettings(page, { stored: ["general_physician", "dental"] });
  const dental = picker(page).getByRole("checkbox", { name: "Dental", exact: true });
  await expect(dental).toBeChecked();
  await expect(dental).toBeDisabled();
  await expect(dental).toHaveAccessibleDescription("Coming soon");

  const save = page.getByRole("button", { name: "Save Clinic Settings" });
  await save.scrollIntoViewIfNeeded();
  await save.click();
  await expect(page.getByTestId("clinic-settings-save-status")).toHaveText(/^Saved · /, { timeout: 15_000 });
  expect(stored(owner.tenantId)).toBe("general_physician,dental");
});

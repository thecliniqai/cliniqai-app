/**
 * CLQ-18 Part 2 (PO D4, D5): the consult's "Examination template" tiles follow the clinic's specialities (the session bootstrap's clinic.specialties).
 *
 * - A general physician clinic sees exactly Fever workup, GP general, Respiratory and Abdomen: no Dental, no Child.
 * - A saved Dental visit in that clinic still opens with Dental checked and the odontogram (the visit's current template is always kept).
 * - Releasing Dental (test-only SQL on loopback) and adding it to the clinic makes the Dental tile appear on the open consult without a reload (the
 *   clinic's settings version moves; the shell re-reads the bootstrap).
 * Every PR device. `platform_settings.enabled_specialties` is global: the file sets the platform default before each test and after the file.
 * A clinic of the test's own (synthetic): the practising owner is the doctor.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { seedPatient, seedVisit, testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { getAdminClient } from "../../helpers/supabase-admin";
import { psql } from "../../helpers/sql";
import { seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";

test.use({ storageState: { cookies: [], origins: [] } });

const GP_TILES = ["Fever workup", "GP general", "Respiratory", "Abdomen"];
const releaseDefault = () => psql(`update public.platform_settings set enabled_specialties = '{general_physician}' where id`);

test.beforeEach(() => releaseDefault());
test.afterAll(() => releaseDefault());

async function ownClinic(): Promise<SeededTenant> {
  const owner = await seedTenantWithOwner(`E2E Synthetic SpecTpl ${testTag()}`);
  await getAdminClient().from("memberships").update({ full_name: "E2E Synthetic SpecTpl Doctor" }).eq("tenant_id", owner.tenantId).eq("user_id", owner.userId);
  return owner;
}

async function openConsult(page: Page, clinic: SeededTenant, specialty: "general_physician" | "dental" = "general_physician") {
  const patient = await seedPatient(clinic.tenantId, clinic.userId, `E2E Synthetic SpecTpl Patient ${testTag()}`);
  const visitId = await seedVisit({ tenantId: clinic.tenantId, patientId: patient.id, doctorId: clinic.userId, createdBy: clinic.userId, status: "in_consultation" });
  if (specialty !== "general_physician") {
    const { error } = await getAdminClient().from("visits").update({ specialty }).eq("id", visitId);
    if (error) throw new Error(error.message);
  }
  await uiSignIn(page, { email: clinic.userEmail, password: seededUserPassword() });
  await page.goto(`/consultation/${visitId}`);
  await expect(page.getByLabel("History of Present Illness & Clinical Notes")).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page);
  return visitId;
}

const tiles = (page: Page) => page.getByRole("radiogroup", { name: "Examination template" }).getByRole("radio");
const tileNames = async (page: Page) =>
  (await tiles(page).evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()))).map((t) => GP_TILES.concat("Dental", "Child").find((n) => t.startsWith(n)) ?? t);

test("@golden a general physician clinic sees the four GP templates only", async ({ page }) => {
  const clinic = await ownClinic();
  await openConsult(page, clinic);
  await expect(tiles(page)).toHaveCount(4);
  expect(await tileNames(page)).toEqual(GP_TILES);
});

test("@golden a saved Dental visit keeps its tile, checked, with the odontogram", async ({ page }) => {
  const clinic = await ownClinic();
  await openConsult(page, clinic, "dental");
  const group = page.getByRole("radiogroup", { name: "Examination template" });
  await expect(group.getByRole("radio", { name: /^Dental/ })).toBeChecked();
  await expect(tiles(page)).toHaveCount(5);
  await expect(group.getByRole("radio", { name: /^Child/ })).toHaveCount(0);
  await expect(page.getByText("Interactive Odontogram (FDI Two-Digit Standard)")).toBeVisible();
});

test("@golden releasing Dental and adding it to the clinic shows the Dental tile on the open consult without a reload", async ({ page }) => {
  const clinic = await ownClinic();
  await openConsult(page, clinic);
  await expect(tiles(page)).toHaveCount(4);
  await page.waitForLoadState("networkidle");
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations += 1;
  });

  psql(`update public.platform_settings set enabled_specialties = '{general_physician,dental}' where id`);
  psql(`update public.tenants set specialties = '{general_physician,dental}' where id = '${clinic.tenantId}'`);
  // The clinic's settings version moved: a signal (or, with no socket, the check on resume, made here so the run never waits on a socket) has the
  // shell re-read the bootstrap. Neither reloads the page.
  await page.evaluate(() => {
    for (const value of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });

  const dental = page.getByRole("radiogroup", { name: "Examination template" }).getByRole("radio", { name: /^Dental/ });
  await expect(dental).toBeVisible({ timeout: 10_000 });
  await expect(dental).not.toBeChecked();
  expect(await tileNames(page)).toEqual([...GP_TILES, "Dental"]);
  expect(navigations, "no reload").toBe(0);
});

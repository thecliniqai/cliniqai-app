/**
 * The Rx field keeps what the doctor types while the diagnosis command's answer is applied (CI 46279704268, journey 6 on iphone-15: the first medicine
 * name "never reached the field" right after the likely-diagnosis tap; 11-NOTES "11-merge feature/v2 and CI fix pass 2").
 *
 * The diagnosis tap's server answer is held back (route interception of the Server Action POST) so it lands while the doctor types the medicine name, with
 * no wait between the tap and the typing and no server poll:
 *   - real key presses (the Rx field below the fold on a phone, focused by the tap a doctor makes);
 *   - Playwright's `fill` (one insertText, the step journey 6 uses), started the moment the answer is released.
 * The field must hold the whole name, still be focused, and the typeahead must offer the "Add" row for it; the diagnosis is then saved once.
 * Synthetic data only.
 */
import type { Page, Route } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { diagnosesOf, run, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { rxField } from "../support/rx-entry";

test.use({ storageState: storageStatePath("doctor") });

const DIAGNOSIS = "Viral Fever";

async function openConsult(page: Page): Promise<string> {
  const { tenantA } = run();
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic RxAfterDx ${testTag()}`);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "in_consultation",
  });
  await page.goto(`/consultation/${visitId}`);
  await awaitHydrated(page);
  await expect(page.getByRole("group", { name: "Quick OPD diagnoses" })).toBeVisible({ timeout: 20_000 });
  return visitId;
}

/**
 * The diagnosis tile wherever the consult shows it (11-07, CI 46326048421 on pixel-7 / iphone-15): once the run's doctor has signed visits with it
 * (journey 6 seeds that history; the phone projects run after desktop), the quick chip moves to "Likely" or "Your recent"
 * (`quickChipsBesideLearned` drops a chip the doctor's history already shows), as journey 6 taps it. One tap, the same diagnosis command.
 */
function diagnosisTile(page: Page) {
  const name = new RegExp(`^${DIAGNOSIS}`);
  return page
    .locator('[data-diagnosis-likely], [role="group"][aria-label="Your recent diagnoses"], [role="group"][aria-label="Quick OPD diagnoses"]')
    .getByRole("button", { name })
    .first();
}

/** Holds every Server Action POST to the consult page until `release()`; the held ones then continue in order. */
function holdActions(page: Page, visitId: string) {
  const held: Route[] = [];
  let holding = true;
  const ready = page.route(`**/consultation/${visitId}`, async (route) => {
    const req = route.request();
    if (holding && req.method() === "POST" && req.headers()["next-action"]) held.push(route);
    else await route.continue();
  });
  return {
    ready,
    count: () => held.length,
    release: async () => {
      holding = false;
      for (const r of held.splice(0)) await r.continue();
    },
  };
}

for (const mode of ["keys", "fill"] as const) {
  test(`@golden ${mode}: a medicine name typed while the diagnosis answer is applied stays in the Rx field`, async ({ page }) => {
    test.setTimeout(90_000);
    const visitId = await openConsult(page);
    const name = `E2E Synthetic RxAfterDx ${mode} ${testTag()}`;
    const hold = holdActions(page, visitId);
    await hold.ready;

    await diagnosisTile(page).click();
    await expect(page.getByRole("list", { name: "Diagnoses" })).toContainText(DIAGNOSIS);
    await expect.poll(() => hold.count(), { message: "the diagnosis command is held" }).toBeGreaterThan(0);

    const field = rxField(page.locator("#prescription"));
    if (mode === "keys") {
      await field.click();
      const half = Math.floor(name.length / 2);
      await field.pressSequentially(name.slice(0, half), { delay: 15 });
      const released = hold.release();
      await field.pressSequentially(name.slice(half), { delay: 15 });
      await released;
    } else {
      const released = hold.release();
      await field.fill(name);
      await released;
    }

    await expect(field).toHaveValue(name);
    await expect(field).toBeFocused();
    await expect(page.locator("#prescription").getByRole("option", { name: new RegExp(`^Add .${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.$`) })).toBeVisible({
      timeout: 10_000,
    });
    await expect.poll(() => diagnosesOf(visitId), { timeout: 15_000 }).toEqual([DIAGNOSIS]);
  });
}

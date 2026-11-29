/**
 * J-A7 idle local sign-out (V2-11 11-04; D-9, AUTH_REDESIGN §3.6, PWA R14; T-11-10). On a patient's record (a guarded screen):
 *   - while the tab is hidden the page is hidden (the app switcher's snapshot shows no patient data), shown again on return;
 *   - input resets the timer (9 minutes, a key press, 9 more minutes: still on the record);
 *   - 10 minutes without input: this device is signed out (its session row is gone) and lands on /login with the email
 *     prefilled; the next sign-in only needs the password;
 *   - Today is exempt: 11 minutes idle on /today leaves the user there.
 * The browser clock is Playwright's (`page.clock`), never a sleep. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { ownClinic } from "../registers/support";
import { awaitHydrated } from "../support/hydrated";
import { seedPatient } from "../../helpers/front-desk-commands";
import { psql } from "../../helpers/sql";

test.use({ storageState: { cookies: [], origins: [] } });

test("@golden J-A7: 10 idle minutes on a patient's record sign this device out to /login?email=; the page is hidden while the tab is", async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const { owner } = await ownClinic(page, "IdleA7");
  const patientId = await seedPatient(owner);
  await page.goto(`/patients/${patientId}`);
  await awaitHydrated(page, "[data-profile-header]");
  const sessionsBefore = Number(psql(`select count(*) from auth.sessions where user_id = '${owner.userId}'`)[0]);

  // PHI covered while hidden.
  const setVisibility = (state: "hidden" | "visible") =>
    page.evaluate((s) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await setVisibility("hidden");
  expect(await page.evaluate(() => document.documentElement.style.visibility)).toBe("hidden");
  await setVisibility("visible");
  expect(await page.evaluate(() => document.documentElement.style.visibility)).toBe("");

  // Input resets the timer.
  await page.clock.fastForward("09:00");
  await page.locator("[data-profile-header]").press("Shift");
  await page.clock.fastForward("09:00");
  await expect(page).toHaveURL(new RegExp(`/patients/${patientId}`));

  await page.clock.fastForward("01:05");
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
  expect(new URL(page.url()).searchParams.get("email")).toBe(owner.userEmail);
  await expect(page.getByLabel(/^Email/)).toHaveValue(owner.userEmail);
  // This device's session ended (the seed helper's own API session is another device and stays).
  expect(Number(psql(`select count(*) from auth.sessions where user_id = '${owner.userId}'`)[0])).toBe(sessionsBefore - 1);
});

test("J-A7: Today is exempt from the idle sign-out", async ({ page }) => {
  test.setTimeout(90_000);
  await page.clock.install();
  await ownClinic(page, "IdleToday");
  await expect(page).toHaveURL(/\/today$/);
  await page.clock.fastForward("11:00");
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/today$/);
  await page.reload();
  await expect(page).toHaveURL(/\/today$/);
});

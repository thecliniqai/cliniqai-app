/**
 * J-A7 idle local sign-out (V2-11 11-04; D-9, AUTH_REDESIGN §3.6, PWA R14; T-11-10). On a patient's record (a guarded screen):
 *   - while the tab is hidden the page is hidden (the app switcher's snapshot shows no patient data), shown again on return;
 *   - input resets the timer (9 minutes, a key press, 9 more minutes: still on the record);
 *   - 10 minutes without input: this device is signed out (its session row is gone) and lands on /login with the email
 *     prefilled from this tab's sessionStorage, never in the URL (11-07, review A L-4); the next sign-in only needs the password;
 *   - 11-07 (review I L-1): a return to the tab after the deadline with the background timer frozen (the wall clock moved, no
 *     timer fired) keeps the page covered and signs out at once;
 *   - Today is exempt: 11 minutes idle on /today leaves the user there (no sign-out request).
 * The browser clock is Playwright's (`page.clock`), never a sleep. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { ownClinic } from "../registers/support";
import { awaitHydrated } from "../support/hydrated";
import { seedPatient } from "../../helpers/front-desk-commands";
import { psql } from "../../helpers/sql";

test.use({ storageState: { cookies: [], origins: [] } });

test("@golden J-A7: 10 idle minutes on a patient's record sign this device out to /login (email prefilled, not in the URL); the page is hidden while the tab is", async ({ page }) => {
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
  expect(page.url(), "the email is never in the URL").not.toContain("email");
  await expect(page.getByLabel(/^Email/)).toHaveValue(owner.userEmail);
  // This device's session ended (the seed helper's own API session is another device and stays).
  expect(Number(psql(`select count(*) from auth.sessions where user_id = '${owner.userId}'`)[0])).toBe(sessionsBefore - 1);
});

test("J-A7 (11-07, I L-1): back to a hidden record after the deadline with no timer fired: still covered, then signed out", async ({ page }) => {
  test.setTimeout(120_000);
  await page.clock.install();
  const { owner } = await ownClinic(page, "IdleFrozen");
  const patientId = await seedPatient(owner);
  await page.goto(`/patients/${patientId}`);
  await awaitHydrated(page, "[data-profile-header]");
  const setVisibility = (state: "hidden" | "visible") =>
    page.evaluate((s) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await setVisibility("hidden");
  // The wall clock moves 11 minutes while no timer runs (a frozen background tab).
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + 11 * 60 * 1000);
  await setVisibility("visible");
  expect(await page.evaluate(() => document.documentElement.style.visibility), "the record stays covered on return").toBe("hidden");
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
  await expect(page.getByLabel(/^Email/)).toHaveValue(owner.userEmail);
});

test("J-A7: Today is exempt from the idle sign-out", async ({ page }) => {
  test.setTimeout(90_000);
  await page.clock.install();
  await ownClinic(page, "IdleToday");
  await expect(page).toHaveURL(/\/today$/);
  const signOuts: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/auth/signout")) signOuts.push(r.method());
  });
  await page.clock.fastForward("11:00");
  await page.reload();
  await expect(page).toHaveURL(/\/today$/);
  expect(signOuts, "no sign-out request from Today").toEqual([]);
});

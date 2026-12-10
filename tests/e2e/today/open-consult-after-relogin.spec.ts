/**
 * CLQ-6: after the session ran out and the doctor signed in again, "Open consult" on Today did nothing (a new tab
 * worked). The client router still held what it fetched while signed out (prefetches answered with a redirect to
 * /login), and the sign-in landed softly (`router.replace` + `refresh`), so those entries survived. Sign-in now lands
 * with a full-document navigation. The spec signs the doctor in through the UI, takes a patient into consultation,
 * loses the session on Today while the row's link is on screen, comes back through /login and opens the consult. Before
 * the fix the desktop run stayed on /login after a correct sign-in (the cached /today entry was the /login redirect).
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { readRunData, runPassword } from "../support/run-data";
import { todayName, seedWaitingToday } from "../support/today-data";
import { boardHydrated, filterToday, rowOf, showLane } from "../support/today-page";

test.use({ storageState: { cookies: [], origins: [] } });

async function signInThroughUi(page: Page, email: string): Promise<void> {
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.locator("#password").fill(runPassword());
  await submit.click();
}

/**
 * Follows the app's own nav link to `href` (a client-side navigation, no reload). The sidebar shows it on a wide screen; on a
 * phone the bottom bar can be hidden while the filter's keyboard is up, so the click goes to the link element itself.
 */
async function clickVisibleLink(page: Page, href: string): Promise<void> {
  const link = page.locator(`a[href="${href}"]`).first();
  await link.waitFor({ state: "attached" });
  await link.dispatchEvent("click");
}

test("CLQ-6: after the session is lost and the doctor signs in again, Open consult opens the consult", async ({ page, context }) => {
  test.setTimeout(120_000);
  const doctor = readRunData().tenantA.users.doctor;
  const { visitId, name } = await seedWaitingToday(todayName("Relogin"));

  await page.goto("/login");
  await signInThroughUi(page, doctor.email);
  await page.waitForURL((url) => url.pathname === "/today", { timeout: 30_000 });
  await page.locator("[data-today-board]").filter({ visible: true }).waitFor();
  await boardHydrated(page);

  // Call the patient in: the visit is now with the doctor, and Today shows "Open consult" for it.
  await filterToday(page, name);
  await page.getByRole("button", { name: `Call in ${name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/consultation/${visitId}$`), { timeout: 20_000 });

  await page.goto("/today");
  await page.locator("[data-today-board]").filter({ visible: true }).waitFor();
  await boardHydrated(page);
  await filterToday(page, name);
  await showLane(page, "Doctor");
  const openConsult = rowOf(page, name).getByRole("link", { name: `Open consult for ${name}` });
  await expect(openConsult).toBeVisible();

  // The session goes (as when it expires). Anything the router fetches from now on is answered with a redirect to /login.
  await context.clearCookies();
  // Once signed out, the router prefetches the app's links again (the consult among them) and keeps the /login it gets.
  const stalePrefetch = page.waitForResponse(
    (res) =>
      res.url().includes(`/consultation/${visitId}?`) &&
      res.request().headers()["next-router-prefetch"] !== undefined &&
      res.status() === 307,
    { timeout: 20_000 },
  );

  // The next soft navigation inside the app (Today's own link) lands on /login?next=/today.
  await clickVisibleLink(page, "/today");
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });
  expect((await stalePrefetch).headers()["location"]).toContain("/login");

  await signInThroughUi(page, doctor.email);
  await page.waitForURL((url) => url.pathname === "/today", { timeout: 30_000 });
  await page.locator("[data-today-board]").filter({ visible: true }).waitFor();
  await boardHydrated(page);
  await filterToday(page, name);
  await showLane(page, "Doctor");
  await rowOf(page, name).getByRole("link", { name: `Open consult for ${name}` }).click();
  await expect(page).toHaveURL(new RegExp(`/consultation/${visitId}$`), { timeout: 20_000 });
});

/**
 * Profile > Security (V2-11 11-04; AUTH_REDESIGN §3.6): "Sign out of all devices" across two contexts ends every session of
 * the user (auth.sessions empty), lands this device on /login, sends the other to /login on its next navigation and records
 * auth.sign_out_all; the last sign-in is shown; axe 0 serious/critical at 360, 820 and 1280 px (desktop Chromium).
 * Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { expectAxeClean, ownClinic, WIDTHS } from "../registers/support";
import { awaitHydrated } from "../support/hydrated";
import { otherDevice } from "../support/password-journeys";
import { seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";

test.use({ storageState: { cookies: [], origins: [] } });

test("Sign out of all devices ends every session (two contexts) and records auth.sign_out_all", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const { owner } = await ownClinic(page, "SignOutAll");
  const other = await otherDevice(browser, { email: owner.userEmail, password: seededUserPassword() });
  try {
    // The two browsers plus the seed helper's own API session.
    expect(Number(psql(`select count(*) from auth.sessions where user_id = '${owner.userId}'`)[0])).toBeGreaterThanOrEqual(2);
    await page.goto("/profile/security");
    await awaitHydrated(page, "[data-security-view]");
    await expect(page.locator("[data-last-sign-in]")).not.toContainText("not recorded");
    await page.getByRole("button", { name: "Sign out of all devices" }).click();
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
    expect(psql(`select count(*) from auth.sessions where user_id = '${owner.userId}'`)).toEqual(["0"]);
    expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.sign_out_all'`)).toEqual(["1"]);

    await other.page.goto("/patients");
    await other.page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
  } finally {
    await other.context.close();
  }
});

test("axe: the security page at 360, 820 and 1280 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "axe runs on desktop Chromium at three widths");
  test.setTimeout(120_000);
  await ownClinic(page, "SecurityAxe");
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await page.goto("/profile/security");
    await awaitHydrated(page, "[data-security-view]");
    await expectAxeClean(page, `/profile/security at ${size.width}`);
  }
});

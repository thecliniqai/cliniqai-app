/**
 * Owner email change (V2-11 11-04; AUTH_REDESIGN §3.7, D-11, D-16; T-11-07): Supabase secure email change on the local stack.
 * The owner (password just entered: most-sensitive recent auth passes) asks for a new address; Mailpit receives one code at the
 * current address and one at the new; both codes change the sign-in email (auth.users), the page shows it, auth.email_changed is
 * recorded and the old address gets the "email was changed" notice. A staff member sees the re-invite copy and no form.
 * Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { ownClinic } from "../registers/support";
import { awaitHydrated } from "../support/hydrated";
import { mailCount, newestCode, uiSignIn } from "../support/password-journeys";
import { addMemberToTenant, seededUserPassword } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { psql } from "../../helpers/sql";
import { LOCAL_MAILPIT_API_URL } from "../../setup/test-env";

test.use({ storageState: { cookies: [], origins: [] } });

test("the owner changes the sign-in email with a code from each address", async ({ page }) => {
  test.setTimeout(120_000);
  const { owner } = await ownClinic(page, "EmailChange");
  const newAddress = `e2e-new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const oldBefore = await mailCount(owner.userEmail);
  const newBefore = await mailCount(newAddress);

  await page.goto("/profile/security");
  await awaitHydrated(page, "[data-security-view]");
  const section = page.locator("[data-email-section]");
  await expect(section.locator("[data-current-email]")).toHaveText(owner.userEmail);
  await section.getByLabel("New sign-in email").fill(newAddress);
  await section.getByRole("button", { name: "Send codes" }).click();
  await expect(section.locator("[data-email-confirm]")).toBeVisible();

  const currentCode = await newestCode(owner.userEmail, oldBefore);
  const newCode = await newestCode(newAddress, newBefore);
  await section.getByLabel("Code sent to your current email").fill(currentCode);
  await section.getByLabel(`Code sent to ${newAddress}`).fill(newCode);
  await section.getByRole("button", { name: "Change email" }).click();
  await expect(section.locator("[data-current-email]")).toHaveText(newAddress);

  const { data } = await getAdminClient().auth.admin.getUserById(owner.userId);
  expect(data.user?.email).toBe(newAddress);
  expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.email_changed'`)).toEqual(["1"]);
  // The notice to the old address (D-16): the newest message there is the notice, not a code.
  await expect.poll(async () => {
    const res = await fetch(`${LOCAL_MAILPIT_API_URL}/api/v1/search?query=${encodeURIComponent(`to:"${owner.userEmail}"`)}`);
    const body = (await res.json()) as { messages?: Array<{ Subject: string }> };
    return (body.messages ?? []).map((m) => m.Subject);
  }, { timeout: 15_000 }).toContain("Your ClinicOS sign-in email was changed");

  // This device stays signed in, now under the new address.
  await page.reload();
  await awaitHydrated(page, "[data-security-view]");
  await expect(section.locator("[data-current-email]")).toHaveText(newAddress);
});

test("a staff member is told to ask the owner (re-invite); no email form", async ({ page }) => {
  const { owner } = await ownClinic(page, "EmailStaff");
  const nurse = await addMemberToTenant(owner.tenantId, "nurse");
  await page.context().clearCookies();
  await uiSignIn(page, { email: nurse.userEmail, password: seededUserPassword() });
  await page.goto("/profile/security");
  await awaitHydrated(page, "[data-security-view]");
  const section = page.locator("[data-email-section]");
  await expect(section.getByText("ask the clinic owner to remove you and invite the new address")).toBeVisible();
  await expect(section.getByLabel("New sign-in email")).toHaveCount(0);
});

/**
 * Journey 2, clinic onboarding (TEST_STRATEGY §7; V2-11 11-03): a new owner signs in, creates the clinic (`/clinic/new` → `create_clinic_with_owner`),
 * lands on onboarding billing; the trial is granted by the test (the trial checkout is V2-13b: the local stand-in is the same subscription row the
 * billing flow writes); the owner opens Settings → Team, invites a doctor; the email goes through the jobs runner to Mailpit; the doctor joins on
 * `/join`, signs in and lands on Today in the new clinic. @golden: desktop-chrome, pixel-7, iphone-15. Synthetic data only. 0 retries.
 */
import { randomBytes } from "node:crypto";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantSubscription } from "../../helpers/tenants";
import { guardedContext, uiSignIn } from "../support/password-journeys";
import { runPassword } from "../support/run-data";
import { settled } from "../registers/support";
import { invitationLink, inviteFromTeam, joinWithPassword } from "../support/team-journey";

test.use({ storageState: { cookies: [], origins: [] } });

test("@golden journey 2: create a clinic, invite a doctor, the doctor joins and lands on Today", async ({ page, browser, request }) => {
  const admin = getAdminClient();
  const tag = randomBytes(4).toString("hex");
  const ownerEmail = `e2e-journey2-owner-${tag}@example.test`;
  const created = await admin.auth.admin.createUser({ email: ownerEmail, password: runPassword(), email_confirm: true });
  expect(created.error).toBeNull();

  // Sign in: no clinic yet, so the app offers to create one.
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(ownerEmail);
  await page.getByLabel(/^Password/).fill(runPassword());
  await submit.click();
  await page.waitForURL((url) => url.pathname === "/clinic/new", { timeout: 30_000 });
  const clinicName = `E2E Synthetic Journey Two ${tag}`;
  await page.getByLabel(/^Clinic name/).fill(clinicName);
  await page.getByRole("button", { name: /Create/ }).click();
  await page.waitForURL((url) => url.pathname === "/onboarding/billing", { timeout: 30_000 });

  const { data: owned } = await admin.from("memberships").select("tenant_id, role, status").eq("user_id", created.data.user!.id).single();
  expect(owned).toMatchObject({ role: "owner", status: "active" });
  const tenantId = (owned as { tenant_id: string }).tenant_id;
  await seedTenantSubscription(tenantId, { status: "trialing" });

  await page.goto("/settings/team");
  await settled(page, "[data-team-view]");
  const doctorEmail = `e2e-journey2-doctor-${tag}@example.test`;
  await inviteFromTeam(page, doctorEmail, "doctor");
  const link = await invitationLink(request, doctorEmail);

  const doctor = await guardedContext(browser);
  try {
    const password = `J2-${randomBytes(12).toString("base64url")}-9`;
    await joinWithPassword(doctor.page, link, password);
    await uiSignIn(doctor.page, { email: doctorEmail, password });
    await expect(doctor.page).toHaveURL(/\/today/);
    const { data: m } = await admin.from("memberships").select("role, status").eq("tenant_id", tenantId).eq("role", "doctor");
    expect(m).toEqual([{ role: "doctor", status: "active" }]);
  } finally {
    await doctor.context.close();
  }
});

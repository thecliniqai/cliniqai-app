/**
 * J-A11 owner TOTP (V2-11 11-04; AUTH-08 clinic side, D-11, D-12, D-13; AUTH_REDESIGN §4.6; T-11-05, T-11-06):
 *   1. a new owner signs in: the shell offers two-step sign-in ("Protect your clinic"); Set up -> Profile > Security: the QR
 *      and key, the first code (RFC 6238 helper on the key, tests/helpers/totp.ts) turns it on (factor verified in the
 *      database, auth.mfa_enrolled recorded);
 *   2. sign out, sign in again: after the password the login asks for the code; the code lands on Today with an aal2 session;
 *   3. another device that stops after the password (aal1) asks to make a doctor an admin: the server refuses, the re-auth
 *      dialog asks for the authenticator code, and with it the same save goes through (the role in the database);
 *   4. 11-07b: a device whose password sign-in predates the factor's enrolment by more than 10 minutes (its amr moved 30 minutes back,
 *      as a second device signed in before TOTP was turned on): the dialog asks for the password AND a code (the code alone would
 *      not do), and with both the save goes through.
 * Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { ownClinic } from "../registers/support";
import { awaitHydrated } from "../support/hydrated";
import { guardedContext } from "../support/password-journeys";
import { ageDevice } from "../support/reauth";
import { addMemberToTenant, seededUserPassword } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { psql } from "../../helpers/sql";
import { totpCode } from "../../helpers/totp";

test.use({ storageState: { cookies: [], origins: [] } });

/** A code from a 30 s window no earlier code of this test used (GoTrue may refuse a code twice); waits for the next window when needed. */
async function nextCode(secret: string, used: Set<string>): Promise<string> {
  for (let i = 0; i < 40; i += 1) {
    const left = 30 - (Math.floor(Date.now() / 1000) % 30);
    const code = totpCode(secret);
    if (!used.has(code) && left > 4) {
      used.add(code);
      return code;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("no fresh TOTP window");
}

async function passwordStep(page: Page, email: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
}

test("@golden J-A11: an owner enrols TOTP; sign-in asks for the code; a role grant on an aal1 session asks for it again", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const used = new Set<string>();
  const { owner } = await ownClinic(page, "OwnerTotp");

  // 1. The prompt, then enrolment.
  const prompt = page.locator("[data-totp-prompt]");
  await expect(prompt).toBeVisible();
  await prompt.getByRole("link", { name: /Set up/ }).click();
  await page.waitForURL((url) => url.pathname === "/profile/security");
  await awaitHydrated(page, "[data-security-view]");
  const section = page.locator("[data-totp-section]");
  await section.getByRole("button", { name: "Set up two-step sign-in" }).click();
  await expect(section.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  const secret = (await section.locator("[data-totp-secret]").textContent())!.trim();
  await section.getByLabel("Code from the app").fill(await nextCode(secret, used));
  await section.getByRole("button", { name: "Turn on" }).click();
  await expect(section.getByText("On", { exact: true })).toBeVisible();
  expect(psql(`select count(*) from auth.mfa_factors where user_id = '${owner.userId}' and status = 'verified' and factor_type = 'totp'`)).toEqual(["1"]);
  expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.mfa_enrolled'`)).toEqual(["1"]);
  await page.reload();
  await awaitHydrated(page, "[data-security-view]");
  await expect(section.getByText("On", { exact: true })).toBeVisible();

  // 2. Sign out; sign in asks for the code.
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/login");
  await passwordStep(page, owner.userEmail);
  const codeField = page.getByLabel("Authenticator code");
  await expect(codeField).toBeVisible();
  await codeField.fill(await nextCode(secret, used));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL((url) => url.pathname === "/today", { timeout: 30_000 });
  expect(psql(`select string_agg(aal::text, ',') from auth.sessions where user_id = '${owner.userId}'`)).toEqual(["aal2"]);
  expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.sign_in' and method = 'totp' and aal = 'aal2'`)).toEqual(["1"]);

  // 3. Another device stops after the password (aal1); an admin grant asks for the code.
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  const { data: membership } = await getAdminClient()
    .from("memberships")
    .select("id")
    .eq("tenant_id", owner.tenantId)
    .eq("user_id", doctor.userId)
    .single()
    .throwOnError();
  const other = await guardedContext(browser);
  try {
    await passwordStep(other.page, owner.userEmail);
    await expect(other.page.getByLabel("Authenticator code")).toBeVisible();
    await other.page.goto("/settings/team");
    await awaitHydrated(other.page, "[data-team-view]");
    const row = other.page.locator(`[data-member-row="${(membership as { id: string }).id}"]`);
    await row.getByRole("button", { name: /^Change role/ }).click();
    await other.page.locator("#role-name").fill("Synthetic Doctor");
    await other.page.locator("#role-select").selectOption("admin");
    await other.page.getByRole("button", { name: "Save" }).click();
    const reauth = other.page.locator("[data-reauth-dialog]");
    await expect(reauth).toBeVisible();
    expect(psql(`select role from public.memberships where id = '${(membership as { id: string }).id}'`)).toEqual(["doctor"]);
    await reauth.getByLabel("Authenticator code").fill(await nextCode(secret, used));
    await reauth.getByRole("button", { name: "Confirm" }).click();
    await expect(other.page.getByText("Saved.")).toBeVisible();
    expect(psql(`select role from public.memberships where id = '${(membership as { id: string }).id}'`)).toEqual(["admin"]);
    expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.reauthenticated' and method = 'totp'`)).toEqual(["1"]);
  } finally {
    await other.context.close();
  }

  // 4. 11-07b: a device older than the factor: the password AND a code.
  const nurse = await addMemberToTenant(owner.tenantId, "nurse");
  const nurseMembership = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${nurse.userId}'`)[0]!;
  const older = await guardedContext(browser);
  try {
    await passwordStep(older.page, owner.userEmail);
    await expect(older.page.getByLabel("Authenticator code")).toBeVisible();
    await ageDevice(older.context, 30);
    await older.page.goto("/settings/team");
    await awaitHydrated(older.page, "[data-team-view]");
    const row = older.page.locator(`[data-member-row="${nurseMembership}"]`);
    await row.getByRole("button", { name: /^Change role/ }).click();
    await older.page.locator("#role-name").fill("Synthetic Nurse");
    await older.page.locator("#role-select").selectOption("admin");
    await older.page.getByRole("button", { name: "Save" }).click();
    const reauth = older.page.locator("[data-reauth-dialog]");
    await expect(reauth).toBeVisible();
    await expect(reauth).toContainText("This change needs your password and a fresh code from your authenticator app.");
    expect(psql(`select role from public.memberships where id = '${nurseMembership}'`)).toEqual(["nurse"]);
    await reauth.locator("#reauth-password").fill(seededUserPassword());
    await reauth.getByLabel("Authenticator code").fill(await nextCode(secret, used));
    await reauth.getByRole("button", { name: "Confirm" }).click();
    await expect(older.page.getByText("Saved.")).toBeVisible();
    expect(psql(`select role from public.memberships where id = '${nurseMembership}'`)).toEqual(["admin"]);
    expect(psql(`select count(*) from ops.auth_events where user_id = '${owner.userId}' and event = 'auth.reauthenticated' and method = 'password'`)).toEqual(["1"]);
  } finally {
    await older.context.close();
  }
});

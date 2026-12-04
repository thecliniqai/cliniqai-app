/**
 * V2-13c platform portal e2e support (13C-01 access, 13C-02 tenant actions and Plans & prices). Synthetic data only.
 *
 * - {@link nextCode}: a TOTP code from a 30 s window no earlier code of the test used (GoTrue may refuse a code twice).
 * - {@link passwordToPlatform} / {@link enrolThroughPage}: the UI steps the access spec drives (password with ?next=/platform; one
 *   enrolment on the MFA page).
 * - {@link createPlatformAdmin}: a run user with a `platform_admins` row (inserted as postgres: no API role may write it) and two
 *   verified TOTP factors enrolled through GoTrue's MFA API on the user's own session ("Phone", then "Backup" at aal2), the D-3
 *   portal precondition without the MFA page. The run teardown removes the user, its admin row and the run's audit rows.
 * - {@link signInPlatformAdmin}: password, then the login page's authenticator step (aal2), then the clinic list.
 */
import { expect } from "../fixtures";
import { createUnlinkedUser, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { totpCode } from "../../helpers/totp";
import type { Page } from "@playwright/test";

export async function nextCode(secret: string, used: Set<string>): Promise<string> {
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

export async function passwordToPlatform(page: Page, email: string): Promise<void> {
  await page.goto("/login?next=%2Fplatform");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
}

export async function enrolThroughPage(page: Page, used: Set<string>): Promise<string> {
  const panel = page.locator("[data-platform-mfa]");
  await panel.getByRole("button", { name: "Set up" }).click();
  await expect(panel.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  const secret = (await panel.locator("[data-platform-mfa-secret]").textContent())!.trim();
  await panel.getByLabel("Code from the app").fill(await nextCode(secret, used));
  await panel.getByRole("button", { name: "Turn on" }).click();
  return secret;
}

export interface PlatformAdmin {
  userId: string;
  userEmail: string;
  /** The secret of the factor the login page challenges (the first verified one GoTrue lists). */
  secret: string;
  /** Codes already used for this admin's factors. */
  used: Set<string>;
}

export async function createPlatformAdmin(): Promise<PlatformAdmin> {
  const user = await createUnlinkedUser();
  psql(`insert into public.platform_admins (user_id) values ('${user.userId}')`);
  const used = new Set<string>();
  const enrol = async (name: string): Promise<string> => {
    const { data, error } = await user.client.auth.mfa.enroll({ factorType: "totp", friendlyName: name });
    if (error || !data) throw new Error(`TOTP enrolment failed: ${error?.message ?? "no data"}`);
    const { error: verifyError } = await user.client.auth.mfa.challengeAndVerify({ factorId: data.id, code: await nextCode(data.totp.secret, used) });
    if (verifyError) throw new Error(`TOTP verification failed: ${verifyError.message}`);
    return data.totp.secret;
  };
  const secrets = new Map<string, string>();
  for (const name of ["Phone", "Backup"]) {
    const s = await enrol(name);
    secrets.set(name, s);
  }
  expect(psql(`select count(*) from auth.mfa_factors where user_id = '${user.userId}' and status = 'verified'`)).toEqual(["2"]);
  // The login page challenges the FIRST verified factor GoTrue lists (app/(auth)/login/page.tsx), and GoTrue's order of two factors
  // is not their enrolment order: sign in with the secret of the factor that the same list puts first.
  const { data: list, error } = await user.client.auth.mfa.listFactors();
  if (error) throw new Error(`listFactors failed: ${error.message}`);
  const first = list.totp.find((f) => f.status === "verified");
  const secret = first?.friendly_name ? secrets.get(first.friendly_name) : undefined;
  if (!secret) throw new Error("no verified factor listed");
  return { userId: user.userId, userEmail: user.userEmail, secret, used };
}

export async function signInPlatformAdmin(page: Page, admin: PlatformAdmin): Promise<void> {
  await passwordToPlatform(page, admin.userEmail);
  const code = page.getByLabel("Authenticator code");
  await expect(code).toBeVisible();
  await code.fill(await nextCode(admin.secret, admin.used));
  await page.getByRole("button", { name: "Verify" }).click();
  // The login page goes to ?next=/platform, which redirects to the clinic list: wait for that last hop (a goto while the redirect is
  // in flight is interrupted on WebKit).
  await page.waitForURL((url) => url.pathname === "/platform/tenants", { timeout: 30_000 });
  await expect(page.locator("[data-platform-tenants]")).toBeVisible();
}

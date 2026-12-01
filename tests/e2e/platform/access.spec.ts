/**
 * V2-13c 13C-01 (SUB-09 portal shell, AUTH-08 platform side; SUB §9.2, AUTH §4.6; D-1, D-3; T-13C-01, T-13C-07). Tracer and
 * portal access, desktop-first:
 *   1. a signed-in clinic owner (not a platform admin) opening /platform gets the 404 page (no hint the portal exists);
 *   2. a new platform admin (no factor) signs in with ?next=/platform: the MFA page; enrols "Phone" (QR + key, code from the RFC 6238
 *      helper), then "Backup" (two factors, D-3); the portal opens on the clinic list, where a seeded clinic shows its status;
 *   3. the same admin on another device stops after the password (aal1): /platform asks for a code; the code opens the list;
 *   4. 30 minutes without input on a portal screen (page clock): signed out to /login.
 * Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { guardedContext } from "../support/password-journeys";
import { ownClinic } from "../registers/support";
import { createUnlinkedUser, seededUserPassword, seedTenantSubscription, seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { totpCode } from "../../helpers/totp";
import type { Page } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

/** A code from a 30 s window no earlier code of this test used (GoTrue may refuse a code twice). */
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

async function passwordToPlatform(page: Page, email: string): Promise<void> {
  await page.goto("/login?next=%2Fplatform");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
}

async function enrol(page: Page, used: Set<string>): Promise<string> {
  const panel = page.locator("[data-platform-mfa]");
  await panel.getByRole("button", { name: "Set up" }).click();
  await expect(panel.getByRole("img", { name: "QR code for your authenticator app" })).toBeVisible();
  const secret = (await panel.locator("[data-platform-mfa-secret]").textContent())!.trim();
  await panel.getByLabel("Code from the app").fill(await nextCode(secret, used));
  await panel.getByRole("button", { name: "Turn on" }).click();
  return secret;
}

test("@golden 13C-01: non-admin 404; admin enrols two factors; aal1 device asks for a code; idle sign-out", async ({ page, browser }) => {
  test.setTimeout(300_000);
  const used = new Set<string>();

  // 1. A clinic owner is not an admin: /platform is a 404.
  const { owner } = await ownClinic(page, "PlatformOutsider");
  const notFound = await page.goto("/platform");
  expect(notFound?.status()).toBe(404);
  await expect(page.locator("[data-platform-portal]")).toHaveCount(0);
  await page.context().clearCookies();

  // A clinic the admin will see, with a known status.
  const clinic = await seedTenantWithOwner(`E2E Synthetic Platform Tracer ${Date.now()}`);
  await seedTenantSubscription(clinic.tenantId, { status: "trialing" });
  expect(owner.tenantId).not.toBe(clinic.tenantId);

  // 2. A new admin (no factor): MFA page, two enrolments, then the list.
  const admin = await createUnlinkedUser();
  psql(`insert into public.platform_admins (user_id) values ('${admin.userId}')`);
  await passwordToPlatform(page, admin.userEmail);
  await page.waitForURL((url) => url.pathname === "/platform/mfa", { timeout: 30_000 });
  await awaitHydrated(page, "[data-platform-mfa]");
  await expect(page.getByText("Authenticators set up: 0 of 2")).toBeVisible();
  const phone = await enrol(page, used);
  await expect(page.getByText("Authenticators set up: 1 of 2")).toBeVisible();
  await enrol(page, used);
  await page.waitForURL((url) => url.pathname === "/platform/tenants", { timeout: 30_000 });
  expect(
    psql(`select string_agg(friendly_name, ',' order by created_at) from auth.mfa_factors where user_id = '${admin.userId}' and status = 'verified'`),
  ).toEqual(["Phone,Backup"]);
  const row = page.locator(`[data-tenant-row="${clinic.tenantId}"]`);
  await expect(row).toBeVisible();
  await expect(row.locator("[data-tenant-status]")).toHaveText("Free trial");
  expect(psql(`select count(*) > 0 from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'tenant.list' and channel = 'ui'`)).toEqual(["t"]);

  // 3. Another device stops after the password (aal1): the code first.
  const other = await guardedContext(browser);
  try {
    await passwordToPlatform(other.page, admin.userEmail);
    // The login page itself asks for the code of a user with a factor (V2-11); skip it and open the portal at aal1.
    await expect(other.page.getByLabel("Authenticator code")).toBeVisible();
    await other.page.goto("/platform");
    await other.page.waitForURL((url) => url.pathname === "/platform/mfa");
    await awaitHydrated(other.page, "[data-platform-mfa]");
    const verify = other.page.locator("[data-platform-mfa-verify]");
    await verify.getByLabel("Code from the app").fill(await nextCode(phone, used));
    await verify.getByRole("button", { name: "Verify" }).click();
    await other.page.waitForURL((url) => url.pathname === "/platform/tenants", { timeout: 30_000 });
    await expect(other.page.locator(`[data-tenant-row="${clinic.tenantId}"]`)).toBeVisible();
  } finally {
    await other.context.close();
  }

  // 4. Idle 30 minutes on a portal screen: signed out (page clock).
  await page.clock.install();
  await page.goto("/platform/tenants");
  await expect(page.locator(`[data-tenant-row="${clinic.tenantId}"]`)).toBeVisible();
  await page.clock.runFor(29 * 60 * 1000);
  expect(new URL(page.url()).pathname).toBe("/platform/tenants");
  await page.clock.runFor(2 * 60 * 1000);
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
});

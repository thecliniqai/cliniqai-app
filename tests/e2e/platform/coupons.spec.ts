/**
 * V2-13c 13C-05 (SUB-COUPON-06; SUB §14.3, §14.5; T-13C-01, T-13C-02, T-13C-06): the portal's Coupons screen. A platform admin
 * (two factors, aal2):
 *   1. creates a UAT campaign (free until a date) through the form: the row exists with the admin as creator, an audit row;
 *   2. generates 3 codes assigned to 3 synthetic emails (one is a trialing clinic owner's): the codes are shown once and the CSV
 *      downloads with each code and its email; after a reload the page shows counts only, never a code;
 *   3. applies the owner's code to that clinic from the clinic page ("Apply a code"): a reserved admin redemption that the owner
 *      re-confirms; the coupon page lists it with the clinic's name;
 *   4. pauses the campaign (status paused, audited).
 * axe clean on both pages. Synthetic data only; 0 retries.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean } from "../registers/support";
import { seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { testTag } from "../support/m0-data";
import { createPlatformAdmin, signInPlatformAdmin } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

/** yyyy-mm-dd of today + n days in IST (the form's date inputs are IST days). */
const istDay = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

test("@golden 13C-05: UAT campaign, codes shown once with CSV, apply to a clinic, pause", async ({ page }) => {
  test.setTimeout(240_000);
  const tag = testTag();
  const clinic = await seedTenantWithOwner(`E2E Synthetic Coupon Portal ${tag}`);
  const emails = [clinic.userEmail.toLowerCase(), `uat-a-${Date.now()}@example.test`, `uat-b-${Date.now()}@example.test`];
  const name = `E2E UAT ${tag}`.slice(0, 60);

  const admin = await createPlatformAdmin();
  await signInPlatformAdmin(page, admin);
  await page.goto("/platform/coupons");
  await awaitHydrated(page, "[data-platform-coupons]");
  await expectAxeClean(page, "coupons list");

  let couponId = "";
  await test.step("create a UAT campaign", async () => {
    const form = page.locator("[data-create-coupon]");
    await form.getByLabel(/^Name/).fill(name);
    await form.getByLabel(/^Codes can be redeemed until/).fill(istDay(30));
    await form.getByLabel(/^Free until/).fill(istDay(90));
    await form.getByRole("button", { name: "Create campaign" }).click();
    await page.waitForURL((url) => /^\/platform\/coupons\/[0-9a-f-]{36}$/.test(url.pathname));
    couponId = page.url().split("/").pop()!;
    await awaitHydrated(page, `[data-platform-coupon="${couponId}"]`);
    expect(psql(`select kind || '|' || purpose || '|' || status || '|' || created_by from billing_internal.coupons where id = '${couponId}'`)).toEqual([
      `uat|uat|active|${admin.userId}`,
    ]);
    expect(psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action like 'coupon.%' and channel = 'ui'`)[0]).not.toBe("0");
  });

  let codes: string[] = [];
  await test.step("generate 3 assigned codes: shown once, CSV downloaded", async () => {
    const form = page.locator("[data-generate-codes]");
    await form.getByLabel(/^How many/).fill("3");
    await form.getByLabel(/^Assigned email/).fill(emails.join("\n"));
    await form.getByRole("button", { name: "Generate" }).click();
    const shown = form.locator("[data-generated-code]");
    await expect(shown).toHaveCount(3);
    codes = (await shown.allTextContents()).map((c) => c.trim());
    const download = page.waitForEvent("download");
    await form.getByRole("button", { name: "Download CSV" }).click();
    const file = await (await download).path();
    const lines = readFileSync(file!, "utf8").trim().split(/\r\n/);
    expect(lines[0]).toBe('"code","assigned_email"');
    expect(lines.slice(1)).toEqual(codes.map((c, i) => `"${c}","${emails[i]}"`));
    expect(psql(`select count(*) from billing_internal.coupon_codes where coupon_id = '${couponId}' and assigned_email is not null`)).toEqual(["3"]);
    await expectAxeClean(page, "coupon detail with codes");

    await page.reload();
    await awaitHydrated(page, `[data-platform-coupon="${couponId}"]`);
    await expect(page.locator("[data-code-counts]")).toContainText("3 codes");
    const html = await page.content();
    for (const code of codes) expect(html).not.toContain(code);
  });

  await test.step("apply the owner's code to the clinic", async () => {
    const ownerCode = psql(`select code from billing_internal.coupon_codes where coupon_id = '${couponId}' and assigned_email = '${emails[0]}'`)[0]!;
    // Shown grouped for reading (ABCD-EFGH-IJKL), stored normalised (13B-06 normalise_code).
    expect(codes.map((c) => c.replace(/[\s-]/g, ""))).toContain(ownerCode);
    await page.goto(`/platform/tenants/${clinic.tenantId}`);
    await awaitHydrated(page, `[data-platform-tenant="${clinic.tenantId}"]`);
    await page.getByRole("button", { name: "Apply a code" }).click();
    const dialog = page.locator("[data-apply-coupon]");
    await dialog.getByLabel(/^Code/).fill(ownerCode);
    await dialog.getByLabel(/^Reason/).fill("Synthetic: UAT tester onboarding");
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(
      psql(`select status || '|' || channel || '|' || reconfirm || '|' || applied_by from billing_internal.coupon_redemptions where tenant_id = '${clinic.tenantId}'`),
    ).toEqual([`reserved|admin|true|${admin.userId}`]);

    await page.goto(`/platform/coupons/${couponId}`);
    await awaitHydrated(page, `[data-platform-coupon="${couponId}"]`);
    const row = page.locator('[data-redemption="reserved"]');
    await expect(row).toContainText(clinic.tenantName);
    await expect(row).toContainText("admin");
  });

  await test.step("pause the campaign", async () => {
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    const dialog = page.locator("[data-coupon-status-paused]");
    await dialog.getByLabel(/^Reason/).fill("Synthetic: UAT round closed");
    await dialog.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("[data-coupon-status]")).toHaveText("paused");
    expect(psql(`select status from billing_internal.coupons where id = '${couponId}'`)).toEqual(["paused"]);
  });
});

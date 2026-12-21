/**
 * CLQ-33 in the browser: Settings → Clinic → Clinic logo (owner and admin only).
 *   1. The owner uploads a logo (a wide image with white margins, made by the browser's canvas): the browser trims and fits it, the preview shows,
 *      "Save logo" stores it (the clinic records a write-once object in its own folder, the SHA-256 of its bytes, and an audit row); replacing it
 *      queues the old object for deletion; removing it clears the clinic's logo. The card is axe-clean at 360, tablet and desktop width, and the
 *      upload button stays inside the viewport.
 *   2. A doctor and a receptionist see no logo card, and the database refuses their direct calls (command and storage upload).
 * Synthetic data only. 0 retries.
 */
import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { settleAnimations } from "../support/settle";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { testTag } from "../support/m0-data";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
}

async function axeClean(page: Page, selector: string, label: string): Promise<void> {
  await settleAnimations(page);
  const axe = await new AxeBuilder({ page }).withTags(TAGS).include(selector).analyze();
  const blocking = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), label).toEqual([]);
}

/** A logo as a clinic would scan it: white paper around a dark wordmark band, 1600 x 900 (the browser trims and fits it). */
async function logoImage(page: Page, color: string): Promise<Buffer> {
  const base64 = await page.evaluate((fill) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 900;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 1600, 900);
    ctx.fillStyle = fill;
    ctx.fillRect(300, 350, 900, 200);
    ctx.beginPath();
    ctx.arc(1300, 450, 100, 0, Math.PI * 2);
    ctx.fill();
    return canvas.toDataURL("image/png").split(",")[1]!;
  }, color);
  return Buffer.from(base64, "base64");
}

const logoRow = (tenantId: string) => psql(`select coalesce(logo_path, '') || '|' || coalesce(logo_sha256, '') from public.tenants where id = '${tenantId}'`)[0] ?? "";

test("CLQ-33 owner: upload, replace and remove the clinic logo; the card is axe-clean at 360, tablet and desktop", async ({ page, isMobile }) => {
  test.skip(isMobile, "the settings card is the same on every device; widths are set below");
  const owner = await seedTenantWithOwner(`E2E Synthetic Logo ${testTag()}`);
  await signIn(page, owner.userEmail);
  await page.goto("/settings/clinic");
  const card = page.locator("[data-clinic-logo]");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page, "[data-logo-upload]");
  await expect(card.locator("[data-logo-none]")).toBeVisible();

  for (const [width, height] of [
    [360, 780],
    [820, 1180],
    [1280, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    await axeClean(page, "[data-clinic-logo]", `axe Clinic logo at ${width}px`);
    const box = (await card.locator("[data-logo-upload]").boundingBox())!;
    expect(box.x + box.width, `Upload inside the viewport at ${width}px`).toBeLessThanOrEqual(width + 1);
  }

  // Upload: trimmed and fitted in the browser, previewed, saved only on "Save logo".
  await card.locator("[data-logo-file]").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: await logoImage(page, "#123c78") });
  await expect(card.locator("[data-logo-preview]")).toBeVisible({ timeout: 20_000 });
  await expect(card.locator("[data-logo-candidate]")).toContainText(/Trimmed and resized to \d+ × \d+ px/);
  expect(logoRow(owner.tenantId), "nothing is stored before Save").toBe("|");
  await axeClean(page, "[data-clinic-logo]", "axe Clinic logo with a preview");
  await card.locator("[data-logo-save]").click();
  await expect(card.locator("[data-logo-notice]")).toContainText("Logo saved", { timeout: 20_000 });
  await expect(card.locator("[data-logo-current] img")).toBeVisible();

  const [firstPath, firstSha] = logoRow(owner.tenantId).split("|");
  expect(firstPath).toMatch(new RegExp(`^${owner.tenantId}/logo-[0-9a-f-]{36}\\.(png|jpg)$`));
  expect(firstSha).toMatch(/^[0-9a-f]{64}$/);
  const [object] = psql(`select owner_id || '|' || (metadata ->> 'size')::int from storage.objects where bucket_id = 'clinic-logos' and name = '${firstPath}'`);
  expect(object?.split("|")[0], "the owner's own session wrote the object").toBe(owner.userId);
  expect(Number(object?.split("|")[1])).toBeLessThanOrEqual(262_144);
  expect(psql(`select count(*) from public.audit_logs where tenant_id = '${owner.tenantId}' and action = 'clinic.logo_set' and actor_id = '${owner.userId}'`)).toEqual(["1"]);

  // The saved logo is still there after a reload (read back from the private bucket and checked).
  await page.reload();
  await expect(page.locator("[data-clinic-logo] [data-logo-current] img")).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page, "[data-logo-upload]");

  // Replace: a new object; the old one is queued for deletion.
  await expect(card.locator("[data-logo-upload]")).toHaveText(/Replace logo/);
  await card.locator("[data-logo-file]").setInputFiles({ name: "logo2.png", mimeType: "image/png", buffer: await logoImage(page, "#7a1f3d") });
  await expect(card.locator("[data-logo-preview]")).toBeVisible({ timeout: 20_000 });
  await card.locator("[data-logo-save]").click();
  await expect(card.locator("[data-logo-notice]")).toContainText("Logo saved", { timeout: 20_000 });
  const [secondPath] = logoRow(owner.tenantId).split("|");
  expect(secondPath).not.toBe(firstPath);
  expect(psql(`select count(*) from ops.storage_deletions where bucket = 'clinic-logos' and path = '${firstPath}'`)).toEqual(["1"]);

  // Remove.
  await card.locator("[data-logo-remove]").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(card.locator("[data-logo-notice]")).toContainText("Logo removed", { timeout: 20_000 });
  await expect(card.locator("[data-logo-none]")).toBeVisible();
  expect(logoRow(owner.tenantId)).toBe("|");
  expect(psql(`select count(*) from public.audit_logs where tenant_id = '${owner.tenantId}' and action = 'clinic.logo_removed'`)).toEqual(["1"]);
});

for (const role of ["doctor", "receptionist"] as const) {
  test(`CLQ-33 a ${role} cannot change the clinic logo: no card, and the database refuses the command and the upload`, async ({ page, isMobile }) => {
    test.skip(isMobile, "the role rule is the same on every device");
    const owner = await seedTenantWithOwner(`E2E Synthetic Logo ${role} ${testTag()}`);
    const member = await addMemberToTenant(owner.tenantId, role);
    await signIn(page, member.userEmail);
    await page.goto("/settings/clinic");
    await page.waitForLoadState("networkidle");
    await expect(page.locator("[data-clinic-logo]"), `no Clinic logo card for a ${role}`).toHaveCount(0);

    const path = `${owner.tenantId}/logo-${randomUUID()}.png`;
    const upload = await member.client.storage.from("clinic-logos").upload(path, Buffer.from(await logoImage(page, "#123c78")), { contentType: "image/png" });
    expect(upload.error, "the storage policy refuses the upload").not.toBeNull();
    const set = await member.client.rpc("set_clinic_logo", { p_path: path, p_sha256: "0".repeat(64), p_md5: "0".repeat(32) });
    expect(set.error?.message).toBe("CLINIC_MANAGE_ONLY");
    const clear = await member.client.rpc("clear_clinic_logo");
    expect(clear.error?.message).toBe("CLINIC_MANAGE_ONLY");
    expect(psql(`select count(*) from storage.objects where bucket_id = 'clinic-logos' and name like '${owner.tenantId}/%'`)).toEqual(["0"]);
  });
}

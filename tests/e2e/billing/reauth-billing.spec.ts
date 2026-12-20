/**
 * CLQ-31 (D-11, AUTH_REDESIGN §3.5 / §4.6) and CLQ-30 in the browser, on every PR project (desktop, Pixel 7, iPhone 15, iPadOS):
 *   1. Plans & Billing: an owner whose password proof is older than 10 minutes cancels the subscription. The server refuses it for want
 *      of recent authentication, and the re-auth dialog opens with a password field (before CLQ-31 only the step's text was shown, with
 *      no field). A wrong password is refused in the dialog and nothing changes; the right one completes the cancellation and the page
 *      shows the new state in place (CLQ-30: the page's own refresh is no longer answered with the "load a billing document" response,
 *      so the notice survives: no reload).
 *   2. /billing/locked: the same owner state renews (Pay and restart AutoPay): wrong password refused, right password opens the
 *      checkout, the payment completes and the owner lands on Today.
 *   3. /billing/locked: the deletion request asks for the password; withdrawing it and the export list's 15-second poll update the
 *      page in place (CLQ-30; a marker on `window` proves no reload happened).
 * The page's own browser context is aged (not a second context), so each project's device emulation applies. axe (serious/critical)
 * on the open dialog. Synthetic data only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { ageDevice } from "../support/reauth";
import { settleAnimations } from "../support/settle";
import { seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { testTag } from "../support/m0-data";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WRONG_PASSWORD = "not-the-right-password-1";

test.beforeAll(() => {
  // D-10: mandates need the supplier GSTIN and open signup (a synthetic GSTIN; the e2e lane's own stack).
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = '29AAACC1206D1ZC'");
});

const sub = (tenantId: string) =>
  psql(`select status || '|' || cancel_at_period_end from public.tenant_subscriptions where tenant_id = '${tenantId}'`)[0]!.split("|");

/** A trialing clinic whose provider subscription exists in the Fake (created and authorised through the dev control route). */
async function trialClinic(request: APIRequestContext, label: string) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Reauth ${label} ${testTag()}`);
  const trialEnd = Math.floor(Date.now() / 1000) + 10 * 86_400;
  const created = await request.post("/api/dev/billing-fake", {
    data: { action: "create", planId: "plan_fake_standard", startAt: trialEnd, tenantId: owner.tenantId },
  });
  expect(created.status()).toBe(200);
  const { subscriptionId } = (await created.json()) as { subscriptionId: string };
  expect((await request.post("/api/dev/billing-fake", { data: { action: "authenticate", subscriptionId } })).status()).toBe(200);
  psql(
    `update public.tenant_subscriptions set provider_subscription_id = '${subscriptionId}', provider_status = 'authenticated', ` +
      `mandate_method = 'upi', mandate_display = '…@okfake', trial_end = to_timestamp(${trialEnd}), ` +
      `access_ends_at = to_timestamp(${trialEnd}) + interval '24 hours' where tenant_id = '${owner.tenantId}'`,
  );
  return owner;
}

/** The trial ended and was not renewed: the owner's next page is /billing/locked. */
function expire(tenantId: string): void {
  psql(
    `update public.tenant_subscriptions set status = 'expired', expired_at = now() - interval '1 day', access_ends_at = now() - interval '1 day', ` +
      `cancel_at_period_end = true, cancel_source = 'owner', canceled_at = now() - interval '2 days' where tenant_id = '${tenantId}'`,
  );
}

/**
 * Signs `page` in through the login form, lets the landing page settle, leaves the app, then moves this session's password proof
 * 11 minutes back (tests/e2e/support/reauth.ts), so the next D-11 action is refused until the password is entered again.
 */
async function signInStale(page: Page, email: string, landing: "/today" | "/billing/locked"): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((url) => url.pathname === landing, { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await page.goto("about:blank");
  await ageDevice(page.context(), 11);
}

/** The re-auth dialog is open with a password field; a wrong password is refused there and the dialog stays open. */
async function wrongPasswordRefused(page: Page): Promise<void> {
  const dialog = page.locator("[data-reauth-dialog]");
  await expect(dialog, "the refusal opened the re-auth dialog").toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("This change needs your password again.");
  const field = dialog.locator("#reauth-password");
  await expect(field, "the password field is shown").toBeVisible();
  await expect(field).toBeEditable();
  await settleAnimations(page);
  const axe = await new AxeBuilder({ page }).withTags(TAGS).include("[data-reauth-dialog]").analyze();
  const blocking = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), "axe re-auth dialog").toEqual([]);
  // Usable on a narrow screen: the field and Confirm are inside the viewport.
  const viewport = page.viewportSize()!;
  for (const el of [field, dialog.getByRole("button", { name: "Confirm" })]) {
    const box = (await el.boundingBox())!;
    expect(box.x, "inside the viewport").toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, "inside the viewport").toBeLessThanOrEqual(viewport.width + 1);
  }

  await field.fill(WRONG_PASSWORD);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog, "a wrong password is refused in the dialog").toContainText("That password is not right.", { timeout: 20_000 });
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toBeVisible();
}

async function rightPassword(page: Page): Promise<void> {
  const dialog = page.locator("[data-reauth-dialog]");
  await dialog.locator("#reauth-password").fill(seededUserPassword());
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
}

/** Marks the current document; `stillSameDocument` proves a later update happened in place (no reload, no hard navigation). */
const markDocument = (page: Page) => page.evaluate(() => ((window as unknown as { __clq30?: number }).__clq30 = 1));
const stillSameDocument = (page: Page) => page.evaluate(() => (window as unknown as { __clq30?: number }).__clq30 === 1);

test("CLQ-31 Plans & Billing: cancel asks for the password; wrong is refused, right cancels in place (CLQ-30)", async ({ page, request }) => {
  const owner = await trialClinic(request, "Cancel");
  await signInStale(page, owner.userEmail, "/today");
  await page.goto("/settings/plan");
  await awaitHydrated(page, "[data-testid=billing-actions]");
  await markDocument(page);

  await page.getByTestId("billing-cancel").click();
  await page.getByTestId("billing-cancel-confirm").click();
  await wrongPasswordRefused(page);
  expect(sub(owner.tenantId), "nothing changed on a wrong password").toEqual(["trialing", "false"]);

  await rightPassword(page);
  await expect(page.getByTestId("billing-status-line")).toContainText("you will not be charged", { timeout: 20_000 });
  await expect(page.locator("#billing-actions-notice")).toContainText("Cancelled. You will not be charged again");
  await expect(page.locator("#billing-actions-error")).toBeEmpty();
  expect(sub(owner.tenantId)).toEqual(["trialing", "true"]);
  await page.waitForLoadState("networkidle");
  expect(await stillSameDocument(page), "the page refreshed in place (no hard navigation)").toBe(true);
  await expect(page.getByTestId("billing-resume")).toBeVisible();
});

test("CLQ-31 /billing/locked: renewing asks for the password; wrong is refused, right opens the checkout and pays", async ({ page, request }) => {
  const owner = await trialClinic(request, "Renew");
  expire(owner.tenantId);
  await signInStale(page, owner.userEmail, "/billing/locked");
  await page.goto("/billing/locked");
  await awaitHydrated(page, "[data-testid=billing-repurchase]");

  await page.getByTestId("billing-repurchase").click();
  await wrongPasswordRefused(page);
  await expect(page.getByTestId("checkout-approve"), "no checkout before the password").toHaveCount(0);
  expect(sub(owner.tenantId)[0]).toBe("expired");

  await rightPassword(page);
  await page.getByTestId("checkout-approve").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  expect(sub(owner.tenantId)[0]).toBe("active");
});

test("CLQ-31/CLQ-30 /billing/locked: deletion asks for the password; withdraw and the export poll update in place", async ({ page, request }) => {
  test.setTimeout(120_000);
  const owner = await trialClinic(request, "Delete");
  expire(owner.tenantId);
  await signInStale(page, owner.userEmail, "/billing/locked");
  await page.goto("/billing/locked");
  await awaitHydrated(page, "form[data-delete-clinic]");

  const form = page.locator("form[data-delete-clinic]");
  await form.getByLabel("Type the clinic name to confirm").fill(owner.tenantName);
  await form.getByRole("button", { name: "Delete clinic" }).click();
  await wrongPasswordRefused(page);
  expect(psql(`select count(*) from public.tenant_deletion_requests where tenant_id = '${owner.tenantId}'`)).toEqual(["0"]);
  await rightPassword(page);
  // The request reloads the page (access state changed): the requested state is shown.
  const requested = page.locator('[data-delete-clinic="requested"]');
  await expect(requested).toBeVisible({ timeout: 20_000 });
  expect(psql(`select count(*) from public.tenant_deletion_requests where tenant_id = '${owner.tenantId}'`)).toEqual(["1"]);

  // CLQ-30: withdrawing refreshes the page in place; the button does not stay pending.
  await awaitHydrated(page, '[data-delete-clinic="requested"]');
  await markDocument(page);
  await requested.getByRole("button", { name: "Withdraw the deletion request" }).click();
  await expect(page.locator("form[data-delete-clinic]")).toBeVisible({ timeout: 20_000 });
  await expect(requested).toHaveCount(0);
  expect(psql(`select count(*) from public.tenant_deletion_requests where tenant_id = '${owner.tenantId}'`)).toEqual(["0"]);
  await page.waitForLoadState("networkidle");
  expect(await stillSameDocument(page), "withdraw refreshed in place").toBe(true);

  // CLQ-30: the export list's poll (router.refresh every 15 s while an export is being prepared) shows the ready export in place.
  const panel = page.locator("[data-export-panel]");
  await panel.getByRole("button", { name: "Prepare export" }).click();
  await expect(panel.locator("[data-export-status]").first()).toHaveText("Preparing…", { timeout: 20_000 });
  psql(
    `update public.tenant_exports set status = 'ready', expires_at = now() + interval '1 day', ` +
      `parts = '[{"name":"clinic-records.zip","bytes":2048}]'::jsonb where tenant_id = '${owner.tenantId}'`,
  );
  await expect(panel.locator("[data-export-status]").first()).toHaveText("Ready", { timeout: 40_000 });
  await expect(panel.locator('[data-export-part="clinic-records.zip"]')).toBeVisible();
  expect(await stillSameDocument(page), "the poll refreshed in place").toBe(true);
});

/**
 * CLQ-23 (SUB §6.2, §6.3 T3/T4/T5/T8, §8.2): payment due and the locked clinic, against the in-process Fake provider. The e2e stack
 * runs no lifecycle job (the job runner is not configured on local stacks: `ops.kick_job_runner` sends nothing), so every step here
 * is the access rule alone, exactly the staging outage of 13 Dec.
 *
 * - Full path: trial end → no charge → past trial end + 24 h the clinic still opens (Today), the owner sees the payment-due banner
 *   on every page and "Payment due" in Plan & billing (the stored row still says trialing) → the grace runs out → /billing/locked
 *   with the amount due (from the price data), the plan and the due date → "Pay ₹1,768.82 and restart AutoPay", double-clicked →
 *   one checkout (one subscription) → Today, active, access restored.
 * - Pay now from the banner during the grace: the new subscription's first charge is applied at once (T4), the banner is gone.
 * - The locked page for an admin (no pay, no export: the owner's; "Check payment status" and the invoices) and for other staff
 *   ("contact your clinic owner", sign out). axe (serious/critical) at 360 / 820 / 1280 with screenshots (desktop-chrome).
 * Synthetic data only. 0 retries.
 */
import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { expect, test } from "../fixtures";
import { settleAnimations } from "../support/settle";
import { seedAccessFixtureClinic, seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { uiSignIn } from "../support/password-journeys";
import { testTag } from "../support/m0-data";
import { ROOT } from "../support/app-env";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WIDTHS = [
  { name: "360", width: 360, height: 780 },
  { name: "820", width: 820, height: 1180 },
  { name: "1280", width: 1280, height: 800 },
];
const SHOTS = path.join(ROOT, "test-results/clq23-screenshots");

async function axeClean(page: Page, where: string): Promise<void> {
  await settleAnimations(page);
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

/** axe and no horizontal scroll at each width; screenshots kept for the PR (desktop-chrome only: one device is enough for widths). */
async function checkWidths(page: Page, testInfo: TestInfo, view: string): Promise<void> {
  if (testInfo.project.name !== "desktop-chrome") {
    await axeClean(page, view);
    return;
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const w of WIDTHS) {
    await page.setViewportSize({ width: w.width, height: w.height });
    await axeClean(page, `${view} at ${w.name}`);
    if (w.width === 360) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, `${view}: horizontal scroll at 360px`).toBe(false);
    }
    const file = path.join(SHOTS, `${view}-${w.name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    await testInfo.attach(`${view}-${w.name}.png`, { path: file, contentType: "image/png" });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test.beforeAll(() => {
  // D-10: mandates need the supplier GSTIN and open signup (a synthetic GSTIN; the e2e lane's own stack).
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = '29AAACC1206D1ZC'");
});

const row = (tenantId: string) =>
  psql(
    `select status || '|' || coalesce(provider_subscription_id, '-') from public.tenant_subscriptions where tenant_id = '${tenantId}'`,
  )[0]!.split("|");
const checkoutsStarted = (tenantId: string) =>
  Number(psql(`select count(*) from public.subscription_events where tenant_id = '${tenantId}' and type = 'checkout.started'`)[0]);

/**
 * A clinic whose trial ended `hoursAgo` hours ago with no charge: its Fake subscription is authorised (the mandate) but never charged,
 * and the stored row is what T1 wrote (trialing, access_ends_at = trial_end + 24 h). No lifecycle job runs on this stack.
 */
async function endedTrial(request: APIRequestContext, label: string, hoursAgo: number) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Payment Due ${label} ${testTag()}`);
  const created = await request.post("/api/dev/billing-fake", {
    data: { action: "create", planId: "plan_fake_standard", startAt: Math.floor(Date.now() / 1000) + 86_400, tenantId: owner.tenantId },
  });
  expect(created.status()).toBe(200);
  const { subscriptionId } = (await created.json()) as { subscriptionId: string };
  expect((await request.post("/api/dev/billing-fake", { data: { action: "authenticate", subscriptionId } })).status()).toBe(200);
  setTrialEnd(owner.tenantId, hoursAgo, subscriptionId);
  return { owner, subscriptionId };
}

function setTrialEnd(tenantId: string, hoursAgo: number, subscriptionId?: string): void {
  psql(
    `update public.tenant_subscriptions set status = 'trialing', ` +
      (subscriptionId ? `provider_subscription_id = '${subscriptionId}', provider_status = 'authenticated', mandate_method = 'upi', mandate_display = '…@okfake', ` : "") +
      `trial_start = now() - interval '${hoursAgo + 14 * 24} hours', trial_end = now() - interval '${hoursAgo} hours', ` +
      `access_ends_at = now() - interval '${hoursAgo} hours' + interval '24 hours', past_due_since = null, grace_until = null ` +
      `where tenant_id = '${tenantId}'`,
  );
}

test("trial end → no charge → grace banner → lock → pay → active, with access restored", async ({ page, request }, testInfo) => {
  // 30 h after the trial end: the staging case (locked at + 24 h before CLQ-23).
  const { owner, subscriptionId } = await endedTrial(request, "Path", 30);
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });

  // Grace: the clinic opens; the banner shows the amount (from the price data) and the date it was due, on every page.
  const banner = page.getByTestId("payment-due-banner");
  await expect(banner).toContainText("Your payment didn't go through");
  await expect(page.getByTestId("payment-due-text")).toContainText("₹1,768.82 (₹1,499 + GST) was due on");
  await expect(banner.getByTestId("banner-pay-now")).toHaveText("Pay now and restart AutoPay");
  await page.goto("/patients");
  await expect(page.getByTestId("payment-due-banner")).toBeVisible();
  await page.goto("/settings/plan");
  await expect(page.getByTestId("subscription-overview")).toContainText("Payment due");
  expect(row(owner.tenantId)[0], "the stored row still says trialing: nothing ran, the page decided on the effective state").toBe("trialing");
  await checkWidths(page, testInfo, "owner-grace-banner");

  // The grace runs out (5 days after the trial end): the next page load is the locked page.
  setTrialEnd(owner.tenantId, 5 * 24);
  await page.goto("/today");
  await page.waitForURL((u) => u.pathname === "/billing/locked", { timeout: 30_000 });
  const facts = page.getByTestId("billing-locked-facts");
  await expect(facts).toContainText("Standard");
  await expect(page.getByTestId("billing-locked-amount")).toHaveText("₹1,768.82 (₹1,499 + GST)");
  await expect(page.getByTestId("billing-locked-due")).toBeVisible();
  await expect(facts).toContainText("Expired");
  await expect(page.getByTestId("billing-check-status")).toBeVisible();
  await expect(page.getByTestId("invoice-list")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Download all clinic data" })).toBeVisible();
  await expect(page.getByText("Renewal and data export will open on this page soon.")).toHaveCount(0);
  await checkWidths(page, testInfo, "owner-locked");

  // Pay and restart AutoPay, double-clicked: one checkout, one subscription.
  const pay = page.getByTestId("billing-repurchase");
  await expect(pay).toHaveText("Pay ₹1,768.82 and restart AutoPay");
  await pay.dblclick();
  await page.getByTestId("checkout-approve").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  const [status, sub] = row(owner.tenantId);
  expect(status).toBe("active");
  expect(sub).not.toBe(subscriptionId);
  expect(checkoutsStarted(owner.tenantId), "a double click starts one checkout (one provider subscription)").toBe(1);
  await expect(page.getByTestId("payment-due-banner")).toHaveCount(0);
  await page.goto("/patients");
  await expect(page).toHaveURL((u) => u.pathname === "/patients");
});

test("pay now from the banner during the grace: the first charge applies at once (T4)", async ({ page, request }) => {
  const { owner, subscriptionId } = await endedTrial(request, "Banner", 30);
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  const banner = page.getByTestId("payment-due-banner");
  await banner.getByTestId("banner-pay-now").click();
  await page.getByTestId("checkout-approve").click();
  await expect(page.getByTestId("payment-due-banner")).toHaveCount(0, { timeout: 30_000 });
  const [status, sub] = row(owner.tenantId);
  expect(status).toBe("active");
  expect(sub).not.toBe(subscriptionId);
  // The old subscription is cancelled at once (its debit failed; it must not retry after the new charge).
  const old = await request.post("/api/dev/billing-fake", { data: { action: "charge", subscriptionId, success: true } });
  expect(old.status(), "the replaced subscription was cancelled at the provider").toBe(409);
});

test("the locked page for an admin and for other staff", async ({ page }, testInfo) => {
  const clinic = await seedAccessFixtureClinic("locked", `E2E Synthetic Locked Views ${testTag()}`, ["admin", "receptionist"]);
  const [admin, receptionist] = clinic.users;

  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(admin!.email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((u) => u.pathname === "/billing/locked", { timeout: 30_000 });
  await expect(page.getByTestId("billing-locked-amount")).toHaveText("₹1,768.82 (₹1,499 + GST)");
  await expect(page.getByTestId("billing-locked-owner-only")).toBeVisible();
  await expect(page.getByTestId("billing-repurchase")).toHaveCount(0);
  await expect(page.getByTestId("billing-check-status")).toBeVisible();
  await expect(page.getByTestId("invoice-list")).toBeVisible();
  await page.getByTestId("billing-check-status").click();
  await expect(page.getByText("No payment has arrived yet.", { exact: false })).toBeVisible();
  await checkWidths(page, testInfo, "admin-locked");

  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(receptionist!.email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((u) => u.pathname === "/billing/locked/staff", { timeout: 30_000 });
  await expect(page.getByText("Your clinic's subscription is inactive. Contact your clinic owner.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(page.getByText("₹", { exact: false })).toHaveCount(0);
  await checkWidths(page, testInfo, "staff-locked");
});

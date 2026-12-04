/**
 * V2-13b 13B-05 (SUB §5.3, §6.3, §8.2, PWA spec 9; DR7, PO-21): the owner manages billing alone, against the in-process Fake provider.
 * - Plan & billing reads "₹1,499 + GST (₹1,768.82)" and "AI features: Coming soon" with no AI price or buy control (DOM text);
 * - cancel in the trial → "continues until …; you will not be charged" (provider cancelled at once); resume → a new mandate, trial
 *   continues; change payment method → a new mandate (card), the old subscription cancelled;
 * - an expired clinic's owner renews from /billing/locked (immediate first charge, T8) and lands on Today;
 * - spec 9: Today open, the access ends → the heartbeat sends the device to /billing/locked within the poll interval (page clock).
 * axe (serious/critical) on the billing page and the locked page. Synthetic data only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { settleAnimations } from "../support/settle";
import { seedTenantWithOwner, seededUserPassword, seedTenantSubscription } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { uiSignIn } from "../support/password-journeys";
import { testTag } from "../support/m0-data";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
async function axeClean(page: Page, where: string): Promise<void> {
  // A control that just changed state fades between its looks; axe reads computed colours (06-02a flake root cause).
  await settleAnimations(page);
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

test.beforeAll(() => {
  // D-10: mandates need the supplier GSTIN and open signup (a synthetic GSTIN; the e2e lane's own stack).
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = '29AAACC1206D1ZC'");
});

const sub = (tenantId: string) =>
  psql(
    `select status || '|' || cancel_at_period_end || '|' || coalesce(provider_subscription_id, '-') || '|' || coalesce(mandate_method, '-') ` +
      `from public.tenant_subscriptions where tenant_id = '${tenantId}'`,
  )[0]!.split("|");

/** A trialing clinic whose provider subscription exists in the Fake (created and authorised through the dev control route). */
async function trialClinic(request: APIRequestContext, label: string) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Billing ${label} ${testTag()}`);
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
  return { owner, subscriptionId };
}

test("owner billing: prices, AI coming soon, cancel in trial, resume, change method", async ({ page, request }) => {
  const { owner, subscriptionId } = await trialClinic(request, "Owner");
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/settings/plan");
  await expect(page.getByTestId("billing-status-line")).toContainText("then ₹1,499 + GST (₹1,768.82) per month via UPI AutoPay");
  await expect(page.getByTestId("billing-ai-row")).toContainText("Coming soon");
  // PO-21: no AI price and no AI purchase control anywhere on the page.
  await expect(page.getByRole("button", { name: /AI/i })).toHaveCount(0);
  expect(await page.locator("main").innerText()).not.toMatch(/AI[^\n]*₹|₹[^\n]*AI/);
  await axeClean(page, "plan & billing");

  await page.getByTestId("billing-cancel").click();
  await page.getByTestId("billing-cancel-confirm").click();
  await expect(page.getByTestId("billing-status-line")).toContainText("you will not be charged");
  expect(sub(owner.tenantId).slice(0, 2)).toEqual(["trialing", "true"]);
  const fakeSub = await request.post("/api/dev/billing-fake", { data: { action: "charge", subscriptionId, success: true } });
  expect(fakeSub.status(), "the provider subscription was cancelled at once in the trial").toBe(409);

  await page.getByTestId("billing-resume").click();
  await page.getByTestId("checkout-approve").click();
  await expect(page.getByTestId("billing-status-line")).toContainText("Free trial until");
  const resumed = sub(owner.tenantId);
  expect(resumed.slice(0, 2)).toEqual(["trialing", "false"]);
  expect(resumed[2]).not.toBe(subscriptionId);

  await page.getByTestId("billing-change-method").click();
  await page.getByTestId("checkout-approve-card").click();
  await expect(page.getByTestId("billing-status-line")).toContainText("via card");
  const changed = sub(owner.tenantId);
  expect(changed[3]).toBe("card");
  expect(changed[2]).not.toBe(resumed[2]);
});

test("an expired clinic's owner renews from /billing/locked and lands on Today (T8)", async ({ page, request }) => {
  const { owner } = await trialClinic(request, "Renew");
  psql(
    `update public.tenant_subscriptions set status = 'expired', expired_at = now() - interval '1 day', access_ends_at = now() - interval '1 day', ` +
      `cancel_at_period_end = true, cancel_source = 'owner', canceled_at = now() - interval '2 days' where tenant_id = '${owner.tenantId}'`,
  );
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(owner.userEmail);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/billing/locked", { timeout: 30_000 });
  await axeClean(page, "locked owner");
  await page.getByTestId("billing-repurchase").click();
  await page.getByTestId("checkout-approve").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  expect(sub(owner.tenantId)[0]).toBe("active");
});

test("spec 9: Today open, the access ends → /billing/locked within the poll interval", async ({ page }) => {
  const owner = await seedTenantWithOwner(`E2E Synthetic Spec9 ${testTag()}`);
  await page.clock.install();
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/today");
  await seedTenantSubscription(owner.tenantId, { status: "expired" });
  await expect(async () => {
    await page.clock.runFor(13_000);
    await page.waitForURL((url) => url.pathname === "/billing/locked", { timeout: 1500 });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Your clinic's access is paused" })).toBeVisible();
});

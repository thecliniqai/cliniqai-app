/**
 * V2-13b 13B-06 (SUB §14.4-§14.6, §14.10 items 1, 2, 4; SUB-COUPON-02/07), against the in-process Fake provider:
 * - free cycles: the owner checks a code (server preview: "2 free months after your trial. First debit … on …"), starts the trial
 *   through the Fake checkout and lands on Today; the clinic trials to its natural anchor with the first debit deferred two IST months
 *   (funded_until), the redemption applied. The tick at trial end starts the free period (active, funded_by coupon): the billing page
 *   says "Free until … with your offer" and shows the offer line; the cancel dialog states the forfeiture. The first debit after the
 *   free months is a full ₹1,768.82 invoice (no discount line) and ends the coupon;
 * - admin applies a code after the mandate → the owner's "Re-confirm AutoPay" banner → a new mandate carrying the coupon (the old
 *   subscription replaced), the free month after the trial.
 * The lifecycle steps the browser cannot time-travel (tick, the deferred charge) run as the SQL the jobs call, at the billing instant.
 * axe (serious/critical) and no horizontal scroll at 360/820/1280. Synthetic data only. 0 retries.
 */
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "../fixtures";
import { psql } from "../../helpers/sql";
import { uniqueSyntheticIp } from "../../helpers/rate-limit";
import { seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { uiSignIn } from "../support/password-journeys";
import { testTag } from "../support/m0-data";
import {
  axeAtWidths,
  axeClean,
  onboardingOwner,
  openOfferCode,
  openSignup,
  platformAdmin,
  redemptionStatus,
  runCode,
  seedCode,
  seedCoupon,
  subRow,
} from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(() => openSignup());
test.beforeEach(async ({ page }) => {
  // Each test is its own client address: the coupon.ip budget (5 per 15 min) is never shared with another test.
  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
});

const DAY = 86_400_000;

test("free cycles: code preview → trial → free period → first full charge with its invoice", async ({ page }) => {
  const couponId = seedCoupon({
    name: "E2E Synthetic two free months",
    purpose: "marketing",
    kind: "free_cycles",
    extra: "free_cycles, duration, duration_cycles",
    values: "2, 'repeating', 2",
  });
  const code = runCode("FREE");
  seedCode(couponId, code);
  const owner = await onboardingOwner(page, "Free");

  await openOfferCode(page);
  await page.getByLabel(/^Offer code/).fill(code.toLowerCase().replace(/(.{4})/, "$1-"));
  await page.getByTestId("coupon-check").click();
  await expect(page.getByTestId("coupon-preview")).toContainText("2 free months after your trial. First debit ₹1,768.82 on");
  await expect(page.getByTestId("coupon-preview")).toContainText("then ₹1,499 + GST per month");
  await axeClean(page, "onboarding with an offer");
  expect(redemptionStatus(owner.tenantId), "the preview reserves nothing").toBe("");

  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-approve").click();
  // CLQ-14 / CLQ-13 D7: the ready step waits for the owner (no timed redirect, WCAG 2.2.1) until "Go to Today" is chosen.
  await expect(page.getByTestId("checkout-success").getByRole("status")).toContainText("AutoPay is set up");
  await page.getByTestId("checkout-success-go-today").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });

  const trial = subRow(owner.tenantId);
  expect(trial.status).toBe("trialing");
  expect(redemptionStatus(owner.tenantId)).toBe("applied");
  // The trial keeps its 10:00 IST anchor (~14 days); the first debit is two IST months later at 10:00 IST.
  const trialEnd = Date.parse(trial.trialEnd);
  const funded = Date.parse(trial.fundedUntil!);
  expect((trialEnd - Date.now()) / DAY).toBeGreaterThan(12);
  expect((trialEnd - Date.now()) / DAY).toBeLessThan(15);
  expect((funded - trialEnd) / DAY).toBeGreaterThanOrEqual(59);
  expect((funded - trialEnd) / DAY).toBeLessThanOrEqual(62);
  expect(new Date(funded).getUTCHours() * 60 + new Date(funded).getUTCMinutes()).toBe(4 * 60 + 30);

  // The tick at trial end (billing.tick runs billing_internal.lifecycle_tick at the billing clock).
  psql(`select billing_internal.lifecycle_tick('${trial.trialEnd}'::timestamptz)`);
  expect(subRow(owner.tenantId)).toMatchObject({ status: "active", fundedBy: "coupon" });

  await page.goto("/settings/plan");
  await expect(page.getByTestId("billing-status-line")).toContainText("with your offer, then ₹1,499 + GST (₹1,768.82) per month");
  await expect(page.getByTestId("billing-coupon-line")).toContainText("Free until");
  await expect(page.getByTestId("billing-coupon-line")).toContainText("(E2E Synthetic two free months)");
  await expect(page.locator("main")).not.toContainText(code);
  await axeAtWidths(page, "plan & billing in a free period");
  await page.getByTestId("billing-cancel").click();
  await expect(page.getByTestId("billing-cancel-forfeit")).toContainText("Free months or discounts not used yet end with your access");
  await page.getByRole("button", { name: "Keep subscription" }).click();

  // The deferred first debit (what the sync job applies and records from the provider).
  const at = trial.fundedUntil!;
  const end = new Date(funded + 31 * DAY).toISOString();
  psql(
    `select billing_internal.apply_provider_state('${owner.tenantId}', jsonb_build_object('provider', 'razorpay', 'subscription_id', '${trial.sub}', ` +
      `'status', 'active', 'paid_count', 1, 'start_at', '${at}', 'current_start', '${at}', 'current_end', '${end}', 'fetched_at', '${at}'::timestamptz + interval '10 minutes', ` +
      `'latest_payment', jsonb_build_object('id', 'pay_E2eFree${owner.tenantId.slice(0, 8)}', 'status', 'captured', 'amount_paise', 176882, 'at', '${at}')), null, '${at}'::timestamptz + interval '10 minutes')`,
  );
  psql(
    `select billing_internal.record_payment('${owner.tenantId}', jsonb_build_object('id', 'pay_E2eFree${owner.tenantId.slice(0, 8)}', 'status', 'captured', ` +
      `'amount_paise', 176882, 'at', '${at}'), '${trial.sub}', 'upi', '${at}'::timestamptz + interval '10 minutes')`,
  );
  const [invoice] = psql(
    `select gross_paise || '|' || discount_paise || '|' || total_paise || '|' || coalesce(discount_label, '-') from public.saas_invoices where tenant_id = '${owner.tenantId}'`,
  );
  expect(invoice).toBe("149900|0|176882|-");
  expect(redemptionStatus(owner.tenantId)).toBe("ended");
  await page.reload();
  await expect(page.getByTestId("billing-status-line")).toContainText("Next debit on");
  await expect(page.getByTestId("invoice-list")).toContainText("₹1,768.82");
});

async function trialClinic(request: APIRequestContext, label: string) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Reconfirm ${label} ${testTag()}`);
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${owner.tenantId}', 'Synthetic Reconfirm Pvt Ltd', '29')`);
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
  return { owner, subscriptionId, trialEnd };
}

test("admin applies a code after the mandate → re-confirm AutoPay → a new mandate carries the coupon", async ({ page, request }) => {
  const couponId = seedCoupon({
    name: "E2E Synthetic goodwill month",
    purpose: "goodwill",
    kind: "free_cycles",
    extra: "free_cycles, duration, duration_cycles",
    values: "1, 'repeating', 1",
    firstOnly: false,
  });
  const code = runCode("GOOD");
  seedCode(couponId, code);
  const { owner, subscriptionId, trialEnd } = await trialClinic(request, "Admin");
  const admin = platformAdmin(owner.userId);
  psql(`select platform.apply_coupon_to_tenant('${owner.tenantId}', '${code}', 'E2E synthetic goodwill', '${admin}')`);

  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/settings/plan");
  await expect(page.getByTestId("billing-reconfirm-banner")).toContainText("Re-confirm AutoPay to apply your offer");
  await axeAtWidths(page, "plan & billing with a re-confirm task");
  await page.getByTestId("billing-reconfirm").click();
  await page.getByTestId("checkout-approve").click();
  await expect(page.getByTestId("billing-status-line")).toContainText("then free until");
  await expect(page.getByTestId("billing-reconfirm-banner")).toHaveCount(0);

  const after = subRow(owner.tenantId);
  expect(after.status).toBe("trialing");
  expect(after.sub).not.toBe(subscriptionId);
  expect(redemptionStatus(owner.tenantId)).toBe("applied");
  // One IST month of free time after the trial end.
  const gap = (Date.parse(after.fundedUntil!) - trialEnd * 1000) / DAY;
  expect(gap).toBeGreaterThanOrEqual(28);
  expect(gap).toBeLessThanOrEqual(31);
  // The old subscription was cancelled at once (the trial has no running paid cycle).
  const old = await request.post("/api/dev/billing-fake", { data: { action: "charge", subscriptionId, success: true } });
  expect(old.status()).toBe(409);
});

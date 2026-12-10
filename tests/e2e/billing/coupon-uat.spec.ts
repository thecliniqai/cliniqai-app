/**
 * V2-13b 13B-06 (SUB §14.5 step 1, §14.8, §14.10 item 6; SUB-D9/D10): a UAT tester opens the invite link
 * `/onboarding/billing?code=<code>`: the page reads the code once and strips it from the address bar, the server previews it
 * ("Free during the pilot until …, then ₹1,499 + GST per month"), the tester authorises the real mandate (₹5 token, Fake) and lands on
 * Today. The clinic trials to its anchor with the first debit at free_until; the campaign's AI grants are overrides expiring at
 * free_until (the AI preview runs through the pilot, owner opt-in still applies). The code is bound to the tester's email: another
 * owner is refused with the uniform message. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { psql } from "../../helpers/sql";
import { uniqueSyntheticIp } from "../../helpers/rate-limit";
import { axeClean, onboardingOwner, openOfferCode, openSignup, redemptionStatus, runCode, seedCode, seedCoupon, subRow } from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(() => openSignup());
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
});

const DAY = 86_400_000;

test("UAT invite link: code stripped from the URL, pilot copy, mandate, AI grants until free_until", async ({ page }) => {
  const freeUntil = new Date(Date.now() + 90 * DAY);
  freeUntil.setUTCHours(4, 30, 0, 0);
  const couponId = seedCoupon({
    name: "E2E Synthetic pilot",
    purpose: "uat",
    kind: "uat",
    extra: "free_until, duration, grant_entitlements",
    values:
      `'${freeUntil.toISOString()}', 'once', ` +
      `'[{"key": "ai.scribe", "enabled": true}, {"key": "ai.scribe.monthly_drafts", "enabled": true, "limit_value": 1500}]'::jsonb`,
  });
  const code = runCode("UAT");
  const owner = await onboardingOwner(page, "Pilot");
  seedCode(couponId, code, owner.userEmail);

  await page.goto(`/onboarding/billing?code=${code}`);
  await expect(page.getByTestId("coupon-preview")).toContainText("Free during the pilot until");
  await expect(page.getByTestId("coupon-preview")).toContainText("then ₹1,499 + GST per month");
  expect(new URL(page.url()).search, "the code is stripped from the address bar").toBe("");
  await expect(page.getByLabel(/^Offer code/)).toHaveValue(code);
  await axeClean(page, "UAT invite");

  await page.getByTestId("start-trial").click();
  await page.getByTestId("checkout-approve").click();
  // CLQ-14 / CLQ-13 D7: the ready step waits for the owner (no timed redirect, WCAG 2.2.1) until "Go to Today" is chosen.
  await expect(page.getByTestId("checkout-success").getByRole("status")).toContainText("AutoPay is set up");
  await page.getByTestId("checkout-success-go-today").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });

  const row = subRow(owner.tenantId);
  expect(row.status).toBe("trialing");
  expect(row.fundedUntil).toBe(freeUntil.toISOString().replace(".000Z", "Z"));
  expect(redemptionStatus(owner.tenantId)).toBe("applied");
  const grants = psql(
    `select key || ':' || coalesce(limit_value::text, '-') || ':' || (expires_at = '${freeUntil.toISOString()}'::timestamptz) ` +
      `from public.tenant_entitlement_overrides where tenant_id = '${owner.tenantId}' order by key`,
  );
  expect(grants).toEqual(["ai.scribe:-:true", "ai.scribe.monthly_drafts:1500:true"]);
});

test("an assigned UAT code is refused to another owner with the uniform message", async ({ page }) => {
  const couponId = seedCoupon({
    name: "E2E Synthetic pilot assigned",
    purpose: "uat",
    kind: "uat",
    extra: "free_until, duration",
    values: `now() + interval '60 days', 'once'`,
  });
  const code = runCode("UAT");
  seedCode(couponId, code, "someone-else@example.test");
  const owner = await onboardingOwner(page, "Other");
  await openOfferCode(page);
  await page.getByLabel(/^Offer code/).fill(code);
  await page.getByTestId("coupon-check").click();
  await expect(page.getByTestId("coupon-error")).toHaveText("This code can't be used");
  expect(redemptionStatus(owner.tenantId)).toBe("");
});

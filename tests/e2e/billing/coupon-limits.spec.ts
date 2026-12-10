/**
 * V2-13b 13B-06 (SUB §14.5 step 2, §14.6 abuse prevention; T-13B-08): code enumeration from the onboarding page. Five wrong codes
 * each answer "This code can't be used"; the sixth check within 15 minutes is refused by the limiter with the SAME message, even
 * for a valid code (no oracle); nothing is reserved. The client never computes a price: the preview text comes from the server.
 * Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { uniqueSyntheticIp, awaitWindowRoom, windowRoomWaitMs } from "../../helpers/rate-limit";
import { axeClean, onboardingOwner, openOfferCode, openSignup, redemptionStatus, runCode, seedCode, seedCoupon } from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });

test.beforeAll(() => openSignup());

test("five wrong codes, then a valid one: the limiter answers the same uniform message", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
  const couponId = seedCoupon({
    name: "E2E Synthetic limits",
    purpose: "marketing",
    kind: "trial_extension",
    extra: "trial_extra_days, duration",
    values: "10, 'once'",
  });
  const valid = runCode("TEN");
  seedCode(couponId, valid);
  const owner = await onboardingOwner(page, "Limits");
  // The six checks stay inside one 15-minute window of the user's and the address's budgets. In the last two minutes of a
  // window this waits up to 120 s for the next one, longer than the 30 s test budget: the test gets exactly that wait on top
  // (CI 47470811455: all three pixel-7 attempts started between hh:58 and hh:59 and timed out inside this wait).
  test.setTimeout(test.info().timeout + windowRoomWaitMs(900, 120));
  await awaitWindowRoom(900, 120);

  await openOfferCode(page);
  const field = page.getByLabel(/^Offer code/);
  for (let i = 0; i < 5; i += 1) {
    await field.fill(runCode("BAD"));
    await page.getByTestId("coupon-check").click();
    await expect(page.getByTestId("coupon-error")).toHaveText("This code can't be used");
  }
  await axeClean(page, "refused code");
  await field.fill(valid);
  await page.getByTestId("coupon-check").click();
  await expect(page.getByTestId("coupon-error")).toHaveText("This code can't be used");
  await expect(page.getByTestId("coupon-preview")).toHaveCount(0);
  expect(redemptionStatus(owner.tenantId)).toBe("");
});

test("13B-08b ISO-1: Start sends the typed code without 'Check code'; a refused code stops the checkout", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
  const couponId = seedCoupon({
    name: "E2E Synthetic typed code",
    purpose: "marketing",
    kind: "free_cycles",
    extra: "free_cycles, duration, duration_cycles",
    values: "1, 'repeating', 1",
  });
  const valid = runCode("TYPE");
  seedCode(couponId, valid);
  const owner = await onboardingOwner(page, "Typed");
  await openOfferCode(page);
  const field = page.getByLabel(/^Offer code/);

  await field.fill(runCode("NOPE"));
  await page.getByTestId("start-trial").click();
  await expect(page.locator("#onboarding-billing-error")).toContainText("This code can't be used");
  await expect(page.getByTestId("checkout-modal")).toHaveCount(0);
  expect(redemptionStatus(owner.tenantId)).toBe("");

  await field.fill(valid);
  await field.press("Enter");
  await expect(page.getByTestId("coupon-preview")).toContainText("1 free month after your trial");
  await field.fill(valid.toLowerCase());
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-approve").click();
  // CLQ-14 / CLQ-13 D7: the ready step waits for the owner (no timed redirect, WCAG 2.2.1) until "Go to Today" is chosen.
  await expect(page.getByTestId("checkout-success").getByRole("status")).toContainText("AutoPay is set up");
  await page.getByTestId("checkout-success-go-today").click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  expect(redemptionStatus(owner.tenantId)).toBe("applied");
});

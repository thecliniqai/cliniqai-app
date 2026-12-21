/**
 * CLQ-10 / CLQ-11: typing in the sign-in password (or any later sign-up field) pulled focus back to the first field.
 * Root cause: `Input` merged its refs with a callback created on every render, so React detached and re-attached it on
 * each re-render and the caller's `focusOnMount` ran again on every keystroke elsewhere in the form. The merged ref is
 * now stable (`useCallback` on the forwarded ref); these specs type through the real pages and check where focus is
 * and what each field holds. Synthetic values only; nothing is submitted.
 */
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

test.use({ storageState: { cookies: [], origins: [] } });

/** Counts focus events on `field` from now on (the bug re-focused the first field on every keystroke). */
async function countFocus(field: Locator): Promise<() => Promise<number>> {
  await field.evaluate((el) => {
    (el as HTMLElement & { __focusCount?: number }).__focusCount = 0;
    el.addEventListener("focus", () => {
      (el as HTMLElement & { __focusCount: number }).__focusCount += 1;
    });
  });
  return () => field.evaluate((el) => (el as HTMLElement & { __focusCount?: number }).__focusCount ?? 0);
}

/** Types "Wxyz" with a real Shift press for the capital, one key at a time (each keystroke re-renders the form). */
async function typeWithShift(page: Page): Promise<void> {
  await page.keyboard.press("Shift+KeyW");
  await page.keyboard.type("xyz", { delay: 30 });
}

async function hydrated(page: Page, field: Locator): Promise<void> {
  // A click before hydration lands on server HTML; wait until React owns the field.
  await field.waitFor();
  await page.waitForFunction(
    (selector) => {
      const el = document.querySelector(selector);
      return !!el && Object.keys(el).some((key) => key.startsWith("__reactFiber$"));
    },
    `#${await field.getAttribute("id")}`,
  );
}

test("CLQ-10: on /login, typing the password keeps focus in the password field", async ({ page }) => {
  await page.goto("/login");
  const email = page.getByLabel(/^Email/);
  const password = page.locator("#password");
  await hydrated(page, email);
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();

  await email.click();
  await page.keyboard.type("synthetic.doctor@example.test", { delay: 10 });
  await password.click();
  const emailFocused = await countFocus(email);
  await typeWithShift(page);

  await expect(password).toBeFocused();
  await expect(password).toHaveValue("Wxyz");
  await expect(email).toHaveValue("synthetic.doctor@example.test");
  expect(await emailFocused()).toBe(0);
});

test("CLQ-11: on /signup, typing in Email, Password and Confirm keeps focus where the user typed", async ({ page }) => {
  await page.goto("/signup");
  const name = page.getByLabel(/^Full name/);
  const email = page.getByLabel(/^Email/);
  const password = page.locator("#password");
  const confirm = page.locator("#confirm-password");
  await hydrated(page, name);

  await name.click();
  await page.keyboard.type("Synthetic Owner", { delay: 10 });
  const nameFocused = await countFocus(name);

  await email.click();
  await page.keyboard.type("synthetic.owner@example.test", { delay: 10 });
  await expect(email).toBeFocused();

  await password.click();
  await typeWithShift(page);
  await expect(password).toBeFocused();

  await confirm.click();
  await typeWithShift(page);
  await expect(confirm).toBeFocused();

  await expect(name).toHaveValue("Synthetic Owner");
  await expect(email).toHaveValue("synthetic.owner@example.test");
  await expect(password).toHaveValue("Wxyz");
  await expect(confirm).toHaveValue("Wxyz");
  expect(await nameFocused()).toBe(0);
});

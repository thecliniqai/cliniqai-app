/**
 * CLQ-22 (PO 2026-12-19, D1-D4): `/signup` in the onboarding shell's frame, and the shell's 720 px switch on onboarding.
 *   - 360 px: the top bar, the one line "Next: four short steps to set up your clinic.", then the form (no rail content);
 *   - 768 px: the rail (the four steps to come, "Good to know", the foot) beside the form, on signup AND on `/clinic/new`;
 *   - no element uses a blur filter or a gradient background (computed style), except inside the brand mark's SVG;
 *   - axe (WCAG 2.0/2.1/2.2 A+AA, the whole page) has no serious/critical violation at 360, 768 and 1280, on the details and the
 *     "check your email" steps; no horizontal scroll; one h1.
 * Under a11y/: owns its viewports, runs once on desktop Chromium. Synthetic users only. 0 retries.
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "../fixtures";
import { settleAnimations } from "../support/settle";
import { getAdminClient } from "../../helpers/supabase-admin";
import { runPassword } from "../support/run-data";
import { awaitHydrated } from "../support/hydrated";
import { openSignup } from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeAll(() => openSignup());

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const PHONE = { width: 360, height: 780 };
const TABLET = { width: 768, height: 1024 };
const DESKTOP = { width: 1280, height: 800 };
const NEXT_LINE = "Next: four short steps to set up your clinic.";

/** Every element (outside an SVG) whose computed style has a blur filter or a gradient background. */
async function blurOrGradient(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const describe = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}.${[...el.classList].slice(0, 3).join(".")}`;
    for (const el of document.querySelectorAll("*")) {
      if (el.closest("svg")) continue; // the brand mark's ring gradient (the brand kit forbids recolouring it)
      for (const pseudo of [null, "::before", "::after"]) {
        const cs = getComputedStyle(el, pseudo);
        const filters = `${cs.filter} ${cs.backdropFilter}`;
        if (/blur\(/.test(filters)) found.push(`${describe(el)}${pseudo ?? ""} filter: ${filters}`);
        if (/gradient\(/.test(cs.backgroundImage)) found.push(`${describe(el)}${pseudo ?? ""} background: ${cs.backgroundImage}`);
      }
    }
    return found;
  });
}

async function check(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  for (const size of [PHONE, TABLET, DESKTOP]) {
    await page.setViewportSize(size);
    await settleAnimations(page);
    const tag = `${name}-${size.width}`;
    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    await testInfo.attach(`axe-${tag}.json`, { body: JSON.stringify(results.violations, null, 2), contentType: "application/json" });
    await testInfo.attach(`screenshot-${tag}.png`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    const blocking = results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
    expect(blocking, `axe ${tag}`).toEqual([]);
    const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(scrolls, `horizontal scroll ${tag}`).toBe(false);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    expect(await blurOrGradient(page), `blur or gradient ${tag}`).toEqual([]);
  }
}

/** The rail sits beside the content: visible, and its right edge at or left of the content's left edge. */
async function expectRailBeside(page: Page, rail: ReturnType<Page["locator"]>): Promise<void> {
  await expect(rail).toBeVisible();
  const railBox = await rail.boundingBox();
  const mainBox = await page.getByRole("main").boundingBox();
  expect(railBox && mainBox, "rail and main boxes").toBeTruthy();
  expect(railBox!.x + railBox!.width).toBeLessThanOrEqual(mainBox!.x + 1);
  expect(railBox!.y).toBeLessThanOrEqual(mainBox!.y + 1);
}

/** The gap between the lead line and the details form's top edge (mock: 24 px on phones, 32 px from 720 px). */
async function leadToFormGap(page: Page): Promise<number> {
  const lead = (await page.getByText("For clinic owners. Staff join through an invitation from their clinic.").boundingBox())!;
  const form = (await page.locator("form").first().boundingBox())!;
  return Math.round(form.y - (lead.y + lead.height));
}

test("signup at 360 px: the top bar, the one-line hint, then the form; no rail content", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto("/signup");
  await awaitHydrated(page, "[data-testid=signup-page]");
  const hint = page.getByTestId("shell-phone-note");
  await expect(hint).toBeVisible();
  await expect(hint).toHaveText(NEXT_LINE);
  await expect(page.getByTestId("signup-steps-preview")).toBeHidden();
  await expect(page.getByText("Good to know")).toBeHidden();
  await expect(page.getByText("Clinic owners only. Staff join through an invitation.")).toBeHidden();

  // The form comes straight after the hint: the h1 and the first field follow the 52 px bar and the one line, above the fold.
  const hintBox = (await hint.boundingBox())!;
  const h1Box = (await page.getByRole("heading", { level: 1, name: "Create your clinic account" }).boundingBox())!;
  const nameBox = (await page.getByLabel(/^Full name/).boundingBox())!;
  expect(h1Box.y).toBeGreaterThanOrEqual(hintBox.y + hintBox.height);
  expect(hintBox.y + hintBox.height, "the bar and the hint stay short").toBeLessThan(110);
  expect(nameBox.y + nameBox.height, "the first field is above the fold").toBeLessThan(PHONE.height / 2);
  // The empty error and notice live regions take no space: the form sits 24 px under the lead.
  expect(await leadToFormGap(page), "lead to form gap at 360").toBe(24);
  // The form is the first form on the page, and nothing focusable sits before it (the bar and the hint are plain text).
  await expect(page.locator("form").first()).toContainText("Create account");
  await expect(page.getByLabel(/^Full name/)).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  expect(await page.evaluate(() => document.activeElement === document.body || document.activeElement === null), "no control before the form").toBe(true);
});

test("signup at 768 px: the rail with the four steps to come beside the form", async ({ page }) => {
  await page.setViewportSize(TABLET);
  await page.goto("/signup");
  await awaitHydrated(page, "[data-testid=signup-page]");
  await expect(page.getByTestId("shell-phone-note")).toBeHidden();
  const steps = page.getByRole("navigation", { name: "After you create your account" });
  await expect(steps.getByRole("listitem")).toHaveText([
    /Clinic\s*Name your clinic/,
    /Billing details\s*For your GST invoices/,
    /Plan and AutoPay\s*14-day free trial/,
    /Ready\s*Open Today/,
  ]);
  await expect(steps.locator("[aria-current]")).toHaveCount(0);
  await expect(page.getByText("Good to know")).toBeVisible();
  await expect(page.getByText("We email an 8-digit code to confirm your address.")).toBeVisible();
  await expect(page.getByText("If you qualify for the 14-day free trial, nothing is charged before it ends.")).toBeVisible();
  await expect(page.getByText("Clinic owners only. Staff join through an invitation.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expectRailBeside(page, page.getByRole("banner"));
  expect(await leadToFormGap(page), "lead to form gap at 768").toBe(32);

  // D1: the rail is 280 px from exactly 720 px and 328 px from 1024 px; at 719 px the phone layout is back.
  const rail = page.getByRole("banner");
  await page.setViewportSize({ width: 720, height: 1024 });
  await expect.poll(async () => (await rail.boundingBox())?.width).toBe(280);
  await expect(page.getByTestId("shell-phone-note")).toBeHidden();
  await page.setViewportSize(DESKTOP);
  await expect.poll(async () => (await rail.boundingBox())?.width).toBe(328);
  await page.setViewportSize({ width: 719, height: 1024 });
  await expect(page.getByTestId("shell-phone-note")).toBeVisible();
  await expect(steps).toBeHidden();
});

test("signup details and the check-your-email step: axe, no blur or gradient, at 360, 768 and 1280", async ({ page }, testInfo) => {
  await page.setViewportSize(DESKTOP);
  await page.goto("/signup");
  await awaitHydrated(page, "[data-testid=signup-page]");
  await check(page, testInfo, "signup-details");

  // The code step inherits the frame: same rail and hint, its own h1.
  await page.setViewportSize(DESKTOP);
  await page.getByLabel(/^Full name/).fill("Synthetic Frame Owner");
  await page.getByLabel(/^Email/).fill(`e2e-clq22-long-synthetic-address-${randomBytes(4).toString("hex")}@example.test`);
  await page.getByLabel(/^Password/).fill(runPassword());
  await page.getByLabel(/^Confirm password/).fill(runPassword());
  await page.getByRole("checkbox", { name: /Terms of Service/ }).check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "After you create your account" })).toBeVisible();
  await check(page, testInfo, "signup-code");
  await page.setViewportSize(PHONE);
  await expect(page.getByTestId("shell-phone-note")).toHaveText(NEXT_LINE);
});

test("onboarding at 768 px: the shell's rail is beside the form (same 720 px switch as signup)", async ({ page }) => {
  const email = `e2e-clq22-owner-${randomBytes(4).toString("hex")}@example.test`;
  const created = await getAdminClient().auth.admin.createUser({
    email,
    password: runPassword(),
    email_confirm: true,
    user_metadata: { full_name: "Synthetic Rail Owner" },
  });
  expect(created.error).toBeNull();
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(runPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/clinic/new", { timeout: 30_000 });
  await awaitHydrated(page, "[data-testid=clinic-new] form");

  await page.setViewportSize(TABLET);
  const progress = page.getByRole("navigation", { name: "Setup progress" });
  await expect(progress.getByText("For your GST invoices")).toBeVisible();
  await expect(progress.locator("[aria-current=step]")).toHaveCount(1);
  await expect(progress.getByText("· Clinic")).toBeHidden();
  await expect(page.getByText(/Signed in as/)).toBeVisible();
  await expectRailBeside(page, page.getByRole("banner"));
  expect(await blurOrGradient(page), "blur or gradient on /clinic/new").toEqual([]);
  const axe = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(
    axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id),
    "axe /clinic/new at 768",
  ).toEqual([]);

  // Below 720 px the phone layout: the rail list is hidden, the "Step 1 of 4 · Clinic" line shows.
  await page.setViewportSize({ width: 719, height: 1024 });
  await expect(progress.getByText("· Clinic")).toBeVisible();
  // The step list collapses to the four 4 px segments (the labels are screen-reader only).
  await expect.poll(async () => (await progress.getByRole("listitem").first().boundingBox())?.height).toBeLessThanOrEqual(4);
  await expect(page.getByText(/Signed in as/)).toBeHidden();
});

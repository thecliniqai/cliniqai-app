/**
 * CLQ-13 (plan §5.3 item 7; DESIGN_SYSTEM §8): the onboarding shell's screens at 360, 820 and 1280 px, the whole page (rail,
 * progress and content): 0 serious/critical axe violations (WCAG 2.0/2.1/2.2 A+AA), no horizontal scroll, one h1, screenshots
 * attached for the visual check. Screens: step 1, step 2, step 3 (start and confirming), step 4 (ready) and the staff view of a
 * clinic in setup. Fake billing provider; synthetic users and clinics only. 0 retries.
 * Not here: the "sign-ups open soon" variant (it needs the platform-wide switch off, which the parallel billing specs need on).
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
import { guardedContext } from "../support/password-journeys";

test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: "serial" });
test.beforeAll(() => openSignup());

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
];

async function check(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const original = page.viewportSize();
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    await settleAnimations(page);
    const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    const tag = `${name}-${testInfo.project.name}-${size.width}`;
    await testInfo.attach(`axe-${tag}.json`, { body: JSON.stringify(results.violations, null, 2), contentType: "application/json" });
    await testInfo.attach(`screenshot-${tag}.png`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    const blocking = results.violations
      .filter((v) => v.impact === "serious" || v.impact === "critical")
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
    expect(blocking, `axe ${tag}`).toEqual([]);
    const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(scrolls, `horizontal scroll ${tag}`).toBe(false);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  }
  if (original) await page.setViewportSize(original);
}

async function signedInOwner(page: Page, tag: string): Promise<{ userId: string }> {
  const email = `e2e-clq13-a11y-${tag}@example.test`;
  const created = await getAdminClient().auth.admin.createUser({
    email,
    password: runPassword(),
    email_confirm: true,
    user_metadata: { full_name: "Synthetic A11y Owner" },
  });
  expect(created.error).toBeNull();
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(runPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/clinic/new", { timeout: 30_000 });
  return { userId: created.data.user!.id };
}

async function toStep3(page: Page, tag: string): Promise<void> {
  await awaitHydrated(page, "[data-testid=clinic-new] form");
  await page.getByLabel(/^Clinic name/).fill(`E2E Synthetic A11y ${tag}`);
  await page.getByRole("button", { name: "Create clinic and continue" }).click();
  await page.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
  await awaitHydrated(page, "[data-testid=billing-profile-form]");
}

async function saveProfile(page: Page): Promise<void> {
  await page.getByLabel(/^Legal name/).fill("Synthetic A11y Clinic Private Limited");
  await page.getByLabel(/^State/).selectOption("29");
  await page.getByTestId("billing-profile-save").click();
  await expect(page.getByTestId("trial-step")).toHaveAttribute("data-phase", "start");
}

test("steps 1, 2, 3 (start, confirming) and the staff view", async ({ page, browser }, testInfo) => {
  // 15 whole-page axe passes, two sign-ins and a checkout: ~19 s on a quiet machine, so the default 30 s left too little headroom
  // under load (CLQ-22: a 0-retry local run timed out in the last check; since D1 the rail also renders at 820 px).
  test.slow();
  const tag = randomBytes(4).toString("hex");
  const { userId } = await signedInOwner(page, tag);
  await check(page, testInfo, "step1");
  await toStep3(page, tag);
  await check(page, testInfo, "step2");
  await saveProfile(page);
  await check(page, testInfo, "step3-start");
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-dismiss").click();
  await expect(page.getByTestId("checkout-confirming")).toBeVisible();
  await check(page, testInfo, "step3-confirming");

  // A receptionist of the same clinic in setup: the shell without steps, no billing controls.
  const admin = getAdminClient();
  const { data: m } = await admin.from("memberships").select("tenant_id").eq("user_id", userId).single();
  const staffEmail = `e2e-clq13-a11y-staff-${tag}@example.test`;
  const staff = await admin.auth.admin.createUser({ email: staffEmail, password: runPassword(), email_confirm: true });
  expect(staff.error).toBeNull();
  await admin.from("memberships").insert({ user_id: staff.data.user!.id, tenant_id: (m as { tenant_id: string }).tenant_id, role: "receptionist", status: "active" });
  const { context, page: staffPage } = await guardedContext(browser);
  try {
    await staffPage.goto("/login");
    const submit = staffPage.getByRole("button", { name: "Sign in", exact: true });
    await expect(submit).toBeEnabled();
    await staffPage.getByLabel(/^Email/).fill(staffEmail);
    await staffPage.getByLabel(/^Password/).fill(runPassword());
    await submit.click();
    await staffPage.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
    await expect(staffPage.getByRole("heading", { level: 1, name: "Your clinic is being set up" })).toBeVisible();
    await expect(staffPage.getByRole("navigation", { name: "Setup progress" })).toHaveCount(0);
    await expect(staffPage.getByTestId("start-trial")).toHaveCount(0);
    await check(staffPage, testInfo, "staff");
  } finally {
    await context.close();
  }
});

test("step 4 (ready)", async ({ page }, testInfo) => {
  const tag = randomBytes(4).toString("hex");
  await signedInOwner(page, tag);
  await toStep3(page, tag);
  await saveProfile(page);
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-approve").click();
  await expect(page.getByTestId("checkout-success-go-today")).toBeFocused();
  await check(page, testInfo, "step4");
});

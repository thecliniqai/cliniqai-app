/**
 * CLQ-13 onboarding shell (plan §5.3 items 3, 5, 6, 8; PO D1, D3): resume mid-flow (sign out after step 1, reload at step 3, a
 * closed checkout, an approval made elsewhere), the step motion and reduced motion (E1), reflow at 320/360 px and 44 px touch
 * targets on every step, and the offer-code link opening the folded field. Fake billing provider in the e2e server's process;
 * nothing reaches Razorpay. Synthetic users and clinics only. 0 retries.
 */
import { randomBytes } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { runPassword } from "../support/run-data";
import { awaitHydrated } from "../support/hydrated";
import { openSignup } from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: "serial" });
test.beforeAll(() => openSignup());

async function newOwner(tag: string): Promise<{ email: string; userId: string }> {
  const email = `e2e-clq13-${tag}@example.test`;
  const created = await getAdminClient().auth.admin.createUser({
    email,
    password: runPassword(),
    email_confirm: true,
    user_metadata: { full_name: "Synthetic Resume Owner" },
  });
  expect(created.error).toBeNull();
  return { email, userId: created.data.user!.id };
}

async function signIn(page: Page, email: string, landing: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(runPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === landing, { timeout: 30_000 });
}

async function createClinic(page: Page, tag: string): Promise<void> {
  await awaitHydrated(page, "[data-testid=clinic-new] form");
  await page.getByLabel(/^Clinic name/).fill(`E2E Synthetic Resume ${tag}`);
  await page.getByRole("button", { name: "Create clinic and continue" }).click();
  await page.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
}

async function saveProfile(page: Page): Promise<void> {
  await awaitHydrated(page, "[data-testid=billing-profile-form]");
  await page.getByLabel(/^Legal name/).fill("Synthetic Resume Clinic LLP");
  await page.getByLabel(/^State/).selectOption("27");
  await page.getByTestId("billing-profile-save").click();
  await expect(page.getByTestId("billing-profile-summary")).toContainText("Synthetic Resume Clinic LLP");
}

function current(page: Page) {
  return page.getByRole("navigation", { name: "Setup progress" }).locator('[aria-current="step"]');
}

async function subscriptionOf(tenantId: string) {
  const { data } = await getAdminClient().from("tenant_subscriptions").select("status, provider_subscription_id").eq("tenant_id", tenantId).single();
  return data as { status: string; provider_subscription_id: string | null };
}

async function tenantOf(userId: string): Promise<string> {
  const { data } = await getAdminClient().from("memberships").select("tenant_id").eq("user_id", userId).single();
  return (data as { tenant_id: string }).tenant_id;
}

async function fakeAuthorize(request: APIRequestContext, subscriptionId: string): Promise<void> {
  const res = await request.post("/api/dev/billing-fake", { data: { action: "authenticate", subscriptionId } });
  expect(res.status()).toBe(200);
}

/** No horizontal scroll at 320 and 360 px (WCAG 1.4.10), and on touch every visible control in the page is at least 44 × 44. */
async function expectReflowAndTargets(page: Page, where: string, touch: boolean): Promise<void> {
  const original = page.viewportSize();
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 780 });
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    expect(fits, `${where} @${width}: no horizontal scroll`).toBe(true);
    if (!touch) continue;
    const small = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("button, a[href], input:not([type=hidden]):not([type=checkbox]), select, [role=button]"))
        .filter((el) => el.offsetParent !== null && !el.closest("[hidden]"))
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && (r.height < 43.5 || r.width < 43.5))
        .map(({ el, r }) => `${el.tagName.toLowerCase()} "${(el.textContent ?? "").trim().slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`),
    );
    expect(small, `${where} @${width}: touch targets below 44 px`).toEqual([]);
  }
  if (original) await page.setViewportSize(original);
}

test("resume mid-flow: sign out after step 1, reload at step 3, a closed checkout, an approval made elsewhere", async ({ page, request }) => {
  const tag = randomBytes(4).toString("hex");
  const owner = await newOwner(`resume-${tag}`);
  await signIn(page, owner.email, "/clinic/new");
  await expect(current(page)).toContainText("Clinic");
  await expect(page.getByText("Welcome, Synthetic Resume Owner.", { exact: false })).toBeVisible();
  await createClinic(page, tag);
  const tenantId = await tenantOf(owner.userId);

  // (a) Signed out after step 1: signing in again lands on step 2 with step 1 completed.
  await awaitHydrated(page, "[data-testid=billing-profile-form]");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL((u) => u.pathname === "/login", { timeout: 30_000 });
  await signIn(page, owner.email, "/onboarding/billing");
  await expect(current(page)).toContainText("Billing details");
  await expect(page.getByRole("navigation", { name: "Setup progress" }).getByRole("listitem").first()).toContainText("Completed: Clinic");

  // (b) Profile saved, reload: step 3 with the saved legal name.
  await saveProfile(page);
  await page.reload();
  await expect(current(page)).toContainText("Plan and AutoPay");
  await expect(page.getByTestId("billing-profile-summary")).toContainText("Synthetic Resume Clinic LLP");
  await expect(page.getByTestId("billing-profile-summary")).toContainText("Maharashtra");

  // (c) The checkout closed without a result, reload: "Confirming your AutoPay…" and no Start button (SUB §5.4).
  await awaitHydrated(page, "[data-testid=start-trial]");
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-dismiss").click();
  await expect(page.getByTestId("checkout-confirming")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Confirming your AutoPay…" })).toBeVisible();
  await expect(page.getByTestId("checkout-confirming")).toBeVisible();
  await expect(page.getByTestId("start-trial")).toHaveCount(0);

  // (d) Approved in the UPI app; the next load confirms from the provider and opens Today.
  const stored = await subscriptionOf(tenantId);
  expect(stored.provider_subscription_id).toMatch(/^sub_/);
  await fakeAuthorize(request, stored.provider_subscription_id!);
  await page.reload();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  expect((await subscriptionOf(tenantId)).status).toBe("trialing");

  // CLQ-43 (bug 5): onboarding saved the owner's signup name on the membership, and the shell shows it, never the email.
  const { data: member } = await getAdminClient().from("memberships").select("full_name").eq("user_id", owner.userId).eq("tenant_id", tenantId).single();
  expect((member as { full_name: string | null }).full_name).toBe("Synthetic Resume Owner");
  if ((page.viewportSize()?.width ?? 0) >= 1280) {
    const name = page.locator('[data-shell-nav="sidebar"] [data-shell-user-name]');
    await expect(name).toHaveText("Synthetic Resume Owner");
    await expect(name).not.toContainText("@");
  }
});

test("step motion (E1) plays once on a client step change and never under reduced motion; reflow and targets on each step", async ({ page }, testInfo) => {
  const touch = testInfo.project.name !== "desktop-chrome";
  const tag = randomBytes(4).toString("hex");
  const owner = await newOwner(`motion-${tag}`);
  await signIn(page, owner.email, "/clinic/new");
  await awaitHydrated(page, "[data-testid=clinic-new] form");
  await expectReflowAndTargets(page, "step 1", touch);
  await createClinic(page, tag);
  await awaitHydrated(page, "[data-testid=billing-profile-form]");
  await expectReflowAndTargets(page, "step 2", touch);

  // Without reduced motion: the step body enters with one animation of at most 200 ms after 2 → 3.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await saveProfile(page);
  const animations = await page.evaluate(() =>
    document
      .querySelector("[data-step-body]")!
      .getAnimations()
      .map((a) => Number(a.effect?.getComputedTiming().duration ?? 0)),
  );
  expect(animations.length, "one enter animation").toBe(1);
  expect(animations[0]).toBeLessThanOrEqual(200);
  await expectReflowAndTargets(page, "step 3", touch);

  // Reduced motion: 3 → 2 (Edit) and back show the content at once, no animation on the step body.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByTestId("billing-profile-edit").click();
  await expect(current(page)).toContainText("Billing details");
  const reduced = await page.evaluate(() => {
    const body = document.querySelector("[data-step-body]")!;
    return { running: body.getAnimations().length, opacity: getComputedStyle(body).opacity };
  });
  expect(reduced).toEqual({ running: 0, opacity: "1" });
});

test("an offer-code link opens the folded field, previews through the server and leaves no code in the address bar", async ({ page }) => {
  const tag = randomBytes(4).toString("hex");
  const owner = await newOwner(`code-${tag}`);
  await signIn(page, owner.email, "/clinic/new");
  await createClinic(page, tag);
  await saveProfile(page);

  // Folded by default.
  const toggle = page.getByRole("button", { name: "Have an offer code?" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByLabel(/^Offer code/)).toBeHidden();

  await page.goto(`/onboarding/billing?code=NOPE${tag.toUpperCase()}`);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByLabel(/^Offer code/)).toHaveValue(`NOPE${tag.toUpperCase()}`);
  await expect(page.getByTestId("coupon-error")).toHaveText("This code can't be used");
  expect(new URL(page.url()).search, "the code is stripped from the address bar").toBe("");
});

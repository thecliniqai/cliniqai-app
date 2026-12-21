/**
 * V2-13b 13B-02 J-A1 (AUTH-07, SUB §5.1, §5.4, PWA resume; D-8, D-10, D-19): an owner signs up at /signup (code from Mailpit), creates
 * the clinic, enters the billing profile, starts the free trial through the Fake checkout modal and lands on Today with the clinic
 * `trialing` and the first debit at 10:00 IST on day 15. A checkout closed without a result shows "Confirming your AutoPay…" and the
 * next load confirms from the provider (the modal result never reaches the server). A repeat owner gets no second trial.
 * The Fake provider runs in the e2e server's process (BILLING_PROVIDER=fake); nothing reaches Razorpay. Synthetic data only.
 * axe on every step (no serious/critical violation). 0 retries.
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { settleAnimations } from "../support/settle";
import { getAdminClient } from "../../helpers/supabase-admin";
import { mailCount, newestCode } from "../support/password-journeys";
import { runPassword } from "../support/run-data";
import { awaitHydrated } from "../support/hydrated";
import { expectBillingDocument, markDocument } from "../support/billing-document";
import { psql } from "../../helpers/sql";
import { sessionAuthFrom } from "@/lib/auth/session-age";
import { publicEnv } from "@/lib/env";

test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: "serial" });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function axeClean(page: Page, where: string): Promise<void> {
  // A control that just changed state fades between its looks; axe reads computed colours (06-02a flake root cause).
  await settleAnimations(page);
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

/** A valid synthetic supplier GSTIN (check character computed, never a real registration). */
const SYNTHETIC_SUPPLIER_GSTIN = "29AAACC1206D1ZC";

let previous: { public_signup_open: boolean; supplier_gstin: string | null } | null = null;

test.beforeAll(async () => {
  const admin = getAdminClient();
  const { data } = await admin.from("platform_settings").select("public_signup_open, supplier_gstin").single();
  previous = data as typeof previous;
  // D-10: code-less checkout needs the switch and a supplier GSTIN.
  await admin.from("platform_settings").update({ public_signup_open: true, supplier_gstin: SYNTHETIC_SUPPLIER_GSTIN }).eq("id", true);
});

// Not restored: the billing specs run in parallel and all need code-less checkout open (the e2e lane's own stack).
void previous;

const AUTH_COOKIE = /^(sb-[a-z0-9-]+-auth-token)(?:\.(\d+))?$/;

/** The `amr` claim of the session in the page's Supabase session cookie (whole or chunked). */
async function sessionAmr(page: Page): Promise<unknown> {
  const chunks = (await page.context().cookies())
    .map((c) => ({ c, m: AUTH_COOKIE.exec(c.name) }))
    .filter((x): x is { c: (typeof x)["c"]; m: RegExpExecArray } => x.m !== null && x.c.value !== "")
    .sort((a, b) => Number(a.m[2] ?? -1) - Number(b.m[2] ?? -1));
  expect(chunks.length, "a session cookie").toBeGreaterThan(0);
  let raw = decodeURIComponent(chunks.map((x) => x.c.value).join(""));
  if (raw.startsWith("base64-")) raw = Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8");
  const accessToken = (JSON.parse(raw) as { access_token: string }).access_token;
  const claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8")) as { amr?: unknown };
  return claims.amr;
}

/**
 * CLQ-14: the refresh token of the emailed-code session, read from the browser's own `POST /auth/v1/verify` answer (the code check runs
 * in the browser; the page signs in with the password right after, so there is no pause to read the cookie). Loopback stack only.
 */
function captureCodeSession(page: Page): () => string | null {
  let refreshToken: string | null = null;
  page.on("response", async (response) => {
    if (response.request().method() !== "POST" || !new URL(response.url()).pathname.endsWith("/auth/v1/verify")) return;
    try {
      const body = (await response.json()) as { refresh_token?: unknown };
      if (typeof body.refresh_token === "string" && body.refresh_token !== "") refreshToken = body.refresh_token;
    } catch {
      // Not a session answer (a refused code): nothing to capture.
    }
  });
  return () => refreshToken;
}

/** GoTrue's answer to a refresh with `token` on the local stack (never a hosted project). */
async function refreshStatus(token: string): Promise<number> {
  const base = new URL(publicEnv.NEXT_PUBLIC_SUPABASE_URL);
  expect(["127.0.0.1", "localhost", "[::1]"], "the local loopback stack only").toContain(base.hostname);
  const res = await fetch(new URL("/auth/v1/token?grant_type=refresh_token", base), {
    method: "POST",
    headers: { apikey: publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: token }),
  });
  return res.status;
}

async function signUpAndCreateClinic(page: Page, tag: string): Promise<{ email: string; tenantId: string; userId: string }> {
  const email = `e2e-13b02-owner-${tag}@example.test`;
  await page.goto("/login");
  await page.getByTestId("login-signup-link").click();
  await page.waitForURL((u) => u.pathname === "/signup");
  await awaitHydrated(page, "[data-testid=signup-page]");
  await axeClean(page, "signup details");
  const codeSession = captureCodeSession(page);
  await page.getByLabel(/^Full name/).fill("Synthetic Owner");
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(runPassword());
  await page.getByLabel(/^Confirm password/).fill(runPassword());
  await page.getByRole("checkbox", { name: /Terms of Service/ }).check();
  const before = await mailCount(email);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText(/we've emailed an 8-digit code/)).toBeVisible();
  await axeClean(page, "signup code");
  const code = await newestCode(email, before);
  await page.getByLabel(/8-digit code/).fill(code);
  await page.getByRole("button", { name: "Verify and continue" }).click();
  await page.waitForURL((u) => u.pathname === "/clinic/new", { timeout: 30_000 });
  // CLQ-14: onboarding continues on a PASSWORD session, not the emailed-code one (which the proxy ends 10 minutes after the code,
  // often before the AutoPay approval returns).
  expect(sessionAuthFrom(await sessionAmr(page)).kind, "session after signup").toBe("password");
  // CLQ-14: the emailed-code session was ended server-side (endOtherSessionsAfterSignupAction): its refresh token is refused by GoTrue.
  const codeRefresh = codeSession();
  expect(codeRefresh, "the code check answered with a session").not.toBeNull();
  expect(await refreshStatus(codeRefresh!), "the emailed-code session's refresh token after signup").toBeGreaterThanOrEqual(400);

  // CLQ-13: step 1 of 4, one h1, "Email verified" shown.
  await expectStep(page, 1, "Clinic");
  await expect(page.getByText("Email verified")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Name your clinic" })).toBeVisible();
  await expect(page.getByText(/^Welcome, Synthetic Owner\./)).toBeVisible();
  await page.getByLabel(/^Clinic name/).fill(`E2E Synthetic Signup ${tag}`);
  // The staging bug: router.push from /clinic/new kept /clinic/new's CSP and Razorpay was blocked. It must load a billing document.
  await markDocument(page);
  await page.getByRole("button", { name: /Create/ }).click();
  await page.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
  await expectBillingDocument(page, "/onboarding/billing");

  const admin = getAdminClient();
  const { data: users } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const user = users.users.find((u) => u.email === email);
  expect(user?.email_confirmed_at).toBeTruthy();
  const { data: m } = await admin.from("memberships").select("tenant_id, role").eq("user_id", user!.id).single();
  expect(m).toMatchObject({ role: "owner" });
  return { email, tenantId: (m as { tenant_id: string }).tenant_id, userId: user!.id };
}

/**
 * CLQ-13 (plan §2.4, §5.3 item 1): the progress at a step. One nav "Setup progress" with exactly four items; exactly one
 * `aria-current="step"` whose text is the step's label, the earlier ones "Completed:"; "Step n of 4" shown; one h1. At the ready
 * step no item is current and "Setup complete" is shown.
 */
async function expectStep(page: Page, n: 1 | 2 | 3 | "complete", label?: string): Promise<void> {
  const nav = page.getByRole("navigation", { name: "Setup progress" });
  const items = nav.getByRole("listitem");
  await expect(items).toHaveCount(4);
  if (n === "complete") {
    await expect(nav.locator('[aria-current="step"]')).toHaveCount(0);
    await expect(nav.getByText("Setup complete")).toBeVisible();
    for (let i = 0; i < 4; i += 1) await expect(items.nth(i)).toContainText("Completed:");
  } else {
    await expect(nav.locator('[aria-current="step"]')).toHaveCount(1);
    await expect(nav.locator('[aria-current="step"]')).toContainText(label!);
    await expect(nav.getByText(`Step ${n} of 4`)).toBeVisible();
    for (let i = 0; i < 4; i += 1) {
      if (i < n - 1) await expect(items.nth(i)).toContainText("Completed:");
      else await expect(items.nth(i)).not.toContainText("Completed:");
    }
  }
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
}

async function saveProfile(page: Page): Promise<void> {
  await awaitHydrated(page, "[data-testid=billing-profile-form]");
  await expectStep(page, 2, "Billing details");
  await expect(page.getByRole("heading", { level: 1, name: "Billing details" })).toBeVisible();
  await axeClean(page, "billing profile");
  await page.getByLabel(/^Legal name/).fill("Synthetic Clinic Private Limited");
  await page.getByLabel(/^State/).selectOption("29");
  await page.getByTestId("bp-branches").check();
  await page.getByTestId("billing-profile-save").click();
  await expect(page.getByTestId("billing-profile-summary")).toContainText("Synthetic Clinic Private Limited");
  // CLQ-13 (plan §2.4): a client step change moves focus to the new h1 and the document title follows it.
  await expectStep(page, 3, "Plan and AutoPay");
  const h1 = page.getByRole("heading", { level: 1 });
  await expect(h1).toBeFocused();
  await expect.poll(() => page.title()).toBe(`${await h1.innerText()} · CliniQ AI`);
}

async function subscriptionOf(tenantId: string) {
  const { data } = await getAdminClient()
    .from("tenant_subscriptions")
    .select("status, trial_start, trial_end, provider_subscription_id, trial_eligible")
    .eq("tenant_id", tenantId)
    .single();
  return data as { status: string; trial_start: string | null; trial_end: string | null; provider_subscription_id: string | null; trial_eligible: boolean };
}

async function fakeAuthorize(request: APIRequestContext, subscriptionId: string): Promise<void> {
  const res = await request.post("/api/dev/billing-fake", { data: { action: "authenticate", subscriptionId } });
  expect(res.status()).toBe(200);
}

test("J-A1: signup → code → clinic → profile → AutoPay checkout → trialing → Today", async ({ page }) => {
  const tag = randomBytes(4).toString("hex");
  const { tenantId } = await signUpAndCreateClinic(page, tag);
  await saveProfile(page);

  // CLQ-13 (PO D9 iv): the short lead; the amounts and the date are in the plan slip, the rows and the timeline.
  await expect(page.getByRole("heading", { level: 1, name: "Start your 14-day free trial" })).toBeFocused();
  const copy = page.getByTestId("trial-copy");
  await expect(copy).toContainText("Set up AutoPay once. Nothing is charged before");
  const plan = page.getByTestId("plan-summary");
  await expect(plan).toContainText("₹1,499 + GST / month");
  await expect(plan).toContainText("₹1,768.82 per month incl. 18% GST");
  await expect(plan).toContainText("AutoPay verification, refunded");
  await expect(plan).toContainText("AI features: Coming soon");
  await expect(page.getByRole("list", { name: "What happens and when" }).getByRole("listitem")).toHaveCount(3);
  await expect(page.getByTestId("trust-notes")).toContainText("₹5 is refunded automatically.");
  await expect(page.getByTestId("trust-notes")).toContainText("CliniQ AI never sees your card number or UPI PIN.");

  // "Edit" on "Billed to" goes back to step 2 (focus on its h1); saving returns to step 3.
  await page.getByTestId("billing-profile-edit").click();
  await expectStep(page, 2, "Billing details");
  await expect(page.getByRole("heading", { level: 1, name: "Billing details" })).toBeFocused();
  await expect(page.getByLabel(/^Legal name/)).toHaveValue("Synthetic Clinic Private Limited");
  await page.getByTestId("billing-profile-save").click();
  await expectStep(page, 3, "Plan and AutoPay");
  await axeClean(page, "start trial");
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  const visited: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });
  await page.getByTestId("checkout-approve").click();
  // CLQ-14: our own success status with a focused "Go to Today"; no timed move (WCAG 2.2.1): the owner goes on with the button.
  const success = page.getByTestId("checkout-success");
  await expect(success.getByRole("status")).toContainText("AutoPay is set up");
  await expect(success.getByRole("status")).toContainText("Free trial until");
  const go = page.getByTestId("checkout-success-go-today");
  await expect(go).toBeFocused();
  // CLQ-13: step 4, every step completed; the h1 names the clinic.
  await expectStep(page, "complete");
  await expect(page.getByRole("heading", { level: 1, name: `E2E Synthetic Signup ${tag} is ready` })).toBeVisible();
  await expect(success).toContainText("Refunded automatically");
  await axeClean(page, "checkout success");
  expect(new URL(page.url()).pathname, "the success status stays until the owner moves on").toBe("/onboarding/billing");
  await go.click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  await expect(page.locator("[data-today-board]").filter({ visible: true }).first()).toBeVisible();
  expect(visited, "never sent to /login").not.toContain("/login");
  expect(new URL(page.url()).pathname).toBe("/today");

  const sub = await subscriptionOf(tenantId);
  expect(sub.status).toBe("trialing");
  // SUB §4: the first debit at 10:00 IST (04:30 UTC) on the IST date of authorisation + 14 days.
  expect(new Date(sub.trial_end!).getUTCHours()).toBe(4);
  expect(new Date(sub.trial_end!).getUTCMinutes()).toBe(30);
  const days = (Date.parse(sub.trial_end!) - Date.parse(sub.trial_start!)) / 86_400_000;
  expect(days).toBeGreaterThan(13);
  expect(days).toBeLessThanOrEqual(15);
});

test("CLQ-14: the success status waits for the owner; Enter on the focused 'Go to Today' opens Today", async ({ page }) => {
  const tag = randomBytes(4).toString("hex");
  const { tenantId } = await signUpAndCreateClinic(page, tag);
  await saveProfile(page);
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-approve").click();
  const go = page.getByTestId("checkout-success-go-today");
  await expect(go).toBeFocused();
  // Nothing moves the page on its own: the trial is already applied on the server, and the page is still the status.
  await expect.poll(async () => (await subscriptionOf(tenantId)).status).toBe("trialing");
  expect(new URL(page.url()).pathname).toBe("/onboarding/billing");
  await expect(page.getByTestId("checkout-success")).toBeVisible();
  // Keyboard: the focused button activates with Enter (a hard navigation to Today).
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  await expect(page.locator("[data-today-board]").filter({ visible: true }).first()).toBeVisible();
});

test("checkout closed without a result: 'Confirming your AutoPay…', then trialing from the provider on the next load", async ({ page, request }) => {
  const tag = randomBytes(4).toString("hex");
  const { tenantId } = await signUpAndCreateClinic(page, tag);
  await saveProfile(page);
  await page.getByTestId("start-trial").click();
  await expect(page.getByTestId("checkout-modal")).toBeVisible();
  await page.getByTestId("checkout-dismiss").click();
  await expect(page.getByTestId("checkout-confirming")).toBeVisible();
  await axeClean(page, "confirming");

  // The owner approved in the UPI app; the modal's result never reached the page (iOS standalone return).
  const stored = await subscriptionOf(tenantId);
  expect(stored.status).toBe("incomplete");
  expect(stored.provider_subscription_id).toMatch(/^sub_/);
  await fakeAuthorize(request, stored.provider_subscription_id!);

  // Reopening the app: the server fetches the stored subscription and applies it (no client state).
  await page.goto("/onboarding/billing");
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  expect((await subscriptionOf(tenantId)).status).toBe("trialing");
});

test("a repeat owner gets no second trial: the clinic needs a platform grant and starts with AutoPay at once", async ({ page }) => {
  const admin = getAdminClient();
  const tag = randomBytes(4).toString("hex");
  const email = `e2e-13b02-repeat-${tag}@example.test`;
  const created = await admin.auth.admin.createUser({ email, password: runPassword(), email_confirm: true });
  expect(created.error).toBeNull();
  const userId = created.data.user!.id;
  // A clinic this owner already trialled (and left).
  const { data: old } = await admin.from("tenants").insert({ name: `E2E Synthetic Old ${tag}` }).select("id").single();
  await admin.from("memberships").insert({ user_id: userId, tenant_id: (old as { id: string }).id, role: "owner", status: "active" });
  await admin
    .from("tenant_subscriptions")
    .update({ status: "trialing", trial_start: new Date().toISOString(), trial_end: new Date(Date.now() + 86_400_000).toISOString(), access_ends_at: new Date(Date.now() + 2 * 86_400_000).toISOString(), trial_consumed: true })
    .eq("tenant_id", (old as { id: string }).id);
  await admin.from("memberships").update({ status: "removed", removed_at: new Date().toISOString() }).eq("user_id", userId);

  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(runPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname !== "/login", { timeout: 30_000 });
  await page.goto("/clinic/new");
  await expect(page.getByTestId("clinic-new-not-member")).toBeVisible();
  await axeClean(page, "neutral page");

  // Admin override (SQL editor, platform admin; SUB §4): one more clinic, charged at once.
  psql(
    `insert into public.platform_admins (user_id, granted_by) values ('${userId}', '${userId}') on conflict do nothing; ` +
      `select platform.grant_owner_new_clinic('${userId}', false, 'Synthetic e2e second clinic', '${userId}');`,
  );

  await page.goto("/clinic/new");
  await page.getByLabel(/^Clinic name/).fill(`E2E Synthetic Repeat ${tag}`);
  await page.getByRole("button", { name: /Create/ }).click();
  await page.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
  await saveProfile(page);
  await expect(page.getByTestId("trial-copy")).toContainText("Your plan starts today");
  await expect(page.getByTestId("start-trial")).toHaveText("Set up AutoPay");
});

/**
 * R8 accessibility checks for the screens V2-01 changed (V2-02 plan 02-03a, ruling RL-17; CLAUDE.md DoD 3).
 *
 * BLOCKING — the three new V2-01 auth pages (login, forgot-password, join) at 360, 820 and 1280 px: 0 serious or
 * critical axe violations (WCAG 2.0/2.1/2.2 A+AA tags) and no horizontal scroll at 360 px. V2-03 03-12a adds the
 * forgot-password "set a new password" step and the /profile change-password form (scoped to the form; the rest of
 * /profile is v1 and FMP-owned) under the same rules.
 * REPORT-ONLY — the four V2-01-touched v1 components (staff edit, invite form, Sign & Bill modal, DPDP export
 * control) at 360 px: the axe result is attached as JSON and summarised (with horizontal overflow) in an annotation
 * naming the owning FMP milestone; the test fails only if the component cannot be reached. Their a11y debt is
 * replaced in V2-06…V2-11.
 *
 * Runs on the desktop-chrome project only (the specs set their own viewport); see playwright.config.ts.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test } from "../fixtures";
import { readRunData, storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { PRODUCT_NAME } from "@/lib/design/brand";

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const BLOCKING_IMPACTS = new Set(["serious", "critical"]);
const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
];

type AxeResults = Awaited<ReturnType<AxeBuilder["analyze"]>>;

function seriousOrCritical(results: AxeResults) {
  return results.violations
    .filter((v) => BLOCKING_IMPACTS.has(v.impact ?? ""))
    .map((v) => ({ id: v.id, impact: v.impact, help: v.help, targets: v.nodes.map((n) => n.target.join(" ")) }));
}

async function attach(testInfo: TestInfo, name: string, results: AxeResults): Promise<void> {
  await testInfo.attach(`axe-${name}.json`, {
    body: JSON.stringify({ url: results.url, violations: results.violations }, null, 2),
    contentType: "application/json",
  });
}

async function hasHorizontalScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
}

// --- Blocking: V2-01 auth pages ---------------------------------------------------------------------------------
const AUTH_PAGES: Array<{ name: string; path: string; ready: (page: Page) => Promise<void> }> = [
  {
    name: "login",
    path: "/login",
    ready: (page) => expect(page.getByRole("heading", { name: `Sign in to ${PRODUCT_NAME}` })).toBeVisible(),
  },
  {
    name: "forgot-password",
    path: "/forgot-password",
    ready: (page) => expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible(),
  },
  {
    name: "join (incomplete link)",
    path: "/join",
    ready: (page) => expect(page.getByText("This invitation link is incomplete.")).toBeVisible(),
  },
  {
    // V2-05 05-07b: /join renders from peek_invitation, so a token that is not a minted one reads as not valid (the
    // pending invitation and its set-password form are covered by tests/e2e/auth/join-invite.spec.ts).
    name: "join (unknown link)",
    path: "/join?token=e2e-synthetic-token",
    ready: (page) => expect(page.getByText("This invitation link is not valid. Ask your clinic to send a new one.")).toBeVisible(),
  },
];

test.describe("R8 blocking: V2-01 auth pages", () => {
  for (const authPage of AUTH_PAGES) {
    for (const size of WIDTHS) {
      test(`${authPage.name} at ${size.width}px: 0 serious/critical axe violations`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        await page.goto(authPage.path);
        await authPage.ready(page);
        // Credential forms keep submit disabled until hydration, then fade it to its enabled look (v1: opacity; the
        // 06-02a Button: a 120 ms colour transition). Scan the settled page the user sees, not a frame mid-transition
        // (02-06 hydration guard; 06-02a: wait for every finite animation, not only opacity).
        const submits = page.locator('button[type="submit"]');
        if (await submits.count()) {
          await expect(submits.first()).toBeEnabled();
          await expect
            .poll(() => submits.first().evaluate((el) => getComputedStyle(el).opacity))
            .toBe("1");
        }
        await settleAnimations(page);

        const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        await attach(testInfo, `${authPage.name}-${size.width}`, results);
        expect(seriousOrCritical(results), "serious/critical axe violations").toEqual([]);

        if (size.width === 360) {
          expect(await hasHorizontalScroll(page), "horizontal scroll at 360px").toBe(false);
        }
      });
    }
  }
});

async function settle(page: Page): Promise<void> {
  const submits = page.locator('button[type="submit"]');
  if (await submits.count()) {
    await expect(submits.first()).toBeEnabled();
    await expect.poll(() => submits.first().evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  }
  await settleAnimations(page);
}

// --- Blocking: 03-12a password screens ---------------------------------------------------------------------------
test.describe("R8 blocking: 03-12a password screens", () => {
  for (const size of WIDTHS) {
    test(`forgot-password set-a-new-password step at ${size.width}px: 0 serious/critical`, async ({ page }, testInfo) => {
      await page.setViewportSize(size);
      // The step is reached for any address (the answer never reveals whether the account exists); no email is sent
      // for an unknown one.
      await page.goto("/forgot-password");
      await settle(page);
      await page.getByLabel(/^Email/).fill(`a11y-nobody-${size.width}-${Date.now()}@example.com`);
      await page.getByRole("button", { name: "Send code" }).click();
      await expect(page.getByRole("heading", { name: "Set a new password" })).toBeVisible();
      await settle(page);

      const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      await attach(testInfo, `forgot-password-reset-step-${size.width}`, results);
      expect(seriousOrCritical(results), "serious/critical axe violations").toEqual([]);
      if (size.width === 360) expect(await hasHorizontalScroll(page), "horizontal scroll at 360px").toBe(false);
    });
  }

  test.describe("profile change-password form (nurse)", () => {
    test.use({ storageState: storageStatePath("nurse") });

    for (const size of WIDTHS) {
      test(`change-password form at ${size.width}px: 0 serious/critical`, async ({ page }, testInfo) => {
        await page.setViewportSize(size);
        await page.goto("/profile");
        const form = page.locator('form[aria-labelledby="change-password-title"]');
        await expect(form.getByRole("button", { name: "Change password" })).toBeEnabled();
        await expect.poll(() => form.getByRole("button", { name: "Change password" }).evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
        // The enabled button fades in from the disabled look (120 ms colours); a mid-fade frame failed contrast once.
        await settleAnimations(page);

        const results = await new AxeBuilder({ page }).withTags(TAGS).include('form[aria-labelledby="change-password-title"]').analyze();
        await attach(testInfo, `profile-change-password-${size.width}`, results);
        expect(seriousOrCritical(results), "serious/critical axe violations").toEqual([]);
        if (size.width === 360) {
          // The form itself must fit the viewport (the rest of /profile is v1 and FMP-owned).
          const overflow = await form.evaluate((el) => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > window.innerWidth);
          expect(overflow, "change-password form overflows at 360px").toBe(false);
        }
      });
    }
  });
});

// --- Report-only: V2-01-touched v1 components ---------------------------------------------------------------------
async function reportOnly(page: Page, testInfo: TestInfo, name: string, owner: string, scope?: string): Promise<void> {
  let builder = new AxeBuilder({ page }).withTags(TAGS);
  if (scope) builder = builder.include(scope);
  const results = await builder.analyze();
  await attach(testInfo, name, results);
  const blocking = seriousOrCritical(results);
  const overflow = await hasHorizontalScroll(page);
  testInfo.annotations.push({
    type: "axe-report-only",
    description:
      `${name}: ${blocking.length} serious/critical violation(s)` +
      (blocking.length ? ` [${[...new Set(blocking.map((v) => v.id))].join(", ")}]` : "") +
      `; horizontal scroll at 360px: ${overflow ? "yes" : "no"}; owner ${owner}`,
  });
}

test.describe("R8 report-only: V2-01-touched v1 components (owner)", () => {
  test.use({ storageState: storageStatePath("owner"), viewport: { width: 360, height: 780 } });

  test("staff invite form", async ({ page }, testInfo) => {
    await page.goto("/staff");
    await expect(page.getByLabel(/^Staff Email Address/)).toBeVisible();
    await reportOnly(page, testInfo, "staff-invite-form", "FMP M4.7 (staff/settings)", "form:has(#role)");
  });

  test("staff edit modal", async ({ page }, testInfo) => {
    await page.goto("/staff");
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect(page.locator("#edit-staff-title")).toBeVisible();
    await reportOnly(page, testInfo, "staff-edit-modal", "FMP M4.7 (staff/settings)", '[aria-labelledby="edit-staff-title"]');
  });

  test("DPDP export control on the patient page", async ({ page }, testInfo) => {
    // V2-11 11-02: the export sits on the record's Consent tab.
    await page.goto(`/patients/${readRunData().tenantA.patientId}/consent`);
    await expect(page.getByRole("button", { name: /Download Medical Summary/ })).toBeVisible();
    await reportOnly(page, testInfo, "dpdp-export-control", "FMP M4 (patient detail)");
  });
});

test.describe("R8 report-only: V2-01-touched v1 components (doctor)", () => {
  test.use({ storageState: storageStatePath("doctor"), viewport: { width: 360, height: 780 } });

  test("Sign & Bill modal", async ({ page }, testInfo) => {
    await page.goto(`/consultation/${readRunData().tenantA.visitId}`);
    await page.getByRole("button", { name: /Finish visit/ }).first().click();
    await expect(page.getByRole("dialog", { name: "Complete & Sign Consultation" })).toBeVisible();
    await reportOnly(page, testInfo, "sign-and-bill-modal", "FMP M4.4 (consultation finish)", '[role="dialog"][data-overlay="sheet"]');
  });
});

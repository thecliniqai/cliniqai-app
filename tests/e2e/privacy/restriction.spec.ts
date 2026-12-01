/**
 * V2-13 13-02 tracer (P1-11, P1-17, D-4): the restrict path through the staff UI.
 *
 * A receptionist records an erasure request on a fresh synthetic patient's record (the record's Consent tab); the owner decides
 * "restrict" with a reason in /settings/privacy; the receptionist then cannot open the record (404) nor see the patient in the directory,
 * while the owner still sees the record, read-only, under the restricted banner; the owner lifts the restriction and the receptionist
 * sees the record again. axe (0 serious or critical) on the register and the privacy card at 360/820/1280, no horizontal scroll at 360.
 * Runs on desktop-chrome, pixel-7 and iphone-15, each with its own patient (the device matters for the dialog and the tab layout).
 */
import { randomInt } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Browser, Page } from "@playwright/test";
import { expect, routeLoopbackOnly, test } from "../fixtures";
import { readRunData, storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { E2E_BASE_URL } from "../support/app-env";
import { psql } from "../../helpers/sql";

const DEVICES = ["desktop-chrome", "pixel-7", "iphone-15"];
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/**
 * A synthetic mobile in +91 99xxxxxxxx, a range no other spec uses: the run's clinic-B patient (global-setup) and the M0 data use
 * +91 90000xxxxx, and journey-09 asserts clinic B's phone never appears in clinic A's pages, so a patient of clinic A created here must
 * never share it (CI 46541888166: a +9190000<time> number collided with clinic B's).
 */
function privacyPhone(): string {
  return `+9199${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;
}

test.use({ storageState: storageStatePath("owner") });

let tenantId: string;
let patientId: string;
let patientName: string;

test.beforeEach(({}, testInfo) => {
  test.skip(!DEVICES.includes(testInfo.project.name), "the privacy flows run on the three PR devices");
  const run = readRunData();
  tenantId = run.tenantA.id;
  const owner = run.tenantA.users.owner.id;
  patientName = `Synthetic Privacy ${testInfo.project.name.replace(/[^a-z0-9]/gi, "")} ${Date.now().toString(36)}`;
  [patientId] = psql(
    `insert into public.patients (tenant_id, full_name, phone, created_by) values ('${tenantId}', '${patientName}', ` +
      `'${privacyPhone()}', '${owner}') returning id`,
  );
});

test.afterEach(() => {
  if (!patientId) return;
  // Synthetic cleanup on the local stack: the request, the restriction and the patient (the run's tenant teardown would also remove them).
  psql(`delete from public.privacy_requests where patient_id = '${patientId}'`);
  psql(`delete from private.restricted_patients where patient_id = '${patientId}'`);
  psql(`delete from public.patients where id = '${patientId}'`);
});

async function asRole(browser: Browser, role: "receptionist"): Promise<{ page: Page; close: () => Promise<void>; blocked: string[] }> {
  const blocked: string[] = [];
  const context = await browser.newContext({ baseURL: E2E_BASE_URL, serviceWorkers: "block", storageState: storageStatePath(role) });
  await routeLoopbackOnly(context, blocked);
  const page = await context.newPage();
  return { page, blocked, close: () => context.close() };
}

async function openPrivacyTab(page: Page) {
  await page.goto(`/patients/${patientId}/consent`);
  await expect(page.getByTestId("privacy-section")).toBeVisible({ timeout: 20_000 });
}

async function axeClean(page: Page, selector: string) {
  for (const width of [360, 820, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await settleAnimations(page);
    const axe = await new AxeBuilder({ page }).include(selector).withTags(TAGS).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${width}:${v.id}`)).toEqual([]);
    if (width === 360) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, "horizontal scroll at 360px").toBe(false);
    }
  }
}

test("receptionist records an erasure request; owner restricts; the receptionist loses the record, the owner keeps it read-only", async ({ page, browser }) => {
  const rec = await asRole(browser, "receptionist");
  try {
    // 1. The receptionist records the request.
    await openPrivacyTab(rec.page);
    await rec.page.getByTestId("privacy-record-kind").selectOption("erasure");
    await rec.page.getByTestId("privacy-record-note").fill("Synthetic: asked to be forgotten");
    await rec.page.getByTestId("privacy-record-submit").click();
    await expect(rec.page.getByText("Request recorded. It is due in 30 days.")).toBeVisible();
    const [requestId] = psql(`select id from public.privacy_requests where patient_id = '${patientId}' and kind = 'erasure'`);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);

    // 2. The owner restricts it from the register.
    await page.goto("/settings/privacy?view=open");
    await expect(page.getByTestId("privacy-register")).toBeVisible({ timeout: 20_000 });
    await axeClean(page, "[data-testid='privacy-register']");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByTestId(`privacy-decide-${requestId}`).click();
    const dialog = page.getByTestId("privacy-decide-dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("privacy-decision-restrict").click();
    await dialog.getByTestId("privacy-reason").fill("Synthetic: patient asked; legal hold applies");
    await dialog.getByTestId("privacy-decide-submit").click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    expect(psql(`select status || ':' || decision from public.privacy_requests where id = '${requestId}'`)).toEqual(["executed:restrict"]);

    // 3. The receptionist can no longer open or find the patient.
    const res = await rec.page.goto(`/patients/${patientId}`);
    expect(res?.status()).toBe(404);
    await rec.page.goto("/patients");
    await expect(rec.page.getByRole("heading").first()).toBeVisible({ timeout: 20_000 });
    await expect(rec.page.getByText(patientName)).toHaveCount(0);

    // 4. The owner sees the record, read-only, under the banner; the privacy card is axe-clean.
    await page.goto(`/patients/${patientId}/consent`);
    await expect(page.getByTestId("privacy-restricted-banner")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("privacy-section")).toBeVisible();
    await axeClean(page, "[data-testid='privacy-section']");
    await page.setViewportSize({ width: 1280, height: 900 });

    // 5. The owner lifts the restriction; the receptionist sees the record again.
    await page.getByTestId("privacy-lift").click();
    await page.getByTestId("privacy-lift-reason").fill("Synthetic: request resolved");
    await page.getByTestId("privacy-lift-submit").click();
    await expect(page.getByTestId("privacy-restricted-banner")).toHaveCount(0, { timeout: 20_000 });
    const again = await rec.page.goto(`/patients/${patientId}`);
    expect(again?.status()).toBe(200);
    expect(rec.blocked).toEqual([]);
  } finally {
    await rec.close();
  }
});

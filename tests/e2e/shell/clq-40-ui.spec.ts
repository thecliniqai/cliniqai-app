/**
 * CLQ-40 minor UI, through the real app on the PR projects:
 *   - the phone Schedule's head ("Schedule · <clinic>") keeps 12 px (plus the safe area) above it, not 8 (phone only);
 *   - on Schedule load the live badge goes straight to Live: "Reconnecting" is never drawn while the channel is still connecting (desktop, where the head
 *     carries the badge beside the calendar);
 *   - the sidebar's user block names the member by full name, not email (from 1280 px, where the sidebar is drawn).
 * Each test has its own clinic; synthetic data only.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";
import { testTag } from "../support/m0-data";
import { uiSignIn } from "../support/password-journeys";
import { scheduleHydrated } from "../support/schedule-page";

test.use({ storageState: { cookies: [], origins: [] } });

const OWNER_NAME = "Dr Synthetic Shell Owner";

async function clinicWithNamedOwner(): Promise<SeededTenant> {
  const owner = await seedTenantWithOwner(`E2E Synthetic CLQ40 ${testTag()}`);
  const { error } = await getAdminClient().from("memberships").update({ full_name: OWNER_NAME }).eq("tenant_id", owner.tenantId).eq("user_id", owner.userId);
  if (error) throw new Error(`clq-40 seed: ${error.message}`);
  return owner;
}

/** Every value `data-live-status` takes in the page, from the first paint (a MutationObserver installed before any script runs). */
async function recordLiveStates(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __liveStates: string[] }).__liveStates = seen;
    const record = () => {
      for (const el of document.querySelectorAll("[data-live-status]")) {
        const v = el.getAttribute("data-live-status") ?? "";
        if (seen[seen.length - 1] !== v) seen.push(v);
      }
    };
    new MutationObserver(record).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-live-status"] });
  });
}

test("phone: the Schedule head has its top spacing", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 1280) >= 768, "the phone Schedule head is below 768 px");
  const owner = await clinicWithNamedOwner();
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/schedule");
  await scheduleHydrated(page);
  const head = page.locator("[data-schedule-head]");
  await expect(head).toBeVisible();
  const padTop = await head.evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
  expect(padTop).toBeGreaterThanOrEqual(12);
  const title = head.getByRole("heading", { level: 1, name: "Schedule" });
  const box = await title.boundingBox();
  expect(box && box.y).toBeGreaterThanOrEqual(12);
});

test("desktop: Schedule load shows Live without a Reconnecting flash", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 1024, "the desktop Schedule head");
  const owner = await clinicWithNamedOwner();
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await recordLiveStates(page);
  await page.goto("/schedule");
  await scheduleHydrated(page);
  await expect(page.locator("[data-live-status]").filter({ visible: true }).first()).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
  const states = await page.evaluate(() => (window as unknown as { __liveStates: string[] }).__liveStates);
  expect(states).toContain("live");
  expect(states.slice(0, states.indexOf("live"))).not.toContain("reconnecting");
});

test("the sidebar names the user by full name, not email", async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) < 1280, "the sidebar is drawn from 1280 px");
  const owner = await clinicWithNamedOwner();
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/schedule");
  const name = page.locator('[data-shell-nav="sidebar"] [data-shell-user-name]');
  await expect(name).toHaveText(OWNER_NAME);
  await expect(name).not.toContainText("@");
  await expect(name).toHaveAttribute("title", owner.userEmail);
});

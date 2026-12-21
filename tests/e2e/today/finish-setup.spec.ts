/**
 * CLQ-13 B1 (plan §2.6, §5.3 item 9; PO D8): the Today "Finish setting up {clinic}" list. The owner of a fresh trialing clinic sees
 * "1 of 4 done" with links to the Settings pages; the clinic address saved (as Settings → Clinic stores it) turns it into "2 of 4";
 * "Hide" removes it and it stays hidden after a reload (a device preference, per clinic). A receptionist never sees it (checked after
 * hydration; the role gate of the read itself is in tests/onboarding/setup-checklist-db.spec.ts). axe on the card.
 * Synthetic clinics and users only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { settleAnimations } from "../support/settle";
import { testTag } from "../support/m0-data";
import { boardHydrated } from "../support/today-page";

test.use({ storageState: { cookies: [], origins: [] } });

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
  await page.locator("[data-today-board]").filter({ visible: true }).first().waitFor();
}

test("owner: 1 of 4 → the address saved → 2 of 4; Hide stays hidden after a reload", async ({ page }) => {
  const name = `E2E Synthetic Setup ${testTag()}`;
  const owner = await seedTenantWithOwner(name);
  await getAdminClient().from("tenants").update({ address: null }).eq("id", owner.tenantId);
  await signIn(page, owner.userEmail);

  const card = page.getByTestId("finish-setup");
  await expect(card.getByRole("heading", { level: 2, name: `Finish setting up ${name}` })).toBeVisible();
  await expect(page.getByTestId("finish-setup-progress")).toHaveText("1 of 4 done");
  await expect(card.locator('[data-setup-item="plan"]')).toContainText("Done: Free trial started");
  await expect(card.getByRole("link", { name: /Add the clinic address/ })).toHaveAttribute("href", "/settings/clinic");
  await expect(card.getByRole("link", { name: /Add doctor details/ })).toHaveAttribute("href", "/settings/clinic");
  await expect(card.getByRole("link", { name: /Invite your team/ })).toHaveAttribute("href", "/settings/team");
  await settleAnimations(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).include("[data-testid='finish-setup']").analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);

  await getAdminClient().from("tenants").update({ address: "7 Synthetic Street, Mysuru" }).eq("id", owner.tenantId);
  await page.reload();
  await expect(page.getByTestId("finish-setup-progress")).toHaveText("2 of 4 done");
  await expect(card.locator('[data-setup-item="address"]')).toHaveAttribute("data-done", "true");
  await expect(card.getByRole("link", { name: /Add the clinic address/ })).toHaveCount(0);

  await page.getByTestId("finish-setup-hide").click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await page.locator("[data-today-board]").filter({ visible: true }).first().waitFor();
  await expect(card).toHaveCount(0);
});

test("a receptionist of a clinic with open setup items sees no list", async ({ page }) => {
  const owner = await seedTenantWithOwner(`E2E Synthetic Setup Staff ${testTag()}`);
  await getAdminClient().from("tenants").update({ address: null }).eq("id", owner.tenantId);
  const receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  await signIn(page, receptionist.userEmail);
  // The card renders only after hydration (its "Hide" preference is read on the client), so "no card" proves nothing before it:
  // wait for the board (the same React tree) to hydrate and for React to flush the post-hydration render, then look.
  await boardHydrated(page);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
  await expect(page.getByTestId("finish-setup")).toHaveCount(0);
});

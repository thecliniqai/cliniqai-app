/**
 * V2-11 11-01: shared pieces of the register specs: a clinic of the test's own (owner signed in), axe at the three widths.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect } from "../fixtures";
import { uiSignIn } from "../support/password-journeys";
import { testTag } from "../support/m0-data";
import { awaitHydrated } from "../support/hydrated";
import { seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../../helpers/tenants";

export const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
] as const;

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

export async function ownClinic(page: Page, label: string): Promise<{ owner: SeededTenant; tag: string }> {
  const tag = testTag();
  const owner = await seedTenantWithOwner(`E2E Synthetic ${label} ${tag}`);
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  return { owner, tag };
}

/** No serious or critical axe violation inside `#main`. */
export async function expectAxeClean(page: Page, where: string): Promise<void> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("#main").analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

/** A click before React hydrates the register is lost (09B-02b): every goto / reload waits for the register root's handlers. */
export async function settled(page: Page, root: string): Promise<void> {
  await awaitHydrated(page, root);
}

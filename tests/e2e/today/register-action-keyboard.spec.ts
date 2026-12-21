/**
 * CLQ-25: on an Android phone the "Register as new patient" action of the walk-in and booking sheets sat behind the on-screen keyboard after a name was
 * typed into the patient search. The picker's list was an absolutely positioned overlay inside the bottom drawer's scrolling body, so it did not grow the
 * drawer: the action was clipped below the drawer's visible edge (reachable only by scrolling the body, under the keyboard).
 *
 * Each phone project types a name that matches nobody, then emulates the keyboard the way Android Chrome resizes the page with
 * `interactive-widget=resizes-content` (the root layout's viewport): the viewport loses 320 px of height. The register action must then be inside the
 * visual viewport, be the element actually hit at its centre (not clipped or covered), and a tap there, with no scrolling, must open the register form
 * with the typed name. Axe (serious/critical) stays clean on the sheet in that state, and the same holds at 360 px.
 * Playwright cannot show a real iOS keyboard (Safari overlays it instead of resizing); the iphone-15 run checks the same layout at the same reduced height.
 * Synthetic data only.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { settleAnimations } from "../support/settle";
import { openToday } from "../support/today-page";

const KEYBOARD_PX = 320;
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const BLOCKING = new Set(["serious", "critical"]);

async function blockingRules(page: Page, include: string) {
  const results = await new AxeBuilder({ page }).withTags(TAGS).include(include).analyze();
  return results.violations.filter((v) => BLOCKING.has(v.impact ?? "")).map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target.join(" ")) }));
}

/** The action's box is inside the visual viewport and the element at its centre is the action itself (nothing clips or covers it). */
async function expectReachableWithoutScrolling(page: Page, action: Locator): Promise<{ x: number; y: number }> {
  const handle = await action.elementHandle();
  const probe = await page.evaluate((el) => {
    const r = el!.getBoundingClientRect();
    const vv = window.visualViewport;
    const top = vv ? vv.offsetTop : 0;
    const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { top: r.top, bottom: r.bottom, vvTop: top, vvBottom: bottom, x, y, hitsAction: !!hit && (hit === el || el!.contains(hit)) };
  }, handle);
  expect(probe.top, "register action top inside the visual viewport").toBeGreaterThanOrEqual(probe.vvTop);
  expect(probe.bottom, "register action bottom above the keyboard").toBeLessThanOrEqual(probe.vvBottom);
  expect(probe.hitsAction, "the register action is what a tap at its centre hits").toBe(true);
  return { x: probe.x, y: probe.y };
}

const SHEETS = [
  { url: "/today?walkin=1", dialog: "Add walk-in", root: "[data-walkin-sheet-root]", ready: "Loading doctors…" },
  { url: "/today?book=1", dialog: "Book appointment", root: "[role=dialog]", ready: "Loading patient…" },
] as const;

test.describe("CLQ-25: the register action stays above the keyboard", () => {
  test.use({ storageState: storageStatePath("receptionist") });

  for (const s of SHEETS) {
    test(`@golden ${s.dialog}: after typing a name the register action is visible and tappable`, async ({ page }) => {
      const full = page.viewportSize()!;
      // Phones only: from 768 px the search lives in the right-side sheet with an overlay list (desktop, and the nightly tablets' own widths).
      test.skip(full.width >= 768, "phone widths only (the bottom drawer)");
      const widths = [full.width, 360];
      for (const width of widths) {
        await page.setViewportSize({ width, height: full.height });
        await openToday(page, s.url);
        const sheet = page.getByRole("dialog", { name: s.dialog });
        await expect(sheet).toBeVisible();
        await expect(sheet.getByText(s.ready)).toHaveCount(0);
        const name = `E2E Synthetic Nomatch ${testTag()}`;
        const search = sheet.getByRole("combobox", { name: "Patient" });
        await search.click();
        await search.pressSequentially(name);
        // The keyboard is up: Android (resizes-content) gives the page 320 px less height.
        await page.setViewportSize({ width, height: full.height - KEYBOARD_PX });
        const action = sheet.getByRole("option", { name: /Register as new patient/ });
        await expect(action).toBeVisible();
        await settleAnimations(page);
        await expect(search).toBeFocused();

        const at = await expectReachableWithoutScrolling(page, action);
        expect(await blockingRules(page, s.root), `${s.dialog} at ${width}px with the keyboard up`).toEqual([]);

        await page.touchscreen.tap(at.x, at.y);
        await expect(sheet.getByRole("textbox", { name: "Full name" })).toHaveValue(name);
        await page.setViewportSize(full);
      }
    });
  }
});
